//! Concurrent persistent-worker protocol.
//!
//! One process serves one model. Requests are JSON lines on stdin and replies are JSON lines on stdout, matched by
//! `id`; replies may arrive in any order. Two lanes share the loaded model:
//!
//! - the **query lane** (`priority: "query"`: search, stats, embed, info, profile) runs up to
//!   `KIMONO_SEMANTIC_QUERY_CONCURRENCY` requests at once on its own threads, so a query never waits behind an index
//!   update;
//! - the **maintenance lane** (any other request: update, rebuild, compact, analyze) runs one request at a time, in
//!   arrival order.
//!
//! `{"operation":"cancel","target":<id>}` cancels one request: a queued request never starts, a running one sees
//! its flag at its next checkpoint (between embedding batches, before publishing). Other requests keep running.
//! Diagnostics written while a request runs are tagged `KIMONO_REQUEST <id> <line>` on stderr.

use serde::Deserialize;
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

/// Largest protocol message accepted on stdin (the request itself is a file).
pub const MAX_MESSAGE_BYTES: usize = 8192;
/// Query requests served at once when `KIMONO_SEMANTIC_QUERY_CONCURRENCY` is unset.
pub const DEFAULT_QUERY_CONCURRENCY: usize = 4;
/// Upper bound of `KIMONO_SEMANTIC_QUERY_CONCURRENCY`.
pub const MAX_QUERY_CONCURRENCY: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lane {
    Query,
    Maintenance,
}

/// One accepted request.
pub struct Job {
    pub id: String,
    pub request_path: PathBuf,
    pub cancel: Arc<AtomicBool>,
}

impl Job {
    pub fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }
}

/// Executes requests; called from several threads at once.
pub trait Handler: Send + Sync {
    fn handle(&self, lane: Lane, job: &Job) -> std::result::Result<serde_json::Value, String>;
}

#[derive(Deserialize)]
struct Message {
    version: u8,
    id: String,
    operation: String,
    #[serde(rename = "requestPath")]
    request_path: Option<PathBuf>,
    priority: Option<String>,
    target: Option<String>,
}

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

thread_local! {
    static TAG: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// Request id of the work running on this thread, if any.
pub fn current_tag() -> Option<String> {
    TAG.with(|tag| tag.borrow().clone())
}

/// Tags this thread's diagnostics with a request id (`None` clears it).
pub fn set_tag(value: Option<String>) {
    TAG.with(|tag| *tag.borrow_mut() = value);
}

/// Writes one diagnostic line on stderr, tagged with the running request when there is one.
pub fn diagnostic(line: &str) {
    match current_tag() {
        Some(id) => eprintln!("KIMONO_REQUEST {id} {line}"),
        None => eprintln!("{line}"),
    }
}

/// A fixed set of resources lent to one caller at a time (query model sessions).
pub struct Pool<T> {
    items: Mutex<Vec<T>>,
    available: Condvar,
}

pub struct Lease<'a, T> {
    pool: &'a Pool<T>,
    item: Option<T>,
}

impl<T> Pool<T> {
    pub fn new(items: Vec<T>) -> Self {
        assert!(!items.is_empty(), "a pool needs at least one item");
        Self {
            items: Mutex::new(items),
            available: Condvar::new(),
        }
    }

    /// Waits for a free item; it returns to the pool when the lease is dropped.
    pub fn lease(&self) -> Lease<'_, T> {
        let mut items = lock(&self.items);
        loop {
            if let Some(item) = items.pop() {
                return Lease {
                    pool: self,
                    item: Some(item),
                };
            }
            items = self
                .available
                .wait(items)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

impl<T> std::ops::Deref for Lease<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        self.item.as_ref().expect("leased item")
    }
}

impl<T> Drop for Lease<'_, T> {
    fn drop(&mut self) {
        if let Some(item) = self.item.take() {
            lock(&self.pool.items).push(item);
            self.pool.available.notify_one();
        }
    }
}

type Output<W> = Arc<Mutex<W>>;

fn reply<W: Write>(
    output: &Output<W>,
    id: &str,
    result: std::result::Result<serde_json::Value, String>,
) {
    let envelope = match result {
        Ok(result) => serde_json::json!({ "version": 1, "id": id, "ok": true, "result": result }),
        Err(error) => serde_json::json!({ "version": 1, "id": id, "ok": false, "error": error }),
    };
    let mut output = lock(output);
    // A closed stdout means the parent is gone: nothing left to tell it.
    let _ = serde_json::to_writer(&mut *output, &envelope)
        .map_err(std::io::Error::from)
        .and_then(|()| output.write_all(b"\n"))
        .and_then(|()| output.flush());
}

fn lane_worker<W: Write + Send + 'static>(
    lane: Lane,
    queue: Arc<Mutex<Receiver<Job>>>,
    handler: Arc<dyn Handler>,
    output: Output<W>,
    running: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || loop {
        let job = match lock(&queue).recv() {
            Ok(job) => job,
            Err(_) => break,
        };
        let result = if job.cancelled() {
            Err("Semantic worker request cancelled".to_string())
        } else {
            set_tag(Some(job.id.clone()));
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                handler.handle(lane, &job)
            }))
            .unwrap_or_else(|_| Err("Semantic worker request panicked".to_string()));
            set_tag(None);
            outcome
        };
        lock(&running).remove(&job.id);
        reply(&output, &job.id, result);
    })
}

/// Serves the protocol until `shutdown` or end of input. Accepted requests finish before it returns.
pub fn serve<R: BufRead, W: Write + Send + 'static>(
    mut input: R,
    output: W,
    query_threads: usize,
    handler: Arc<dyn Handler>,
) -> std::io::Result<()> {
    let output: Output<W> = Arc::new(Mutex::new(output));
    let running: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>> = Arc::default();
    let (query_sender, query_receiver) = channel::<Job>();
    let (maintenance_sender, maintenance_receiver) = channel::<Job>();
    let query_queue = Arc::new(Mutex::new(query_receiver));
    let mut threads: Vec<_> = (0..query_threads.max(1))
        .map(|_| {
            lane_worker(
                Lane::Query,
                Arc::clone(&query_queue),
                Arc::clone(&handler),
                Arc::clone(&output),
                Arc::clone(&running),
            )
        })
        .collect();
    threads.push(lane_worker(
        Lane::Maintenance,
        Arc::new(Mutex::new(maintenance_receiver)),
        Arc::clone(&handler),
        Arc::clone(&output),
        Arc::clone(&running),
    ));
    let senders: [&Sender<Job>; 2] = [&query_sender, &maintenance_sender];
    let mut line = String::new();
    let mut shutdown_id = None;
    loop {
        line.clear();
        if input.read_line(&mut line)? == 0 {
            break;
        }
        let message = (|| -> std::result::Result<Message, String> {
            if line.len() > MAX_MESSAGE_BYTES {
                return Err(format!(
                    "Worker protocol message exceeds {MAX_MESSAGE_BYTES} bytes"
                ));
            }
            let message: Message =
                serde_json::from_str(&line).map_err(|error| error.to_string())?;
            // Ids tag diagnostic lines: printable ASCII without spaces keeps them parseable.
            if message.version != 1
                || message.id.is_empty()
                || message.id.len() > 128
                || !message.id.bytes().all(|byte| byte.is_ascii_graphic())
            {
                return Err("Invalid worker protocol version or request ID".into());
            }
            Ok(message)
        })();
        let message = match message {
            Ok(message) => message,
            Err(error) => {
                let id = serde_json::from_str::<Message>(&line)
                    .map(|message| message.id)
                    .unwrap_or_default();
                reply(&output, &id, Err(error));
                continue;
            }
        };
        match message.operation.as_str() {
            "shutdown" => {
                shutdown_id = Some(message.id);
                break;
            }
            "cancel" => {
                let flag = message
                    .target
                    .as_deref()
                    .and_then(|target| lock(&running).get(target).cloned());
                if let Some(flag) = &flag {
                    flag.store(true, Ordering::Relaxed);
                }
                reply(
                    &output,
                    &message.id,
                    Ok(serde_json::json!({ "cancelled": flag.is_some() })),
                );
            }
            "request" => {
                let Some(request_path) = message.request_path.filter(|path| path.is_absolute())
                else {
                    reply(
                        &output,
                        &message.id,
                        Err("An absolute requestPath is required".into()),
                    );
                    continue;
                };
                let lane = if message.priority.as_deref() == Some("query") {
                    Lane::Query
                } else {
                    Lane::Maintenance
                };
                let cancel = Arc::new(AtomicBool::new(false));
                {
                    let mut running = lock(&running);
                    if running.contains_key(&message.id) {
                        drop(running);
                        reply(
                            &output,
                            &message.id,
                            Err("Duplicate worker request ID".into()),
                        );
                        continue;
                    }
                    running.insert(message.id.clone(), Arc::clone(&cancel));
                }
                let job = Job {
                    id: message.id,
                    request_path,
                    cancel,
                };
                if let Err(error) = senders[usize::from(lane == Lane::Maintenance)].send(job) {
                    let job = error.0;
                    lock(&running).remove(&job.id);
                    reply(&output, &job.id, Err("Semantic worker lane stopped".into()));
                }
            }
            _ => reply(
                &output,
                &message.id,
                Err("Invalid worker protocol operation".into()),
            ),
        }
    }
    drop(query_sender);
    drop(maintenance_sender);
    for thread in threads {
        let _ = thread.join();
    }
    if let Some(id) = shutdown_id {
        reply(&output, &id, Ok(serde_json::json!({ "shutdown": true })));
    }
    Ok(())
}

/// Query requests served at once (`KIMONO_SEMANTIC_QUERY_CONCURRENCY`, default 4, 1–64).
pub fn query_concurrency(value: Option<&str>) -> crate::Result<usize> {
    crate::resources::bounded_setting(
        "KIMONO_SEMANTIC_QUERY_CONCURRENCY",
        value,
        DEFAULT_QUERY_CONCURRENCY,
        MAX_QUERY_CONCURRENCY,
    )
}

/// Model sessions reserved for queries (`KIMONO_SEMANTIC_QUERY_SESSIONS`): default 2 on CPU and 1 on an accelerator,
/// never more than the query concurrency.
pub fn query_sessions(
    value: Option<&str>,
    concurrency: usize,
    accelerator: bool,
) -> crate::Result<usize> {
    let default = if accelerator { 1 } else { 2 };
    Ok(crate::resources::bounded_setting(
        "KIMONO_SEMANTIC_QUERY_SESSIONS",
        value,
        default,
        MAX_QUERY_CONCURRENCY,
    )?
    .min(concurrency))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::sync::atomic::AtomicUsize;
    use std::time::{Duration, Instant};

    #[derive(Clone, Default)]
    struct SharedBuffer(Arc<Mutex<Vec<u8>>>);

    impl Write for SharedBuffer {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            lock(&self.0).extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl SharedBuffer {
        fn replies(&self) -> Vec<serde_json::Value> {
            String::from_utf8(lock(&self.0).clone())
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }
    }

    /// Fake engine: the request path names the behaviour (`/sleep/<ms>`, `/wait-query`, `/spin`).
    #[derive(Default)]
    struct Fake {
        in_flight: AtomicUsize,
        max_in_flight: AtomicUsize,
        query_done: AtomicBool,
        order: Mutex<Vec<String>>,
    }

    impl Handler for Fake {
        fn handle(&self, lane: Lane, job: &Job) -> std::result::Result<serde_json::Value, String> {
            let path = job.request_path.to_string_lossy().replace('\\', "/");
            // Windows: request paths carry a drive prefix to be absolute (see `request`).
            let path = path.strip_prefix(DRIVE).unwrap_or(&path).to_string();
            if lane == Lane::Query {
                let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                self.max_in_flight.fetch_max(now, Ordering::SeqCst);
            }
            if let Some(ms) = path.strip_prefix("/sleep/") {
                std::thread::sleep(Duration::from_millis(ms.parse().unwrap()));
            }
            if path == "/wait-query" {
                // Maintenance that only ends once a later query has finished: proves the query overtook it.
                let started = Instant::now();
                while !self.query_done.load(Ordering::SeqCst) {
                    if started.elapsed() > Duration::from_secs(5) {
                        return Err("query never overtook maintenance".into());
                    }
                    std::thread::sleep(Duration::from_millis(2));
                }
            }
            if path == "/spin" {
                let started = Instant::now();
                while !job.cancelled() {
                    if started.elapsed() > Duration::from_secs(5) {
                        return Err("never cancelled".into());
                    }
                    std::thread::sleep(Duration::from_millis(2));
                }
                return Err("Semantic worker request cancelled".into());
            }
            lock(&self.order).push(job.id.clone());
            if lane == Lane::Query {
                self.in_flight.fetch_sub(1, Ordering::SeqCst);
                self.query_done.store(true, Ordering::SeqCst);
            }
            Ok(serde_json::json!({ "id": job.id, "lane": format!("{lane:?}") }))
        }
    }

    /// Drive prefix that makes the fake request paths absolute on Windows (`/sleep/1` is not absolute there).
    const DRIVE: &str = if cfg!(windows) { "C:" } else { "" };

    fn request(id: &str, path: &str, priority: Option<&str>) -> String {
        let path = format!("{DRIVE}{path}");
        let mut message = serde_json::json!({ "version": 1, "id": id, "operation": "request", "requestPath": path });
        if let Some(priority) = priority {
            message["priority"] = serde_json::json!(priority);
        }
        format!("{message}\n")
    }

    /// Feeds lines one at a time, waiting `pause` after each, so later messages arrive while work runs.
    struct Slow {
        lines: Vec<String>,
        pause: Duration,
        current: Cursor<Vec<u8>>,
    }

    impl std::io::Read for Slow {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            std::io::Read::read(&mut self.current, buffer)
        }
    }

    impl BufRead for Slow {
        fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
            if self.current.position() as usize >= self.current.get_ref().len()
                && !self.lines.is_empty()
            {
                std::thread::sleep(self.pause);
                self.current = Cursor::new(self.lines.remove(0).into_bytes());
            }
            self.current.fill_buf()
        }
        fn consume(&mut self, amount: usize) {
            self.current.consume(amount)
        }
    }

    fn run(
        lines: Vec<String>,
        pause: Duration,
        threads: usize,
        fake: Arc<Fake>,
    ) -> Vec<serde_json::Value> {
        let output = SharedBuffer::default();
        let input = Slow {
            lines,
            pause,
            current: Cursor::new(Vec::new()),
        };
        serve(input, output.clone(), threads, fake).unwrap();
        output.replies()
    }

    #[test]
    fn query_lane_runs_requests_concurrently_within_its_bound() {
        let fake = Arc::new(Fake::default());
        let lines = (0..8)
            .map(|index| request(&format!("q{index}"), "/sleep/60", Some("query")))
            .collect();
        let replies = run(lines, Duration::ZERO, 3, Arc::clone(&fake));
        assert_eq!(replies.len(), 8);
        assert!(replies
            .iter()
            .all(|reply| reply["ok"] == true && reply["result"]["lane"] == "Query"));
        // Concurrency proven by the in-flight peak, never by wall-clock time (slow CI runners): the bound of three is
        // reached with eight 60 ms requests and never exceeded.
        assert_eq!(fake.max_in_flight.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn a_query_overtakes_running_and_queued_maintenance() {
        let fake = Arc::new(Fake::default());
        let lines = vec![
            request("m1", "/wait-query", None),
            request("m2", "/sleep/1", Some("maintenance")),
            request("q1", "/sleep/1", Some("query")),
        ];
        let replies = run(lines, Duration::from_millis(5), 2, Arc::clone(&fake));
        let mut ids: Vec<_> = replies
            .iter()
            .map(|reply| reply["id"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        assert_eq!(ids, ["m1", "m2", "q1"], "{replies:?}");
        assert!(
            replies.iter().all(|reply| reply["ok"] == true),
            "{replies:?}"
        );
        // Handling order proves the overtaking; reply order does not (m1 ends as soon as q1 is handled and may write
        // its reply before q1's reply is written, on a slow runner).
        assert_eq!(*lock(&fake.order), ["q1", "m1", "m2"]);
    }

    #[test]
    fn cancel_stops_one_running_request_and_leaves_the_others() {
        let fake = Arc::new(Fake::default());
        let lines = vec![
            request("m1", "/spin", None),
            request("q1", "/sleep/20", Some("query")),
            format!(
                "{}\n",
                serde_json::json!({ "version": 1, "id": "c1", "operation": "cancel", "target": "m1" })
            ),
            format!(
                "{}\n",
                serde_json::json!({ "version": 1, "id": "c2", "operation": "cancel", "target": "missing" })
            ),
        ];
        let replies = run(lines, Duration::from_millis(5), 2, fake);
        let by_id = |id: &str| {
            replies
                .iter()
                .find(|reply| reply["id"] == id)
                .unwrap()
                .clone()
        };
        assert_eq!(by_id("m1")["ok"], false);
        assert_eq!(by_id("m1")["error"], "Semantic worker request cancelled");
        assert_eq!(by_id("q1")["ok"], true);
        assert_eq!(by_id("c1")["result"]["cancelled"], true);
        assert_eq!(by_id("c2")["result"]["cancelled"], false);
    }

    #[test]
    fn a_cancelled_queued_request_never_starts() {
        let fake = Arc::new(Fake::default());
        let lines = vec![
            // m1 runs long enough for the cancel (read about 10 ms later) to reach m2 while it is still queued, even
            // on a slow runner.
            request("m1", "/sleep/500", None),
            request("m2", "/sleep/1", None),
            format!(
                "{}\n",
                serde_json::json!({ "version": 1, "id": "c1", "operation": "cancel", "target": "m2" })
            ),
        ];
        let replies = run(lines, Duration::from_millis(5), 1, Arc::clone(&fake));
        let m2 = replies.iter().find(|reply| reply["id"] == "m2").unwrap();
        assert_eq!(m2["error"], "Semantic worker request cancelled");
        assert_eq!(*lock(&fake.order), ["m1"]);
    }

    #[test]
    fn shutdown_waits_for_accepted_requests_and_replies_last() {
        let fake = Arc::new(Fake::default());
        let lines = vec![
            request("q1", "/sleep/30", Some("query")),
            request("m1", "/sleep/30", None),
            format!(
                "{}\n",
                serde_json::json!({ "version": 1, "id": "s", "operation": "shutdown" })
            ),
            request("late", "/sleep/1", Some("query")),
        ];
        let replies = run(lines, Duration::ZERO, 2, fake);
        let ids: Vec<_> = replies
            .iter()
            .map(|reply| reply["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids.len(), 3);
        assert_eq!(ids[2], "s");
        assert_eq!(replies[2]["result"]["shutdown"], true);
        assert!(!ids.contains(&"late"));
    }

    #[test]
    fn invalid_messages_are_answered_without_stopping_the_worker() {
        let fake = Arc::new(Fake::default());
        let lines = vec![
            "not json\n".to_string(),
            format!(
                "{}\n",
                serde_json::json!({ "version": 1, "id": "bad id", "operation": "request", "requestPath": "/x" })
            ),
            format!(
                "{}\n",
                serde_json::json!({ "version": 1, "id": "rel", "operation": "request", "requestPath": "relative" })
            ),
            format!(
                "{}\n",
                serde_json::json!({ "version": 1, "id": "op", "operation": "explode" })
            ),
            request("dup", "/sleep/40", Some("query")),
            request("dup", "/sleep/1", Some("query")),
            request("ok", "/sleep/1", Some("query")),
        ];
        let replies = run(lines, Duration::from_millis(2), 2, fake);
        assert_eq!(replies.len(), 7, "{replies:?}");
        assert_eq!(
            replies.iter().filter(|reply| reply["ok"] == true).count(),
            2,
            "{replies:?}"
        );
        assert!(replies
            .iter()
            .any(|reply| reply["error"] == "Duplicate worker request ID"));
        assert!(replies
            .iter()
            .any(|reply| reply["id"] == "rel" && reply["ok"] == false));
        assert!(replies
            .iter()
            .any(|reply| reply["id"] == "op"
                && reply["error"] == "Invalid worker protocol operation"));
    }

    #[test]
    fn pool_lends_each_item_to_one_caller_at_a_time() {
        let pool = Arc::new(Pool::new(vec![0usize, 1]));
        let in_use = Arc::new(Mutex::new(std::collections::HashSet::new()));
        let peak = Arc::new(AtomicUsize::new(0));
        std::thread::scope(|scope| {
            for _ in 0..6 {
                let (pool, in_use, peak) =
                    (Arc::clone(&pool), Arc::clone(&in_use), Arc::clone(&peak));
                scope.spawn(move || {
                    for _ in 0..20 {
                        let lease = pool.lease();
                        {
                            let mut used = lock(&in_use);
                            assert!(used.insert(*lease), "item lent twice");
                            peak.fetch_max(used.len(), Ordering::SeqCst);
                        }
                        std::thread::sleep(Duration::from_micros(200));
                        lock(&in_use).remove(&*lease);
                    }
                });
            }
        });
        assert_eq!(peak.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn pool_settings_have_bounded_defaults() {
        assert_eq!(query_concurrency(None).unwrap(), 4);
        assert_eq!(query_concurrency(Some("auto")).unwrap(), 4);
        assert_eq!(query_concurrency(Some("12")).unwrap(), 12);
        assert!(query_concurrency(Some("0")).is_err());
        assert!(query_concurrency(Some("65")).is_err());
        assert_eq!(query_sessions(None, 4, false).unwrap(), 2);
        assert_eq!(query_sessions(None, 4, true).unwrap(), 1);
        assert_eq!(query_sessions(Some("8"), 3, false).unwrap(), 3);
        assert_eq!(query_sessions(None, 1, false).unwrap(), 1);
    }

    #[test]
    fn diagnostics_carry_the_running_request_tag() {
        set_tag(Some("abc".into()));
        assert_eq!(current_tag().as_deref(), Some("abc"));
        set_tag(None);
        assert_eq!(current_tag(), None);
    }
}
