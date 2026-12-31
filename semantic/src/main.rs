mod analysis;
mod grammars;
use embsearch_core::{Database, Embedder, Metric, ModelSpec};
mod device;
mod model;
mod rerank;
mod resources;
mod worker;
use model::load_embedder;
use resources::Runtime;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::error::Error;
use std::fs;
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::sync_channel;
use std::sync::{Arc, Mutex};
use std::time::{Instant, UNIX_EPOCH};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

/// Diagnostic line on stderr, tagged with the worker request running on this thread.
macro_rules! diag {
    ($($arg:tt)*) => { crate::worker::diagnostic(&format!($($arg)*)) };
}

const INDEX_FORMAT_VERSION: &str = "kimono-semantic-v3";
const CHUNKER_VERSION: &str =
    "tree-sitter-0.27.2;c0.24.2;cpp0.23.4;go0.25.0;java0.23.5;js0.25.0;php0.25.2;py0.25.0;rs0.24.2;ts0.23.2;lines-v7;symbols-v1;links-v1";
const DEFAULT_CHUNK_CHARS: usize = 500;
const MAX_TREE_SITTER_BYTES: usize = 1024 * 1024;
const MAX_SEARCH_CANDIDATES: usize = 4096;
/// Texts of one `embed` request (an `aikido_search` batch holds at most 20 queries).
const MAX_EMBED_TEXTS: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq)]
struct PassagePolicy {
    max_chars: usize,
}

impl PassagePolicy {
    fn from_config(config: &serde_json::Value) -> Result<Self> {
        let max_chars = match config.get("chunk_chars") {
            None => DEFAULT_CHUNK_CHARS,
            Some(value) => value
                .as_u64()
                .filter(|value| (128..=2048).contains(value))
                .ok_or("model.json chunk_chars must be an integer between 128 and 2048")?
                as usize,
        };
        Ok(Self { max_chars })
    }

    fn from_model(model: &Path) -> Result<Self> {
        Self::from_config(&serde_json::from_slice(&fs::read(
            model.join("model.json"),
        )?)?)
    }

    fn small_fragment_chars(self) -> usize {
        self.max_chars * 2 / 5
    }
}

fn candidate_limit(chunks: usize, limit: usize, filtered: bool) -> usize {
    let requested = if filtered {
        limit.saturating_mul(16).max(256).min(MAX_SEARCH_CANDIDATES)
    } else {
        limit
    };
    chunks.min(requested)
}

fn requested_device(value: Option<&str>) -> Result<&str> {
    let value = value.unwrap_or("auto");
    match value {
        "auto" | "cpu" | "cuda" | "coreml" => Ok(value),
        _ => Err("KIMONO_SEMANTIC_DEVICE must be auto, cpu, cuda or coreml".into()),
    }
}

fn configure_runtime(model: &Path, device: &str) -> Result<Runtime> {
    let runtime = resources::detect(model, device)?;
    if model::backend_for(model)? == model::Backend::Model2Vec {
        if !matches!(device, "auto" | "cpu") {
            return Err("The Model2Vec static backend runs on CPU; select auto or cpu".into());
        }
        diag!(
            "KIMONO_PROGRESS {}",
            serde_json::json!({"phase":"runtime_configured",
            "completed":0, "total":0, "executionProvider":"cpu",
            "backend":"model2vec", "workers":runtime.workers,
            "threads":runtime.threads, "batch":runtime.batch})
        );
        return Ok(runtime);
    }
    let providers = device::providers(device)?;
    // ONNX Runtime parallelises poorly inside one small-model run; throughput
    // comes from independent sessions (workers), each with a small intra pool.
    let options = ort::environment::GlobalThreadPoolOptions::default()
        .with_intra_threads(runtime.threads)?
        .with_inter_threads(1)?
        .with_spin_control(false)?;
    ort::init()
        .with_execution_providers(providers)
        .with_global_thread_pool(options)
        .commit()?;
    diag!(
        "KIMONO_PROGRESS {}",
        serde_json::json!({"phase":"runtime_configured",
        "completed":0, "total":0, "executionProvider":device,
        "workers":runtime.workers, "threads":runtime.threads, "batch":runtime.batch})
    );
    Ok(runtime)
}

// A `None` vector means the passage could not be embedded: it is traced and skipped.
fn embedding_batches(texts: &[&str], batch: usize) -> Vec<Vec<usize>> {
    let mut order: Vec<usize> = (0..texts.len()).collect();
    order.sort_by_key(|&index| texts[index].len());
    let sorted: Vec<_> = order.chunks(batch).map(<[usize]>::to_vec).collect();
    // Alternate short/long batches: keep padding low without making every later batch slower.
    let mut balanced = Vec::with_capacity(sorted.len());
    let (mut left, mut right) = (0, sorted.len());
    while left < right {
        balanced.push(sorted[left].clone());
        left += 1;
        if left < right {
            right -= 1;
            balanced.push(sorted[right].clone());
        }
    }
    balanced
}

#[cfg(test)]
fn embed_parallel<E: Embedder>(
    primary: &E,
    runtime: Runtime,
    texts: &[&str],
    factory: impl Fn() -> Result<E> + Sync,
    consume: impl FnMut(usize, Option<Vec<f32>>) -> Result<()>,
) -> Result<()> {
    embed_parallel_cancellable(primary, runtime, texts, factory, consume, &AtomicBool::new(false))
}

/// Embeds `texts` on `runtime.workers` sessions. `cancel` is checked between batches: a cancelled run stops after
/// the batches in progress and returns an error, so nothing is published.
fn embed_parallel_cancellable<E: Embedder>(
    primary: &E,
    runtime: Runtime,
    texts: &[&str],
    factory: impl Fn() -> Result<E> + Sync,
    mut consume: impl FnMut(usize, Option<Vec<f32>>) -> Result<()>,
    cancel: &AtomicBool,
) -> Result<()> {
    let total = texts.len();
    let started = Instant::now();
    let batches = embedding_batches(texts, runtime.batch);
    let workers = runtime.workers.min(batches.len()).max(1);
    diag!(
        "KIMONO_PROGRESS {}",
        serde_json::json!({"phase": "document_embedding", "completed": 0,
        "total": total, "workers": workers, "batch": runtime.batch, "threads": runtime.threads})
    );
    if total == 0 {
        return Ok(());
    }
    let next = AtomicUsize::new(0);
    let completed = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    // Backpressure bounds queued vectors to one batch per worker, not the entire corpus.
    let (sender, receiver) = sync_channel(workers);
    // Embedding threads report under the request that started them.
    let tag = crate::worker::current_tag();
    std::thread::scope(|scope| -> std::result::Result<(), String> {
        let handles: Vec<_> = (0..workers).map(|worker| {
            let (next, completed, failed, batches, factory) = (&next, &completed, &failed, &batches, &factory);
            let sender = sender.clone();
            let tag = tag.clone();
            scope.spawn(move || -> std::result::Result<(), String> {
                crate::worker::set_tag(tag);
                let outcome = (|| -> std::result::Result<(), String> {
                    let owned;
                    let embedder = if worker == 0 {
                        primary
                    } else {
                        owned = factory().map_err(|error| error.to_string())?;
                        &owned
                    };
                    while !failed.load(Ordering::Relaxed) && !cancel.load(Ordering::Relaxed) {
                        let Some(batch) = batches.get(next.fetch_add(1, Ordering::Relaxed)) else { break };
                        let input: Vec<String> = batch.iter().map(|&index| texts[index].to_string()).collect();
                        let batch_started = Instant::now();
                        let usable = |vector: &Vec<f32>| vector.len() == embedder.dim()
                            && vector.iter().all(|value| value.is_finite())
                            && vector.iter().any(|value| *value != 0.0);
                        let vectors: Vec<Option<Vec<f32>>> = match embedder.embed_batch(&input) {
                            Ok(vectors) if vectors.len() == batch.len() =>
                                vectors.into_iter().map(|vector| Some(vector).filter(usable)).collect(),
                            // One bad passage must not discard the batch: retry each one alone.
                            outcome => {
                                match outcome {
                                    Err(error) => diag!("kimono-semantic: batch embedding failed; retrying passages individually: {error}"),
                                    Ok(vectors) => diag!("kimono-semantic: batch returned {} vectors for {} passages; retrying individually", vectors.len(), batch.len()),
                                }
                                input.iter().map(|text| match embedder.embed_batch(std::slice::from_ref(text)) {
                                Ok(mut single) if single.len() == 1 => single.pop().filter(usable),
                                Ok(_) => None,
                                Err(error) => {
                                    diag!("kimono-semantic: passage not embeddable: {error}");
                                    None
                                }
                                }).collect()
                            },
                        };
                        sender.send(batch.iter().copied().zip(vectors).collect::<Vec<_>>())
                            .map_err(|_| "Embedding result consumer closed")?;
                        let done = completed.fetch_add(batch.len(), Ordering::Relaxed) + batch.len();
                        diag!("KIMONO_PROGRESS {}", serde_json::json!({
                            "phase": "document_embedding", "completed": done, "total": total,
                            "workers": workers, "batch": runtime.batch, "threads": runtime.threads,
                            "batchMs": batch_started.elapsed().as_millis(),
                            "elapsedMs": started.elapsed().as_millis()
                        }));
                    }
                    Ok(())
                })();
                if outcome.is_err() {
                    failed.store(true, Ordering::Relaxed);
                }
                outcome
            })
        }).collect();
        drop(sender);
        let mut first = Ok(());
        for batch in receiver {
            for (index, vector) in batch {
                if first.is_ok() {
                    if let Err(error) = consume(index, vector) {
                        failed.store(true, Ordering::Relaxed);
                        first = Err(error.to_string());
                    }
                }
            }
        }
        for handle in handles {
            let outcome = handle
                .join()
                .unwrap_or_else(|_| Err("Embedding worker panicked".into()));
            if first.is_ok() {
                first = outcome;
            }
        }
        first
    })?;
    if cancel.load(Ordering::Relaxed) {
        return Err(CANCELLED.into());
    }
    Ok(())
}

const CANCELLED: &str = "Semantic worker request cancelled";

fn load_embedder_with_progress(model: &Path) -> Result<Box<dyn Embedder>> {
    let started = Instant::now();
    diag!(
        "KIMONO_PROGRESS {}",
        serde_json::json!({
            "phase": "model_loading", "completed": 0, "total": 0
        })
    );
    let embedder = load_embedder(model)?;
    diag!(
        "KIMONO_PROGRESS {}",
        serde_json::json!({
            "phase": "model_loaded", "completed": 0, "total": 0,
            "elapsedMs": started.elapsed().as_millis()
        })
    );
    Ok(embedder)
}

#[derive(Deserialize)]
struct Document {
    path: String,
    #[serde(default)]
    kind: String,
    content: String,
}

#[derive(Deserialize)]
struct Request {
    operation: String,
    #[serde(default)]
    model: PathBuf,
    #[serde(default)]
    cache: PathBuf,
    #[serde(default)]
    documents: Vec<Document>,
    text: Option<String>,
    /// `embed`: several texts embedded in one model call (instead of `text`).
    texts: Option<Vec<String>>,
    usage: Option<String>,
    query: Option<String>,
    vector: Option<Vec<f32>>,
    #[serde(rename = "embeddingModel")]
    embedding_model: Option<String>,
    kind: Option<String>,
    limit: Option<usize>,
    paths: Option<Vec<String>>,
    #[serde(rename = "syncPaths")]
    sync_paths: Option<Vec<String>>,
    #[serde(rename = "deletedPaths", default)]
    deleted_paths: Vec<String>,
    #[serde(default)]
    incremental: bool,
    /// `analyze`: repository paths for call resolution (defaults to the documents).
    files: Option<Vec<String>>,
    /// `analyze`: symbols of files analysed earlier, for calls into files outside the batch.
    #[serde(default)]
    context: Vec<analysis::ContextFile>,
    /// `analyze`: the symbols alone, which need neither `files` nor `context`.
    #[serde(rename = "symbolsOnly", default)]
    symbols_only: bool,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
struct Chunk {
    path: String,
    kind: String,
    line: usize,
    text: String,
    hash: String,
    /// Context header embedded with the passage (`path › container › symbol` and signature).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    context: String,
}

/// Text given to the embedder: the context header, then the passage.
fn embedding_text(chunk: &Chunk) -> String {
    if chunk.context.is_empty() {
        chunk.text.clone()
    } else {
        format!("{}\n{}", chunk.context, chunk.text)
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct State {
    generation: String,
    chunks: BTreeMap<String, Chunk>,
    model: String,
    #[serde(default)]
    index_version: String,
    #[serde(default)]
    documents: BTreeMap<String, String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct StateStamp {
    length: u64,
    modified_nanos: u128,
}

#[derive(Serialize)]
struct Hit {
    path: String,
    line: usize,
    score: f32,
    excerpt: String,
}

/// Lowercase hexadecimal of a digest (sha2 0.11 digests no longer implement LowerHex).
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn hash(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn document_hash(kind: &str, content: &str) -> Result<String> {
    serialized_hash(&(kind, content))
}

struct HashWriter(Sha256);

impl Write for HashWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn serialized_hash(value: &impl Serialize) -> Result<String> {
    let mut writer = HashWriter(Sha256::new());
    serde_json::to_writer(&mut writer, value)?;
    Ok(hex(&writer.0.finalize()))
}

fn model_fingerprint(model: &Path) -> Result<String> {
    let mut identity = HashWriter(Sha256::new());
    let backend = model::backend_for(model)?;
    identity.write_all(format!("backend={};", backend.as_str()).as_bytes())?;
    for file in backend.weight_files() {
        std::io::copy(&mut fs::File::open(model.join(file))?, &mut identity)?;
    }
    identity.write_all(INDEX_FORMAT_VERSION.as_bytes())?;
    identity.write_all(CHUNKER_VERSION.as_bytes())?;
    identity.write_all(
        format!("default_chunk_chars={DEFAULT_CHUNK_CHARS};small_fragment_ratio=2/5;embsearch-core=0.3.4")
            .as_bytes(),
    )?;
    Ok(hex(&identity.0.finalize()))
}

fn chunk_documents(documents: Vec<Document>, policy: PassagePolicy) -> BTreeMap<String, Chunk> {
    let mut result = BTreeMap::new();
    for document in documents {
        let code = is_code_source(&document.path);
        // JSON is not code (documents profile) but is still split on its top-level keys.
        let json = matches!(
            Path::new(&document.path)
                .extension()
                .and_then(|value| value.to_str()),
            Some("json" | "jsonc")
        );
        // Any file whose extension has a bundled grammar is split on its definitions (documents included).
        let parsed = Path::new(&document.path)
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|value| grammars::language_for(&value.to_ascii_lowercase()).is_some());
        // One syntax tree per file: definition lines, symbols and passage headers (A1).
        // A file whose syntax cannot be read is cut by size: the others keep their index.
        let (syntax_lines, symbols) = analysis::on_own_stack(|| {
            let line_rules = analysis::legacy_symbols(&document.path, &document.content);
            let analysed = if line_rules.is_some() {
                None
            } else {
                analysis::parse_document(&document.path, &document.content)
            };
            let syntax_lines = (line_rules.is_none() && (code || json || parsed))
                .then(|| match &analysed {
                    Some((_, tree)) if document.content.len() <= MAX_TREE_SITTER_BYTES => {
                        let extension = Path::new(&document.path)
                            .extension()
                            .and_then(|value| value.to_str())
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        definition_lines(tree, &document.content, official_language(&extension).is_none())
                    }
                    _ => syntax_definition_lines(&document.path, &document.content),
                })
                .flatten();
            let symbols = line_rules.unwrap_or_else(|| {
                analysed
                    .map(|(grammar, tree)| analysis::symbols_of(grammar, &tree, &document.content))
                    .unwrap_or_default()
            });
            (syntax_lines, symbols)
        })
        .unwrap_or_default();
        let symbol_lines: BTreeSet<usize> = symbols
            .iter()
            .filter(|symbol| analysis::opens_passage(&symbol.kind))
            .map(|symbol| symbol.range.start)
            .collect();
        let mut text = String::new();
        let mut start = 1;
        let mut passages = Vec::new();
        // Bound Unicode passages; the tokenizer independently caps tokens.
        let mut emit = |text: &mut String, line: usize| {
            if text.trim().is_empty() {
                text.clear();
                return;
            }
            passages.push(Chunk {
                context: String::new(),
                path: document.path.clone(),
                kind: document.kind.clone(),
                line,
                hash: hash(text.as_bytes()),
                text: std::mem::take(text),
            });
        };
        for (line, value) in document.content.lines().enumerate() {
            let definition_start = symbol_lines.contains(&(line + 1))
                || if let Some(lines) = &syntax_lines {
                    lines.contains(&(line + 1))
                } else {
                    code && is_definition_start(value)
                };
            if definition_start {
                emit(&mut text, start);
            }
            if value.trim().is_empty() {
                if !text.is_empty() {
                    if text.chars().count() < policy.max_chars {
                        text.push('\n');
                    } else {
                        emit(&mut text, start);
                    }
                }
                continue;
            }
            let mut chars = value.chars().peekable();
            while chars.peek().is_some() {
                let piece: String = chars.by_ref().take(policy.max_chars - 1).collect();
                if text.chars().count() + piece.chars().count() + 1 > policy.max_chars {
                    emit(&mut text, start);
                }
                if text.is_empty() {
                    start = line + 1;
                }
                text.push_str(&piece);
                text.push('\n');
            }
        }
        emit(&mut text, start);
        for (ordinal, mut chunk) in coalesce_small_chunks(passages, policy)
            .into_iter()
            .enumerate()
        {
            chunk.context = analysis::passage_context(&document.path, &symbols, chunk.line);
            chunk.hash = hash(embedding_text(&chunk).as_bytes());
            result.insert(format!("{}#{ordinal}", document.path), chunk);
        }
    }
    result
}

fn coalesce_small_chunks(passages: Vec<Chunk>, policy: PassagePolicy) -> Vec<Chunk> {
    let mut packed: Vec<Chunk> = Vec::new();
    for mut chunk in passages {
        if let Some(previous) = packed.last_mut() {
            let previous_length = previous.text.chars().count();
            let length = chunk.text.chars().count();
            let adjacent = previous.line
                + previous.text.bytes().filter(|&byte| byte == b'\n').count()
                == chunk.line;
            if adjacent
                && previous_length + length <= policy.max_chars
                && (previous_length < policy.small_fragment_chars()
                    || length < policy.small_fragment_chars())
            {
                previous.text.push_str(&chunk.text);
                previous.hash = hash(previous.text.as_bytes());
                continue;
            }
            if adjacent && !has_chunk_content(&chunk.text) {
                // Give a closing-delimiter tail real context without exceeding the cap.
                if let Some((last_content, _)) = previous
                    .text
                    .char_indices()
                    .rfind(|(_, value)| value.is_alphanumeric() || *value == '_')
                {
                    let split = previous.text[..last_content]
                        .rfind('\n')
                        .map_or(0, |index| index + 1);
                    if split > 0
                        && previous.text[split..].chars().count() + length <= policy.max_chars
                    {
                        let tail = previous.text.split_off(split);
                        chunk.text.insert_str(0, &tail);
                        chunk.line = previous.line
                            + previous.text.bytes().filter(|&byte| byte == b'\n').count();
                        previous.hash = hash(previous.text.as_bytes());
                    }
                }
            }
        }
        chunk.hash = hash(chunk.text.as_bytes());
        packed.push(chunk);
    }
    packed
}

fn has_chunk_content(text: &str) -> bool {
    text.chars()
        .any(|value| value.is_alphanumeric() || value == '_')
}

/// Grammars matched before the third-party table (`grammars.rs`), by lower-case extension.
fn official_language(extension: &str) -> Option<tree_sitter::Language> {
    Some(match extension {
        "agda" => tree_sitter_agda::LANGUAGE.into(),
        "c" | "h" => tree_sitter_c::LANGUAGE.into(),
        "css" => tree_sitter_css::LANGUAGE.into(),
        "erb" | "ejs" => tree_sitter_embedded_template::LANGUAGE.into(),
        "hs" | "lhs" => tree_sitter_haskell::LANGUAGE.into(),
        "html" | "htm" => tree_sitter_html::LANGUAGE.into(),
        "jl" => tree_sitter_julia::LANGUAGE.into(),
        "json" | "jsonc" => tree_sitter_json::LANGUAGE.into(),
        "ml" => tree_sitter_ocaml::LANGUAGE_OCAML.into(),
        "mli" => tree_sitter_ocaml::LANGUAGE_OCAML_INTERFACE.into(),
        "v" | "vh" | "sv" | "svh" => tree_sitter_verilog::LANGUAGE.into(),
        "cc" | "cpp" | "cxx" | "c++" | "hpp" | "hh" | "hxx" | "inl" | "ipp" => {
            tree_sitter_cpp::LANGUAGE.into()
        }
        "cs" | "csx" => tree_sitter_c_sharp::LANGUAGE.into(),
        "go" => tree_sitter_go::LANGUAGE.into(),
        "java" => tree_sitter_java::LANGUAGE.into(),
        "js" | "jsx" | "mjs" | "cjs" => tree_sitter_javascript::LANGUAGE.into(),
        "php" | "phtml" => tree_sitter_php::LANGUAGE_PHP.into(),
        "py" | "pyi" | "pyw" => tree_sitter_python::LANGUAGE.into(),
        "rb" | "rake" | "gemspec" => tree_sitter_ruby::LANGUAGE.into(),
        "rs" => tree_sitter_rust::LANGUAGE.into(),
        "scala" | "sc" | "sbt" => tree_sitter_scala::LANGUAGE.into(),
        "sh" | "bash" | "zsh" | "ksh" => tree_sitter_bash::LANGUAGE.into(),
        "ts" | "mts" | "cts" => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        "tsx" => tree_sitter_typescript::LANGUAGE_TSX.into(),
        _ => return None,
    })
}

fn syntax_definition_lines(path: &str, content: &str) -> Option<BTreeSet<usize>> {
    if content.len() > MAX_TREE_SITTER_BYTES {
        return None;
    }
    let extension = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    let official = official_language(&extension);
    let third_party = official.is_none();
    let language = match official {
        Some(language) => language,
        None => grammars::language_for(&extension)?,
    };
    let mut parser = tree_sitter::Parser::new();
    parser.set_language(&language).ok()?;
    let tree = parser.parse(content, None)?;
    definition_lines(&tree, content, third_party)
}

/// Lines that open a definition in an error-free syntax tree.
fn definition_lines(
    tree: &tree_sitter::Tree,
    content: &str,
    third_party: bool,
) -> Option<BTreeSet<usize>> {
    let root = tree.root_node();
    if root.has_error() {
        return None;
    }
    let mut lines = BTreeSet::new();
    let mut cursor = root.walk();
    let mut visited = vec![root];
    while let Some(node) = visited.pop() {
        if node.is_named()
            && (is_syntax_definition(node)
                || third_party && grammars::is_generic_definition(node.kind()))
        {
            lines.insert(node.start_position().row + 1);
        }
        // JSDoc blocks in JavaScript/TypeScript: @typedef, @callback and @interface declare types.
        if node.kind() == "comment"
            && jsdoc_declares_type(node.utf8_text(content.as_bytes()).unwrap_or(""))
        {
            lines.insert(node.start_position().row + 1);
        }
        for child in node.children(&mut cursor) {
            visited.push(child);
        }
    }
    (!lines.is_empty()).then_some(lines)
}

/// Parses a `/** … */` comment with the JSDoc grammar and reports a type-declaring tag.
fn jsdoc_declares_type(comment: &str) -> bool {
    if !comment.starts_with("/**") {
        return false;
    }
    let mut parser = tree_sitter::Parser::new();
    if parser
        .set_language(&tree_sitter_jsdoc::LANGUAGE.into())
        .is_err()
    {
        return false;
    }
    let Some(tree) = parser.parse(comment, None) else {
        return false;
    };
    let mut cursor = tree.root_node().walk();
    let mut pending = vec![tree.root_node()];
    while let Some(node) = pending.pop() {
        if node.kind() == "tag_name"
            && matches!(
                node.utf8_text(comment.as_bytes()).unwrap_or(""),
                "@typedef" | "@callback" | "@interface"
            )
        {
            return true;
        }
        pending.extend(node.children(&mut cursor));
    }
    false
}

/// Every grammar bundled in the engine, by name (used to verify that each one loads).
#[cfg(test)]
fn bundled_languages() -> Vec<(&'static str, tree_sitter::Language)> {
    vec![
        ("agda", tree_sitter_agda::LANGUAGE.into()),
        ("bash", tree_sitter_bash::LANGUAGE.into()),
        ("c", tree_sitter_c::LANGUAGE.into()),
        ("c-sharp", tree_sitter_c_sharp::LANGUAGE.into()),
        ("cpp", tree_sitter_cpp::LANGUAGE.into()),
        ("css", tree_sitter_css::LANGUAGE.into()),
        (
            "embedded-template",
            tree_sitter_embedded_template::LANGUAGE.into(),
        ),
        ("go", tree_sitter_go::LANGUAGE.into()),
        ("haskell", tree_sitter_haskell::LANGUAGE.into()),
        ("html", tree_sitter_html::LANGUAGE.into()),
        ("java", tree_sitter_java::LANGUAGE.into()),
        ("javascript", tree_sitter_javascript::LANGUAGE.into()),
        ("jsdoc", tree_sitter_jsdoc::LANGUAGE.into()),
        ("json", tree_sitter_json::LANGUAGE.into()),
        ("julia", tree_sitter_julia::LANGUAGE.into()),
        ("ocaml", tree_sitter_ocaml::LANGUAGE_OCAML.into()),
        (
            "ocaml-interface",
            tree_sitter_ocaml::LANGUAGE_OCAML_INTERFACE.into(),
        ),
        ("ocaml-type", tree_sitter_ocaml::LANGUAGE_OCAML_TYPE.into()),
        ("php", tree_sitter_php::LANGUAGE_PHP.into()),
        ("php-only", tree_sitter_php::LANGUAGE_PHP_ONLY.into()),
        ("python", tree_sitter_python::LANGUAGE.into()),
        ("regex", tree_sitter_regex::LANGUAGE.into()),
        ("ruby", tree_sitter_ruby::LANGUAGE.into()),
        ("rust", tree_sitter_rust::LANGUAGE.into()),
        ("scala", tree_sitter_scala::LANGUAGE.into()),
        ("tsx", tree_sitter_typescript::LANGUAGE_TSX.into()),
        (
            "typescript",
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        ),
        ("verilog", tree_sitter_verilog::LANGUAGE.into()),
    ]
}

/// Named definition nodes across the bundled grammars (only named nodes are tested, never keywords).
fn is_syntax_definition(node: tree_sitter::Node) -> bool {
    match node.kind() {
        // C, C++, C#, Go, Java, JavaScript/TypeScript, PHP, Python, Rust, Scala, Bash.
        "abstract_class_declaration"
        | "annotation_type_declaration"
        | "class_declaration"
        | "class_definition"
        | "class_method"
        | "constructor_declaration"
        | "enum_declaration"
        | "enum_item"
        | "function_declaration"
        | "function_definition"
        | "function_item"
        | "generator_function_declaration"
        | "impl_item"
        | "interface_declaration"
        | "internal_module"
        | "macro_definition"
        | "method_declaration"
        | "method_definition"
        | "mod_item"
        | "module"
        | "namespace_declaration"
        | "namespace_definition"
        | "object_definition"
        | "record_declaration"
        | "struct_declaration"
        | "struct_item"
        | "template_declaration"
        | "trait_declaration"
        | "trait_definition"
        | "trait_item"
        | "type_alias_declaration"
        | "type_declaration"
        | "type_item"
        | "union_item"
        // Agda, Haskell (`bind` is a definition without arguments).
        | "bind"
        | "data"
        | "data_type"
        | "function"
        | "instance"
        | "newtype"
        | "record"
        | "type_family"
        | "type_synonym"
        // Julia.
        | "abstract_definition"
        | "module_definition"
        | "struct_definition"
        // OCaml.
        | "exception_definition"
        | "external"
        | "module_type_definition"
        | "type_definition"
        | "value_definition"
        | "value_specification"
        // Verilog / SystemVerilog.
        | "module_declaration"
        | "package_declaration"
        | "program_declaration"
        | "task_declaration"
        // CSS rules; HTML script and style blocks.
        | "keyframes_statement"
        | "media_statement"
        | "rule_set"
        | "script_element"
        | "style_element" => true,
        // Ruby.
        "class" | "method" | "singleton_method" => true,
        // C/C++ class or struct with a body (not a mere `struct point p;` reference).
        // JSON: top-level keys of the root object.
        "pair" => node
            .parent()
            .and_then(|object| object.parent())
            .is_some_and(|parent| parent.kind() == "document"),
        "class_specifier" | "struct_specifier" => node.child_by_field_name("body").is_some(),
        // JavaScript/TypeScript `const handler = () => …` or `= function () …`.
        "variable_declarator" => node.child_by_field_name("value").is_some_and(|value| {
            matches!(
                value.kind(),
                "arrow_function" | "function_expression" | "function" | "generator_function"
            )
        }),
        _ => false,
    }
}

fn is_code_source(path: &str) -> bool {
    let extension = Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase);
    matches!(
        extension.as_deref(),
        Some(
            "agda"
                | "bash"
                | "css"
                | "ejs"
                | "erb"
                | "hs"
                | "htm"
                | "html"
                | "jl"
                | "lhs"
                | "ml"
                | "mli"
                | "sv"
                | "svh"
                | "v"
                | "vh"
                | "c"
                | "c++"
                | "cc"
                | "cjs"
                | "cpp"
                | "cs"
                | "csx"
                | "cts"
                | "cxx"
                | "gemspec"
                | "hh"
                | "hxx"
                | "inl"
                | "ipp"
                | "ksh"
                | "mts"
                | "phtml"
                | "pyi"
                | "pyw"
                | "rake"
                | "sbt"
                | "sc"
                | "zsh"
                | "go"
                | "h"
                | "hpp"
                | "java"
                | "js"
                | "jsx"
                | "mjs"
                | "php"
                | "py"
                | "rb"
                | "rs"
                | "scala"
                | "sh"
                | "swift"
                | "ts"
                | "tsx"
                | "vue"
        )
    )
}

fn is_definition_start(line: &str) -> bool {
    let line = line.trim_start();
    [
        "function ",
        "export function ",
        "export async function ",
        "class ",
        "export class ",
        "interface ",
        "export interface ",
        "type ",
        "export type ",
        "struct ",
        "pub struct ",
        "enum ",
        "pub enum ",
        "fn ",
        "pub fn ",
        "async fn ",
        "def ",
        "async def ",
        "func ",
    ]
    .iter()
    .any(|prefix| line.starts_with(prefix))
}

fn read_state(cache: &Path) -> Result<State> {
    match fs::File::open(cache.join("state.json")) {
        Ok(file) => Ok(serde_json::from_reader(BufReader::new(file))?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(State::default()),
        Err(error) => Err(error.into()),
    }
}

fn state_stamp(cache: &Path) -> Result<Option<StateStamp>> {
    match fs::metadata(cache.join("state.json")) {
        Ok(metadata) => Ok(Some(StateStamp {
            length: metadata.len(),
            modified_nanos: metadata.modified()?.duration_since(UNIX_EPOCH)?.as_nanos(),
        })),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Shares one model session between the embedding pipeline and the index, so
/// each vector batch is inserted as soon as it is produced (no disk spool).
struct SharedEmbedder<E>(Arc<E>);

impl<E: Embedder> Embedder for SharedEmbedder<E> {
    fn dim(&self) -> usize {
        self.0.dim()
    }
    fn model_id(&self) -> &str {
        self.0.model_id()
    }
    fn embed(&self, text: &str) -> embsearch_core::Result<Vec<f32>> {
        self.0.embed(text)
    }
    fn embed_batch(&self, texts: &[String]) -> embsearch_core::Result<Vec<Vec<f32>>> {
        self.0.embed_batch(texts)
    }
    fn embed_query(&self, text: &str) -> embsearch_core::Result<Vec<f32>> {
        self.0.embed_query(text)
    }
    fn embed_query_batch(&self, texts: &[String]) -> embsearch_core::Result<Vec<Vec<f32>>> {
        self.0.embed_query_batch(texts)
    }
}

type IndexDatabase = Database<SharedEmbedder<Box<dyn Embedder>>>;

/// An index kept in memory between requests. Readers share it through `Arc`s; maintenance takes it out of the map
/// and mutates it only when no reader still holds it.
struct CachedDatabase {
    generation: String,
    database: Arc<IndexDatabase>,
    state: Arc<State>,
    stamp: Option<StateStamp>,
    estimated_bytes: u64,
    last_used: Instant,
}

const MAX_HOT_INDEXES: usize = 4;
const MAX_HOT_INDEX_BYTES: u64 = 512 * 1024 * 1024;

/// Hot indexes of one process, shared by the query and maintenance lanes.
#[derive(Default)]
struct HotIndexes {
    entries: Mutex<HashMap<PathBuf, CachedDatabase>>,
    /// One loader per cache directory: concurrent readers of a cold index load it once.
    loading: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
}

impl HotIndexes {
    /// The cached index of `cache` if it still matches the published state.
    fn snapshot(&self, cache: &Path, stamp: &Option<StateStamp>) -> Option<(Arc<IndexDatabase>, Arc<State>)> {
        let mut entries = worker::lock(&self.entries);
        let entry = entries.get_mut(cache)?;
        if &entry.stamp != stamp {
            return None;
        }
        entry.last_used = Instant::now();
        Some((Arc::clone(&entry.database), Arc::clone(&entry.state)))
    }

    fn take(&self, cache: &Path) -> Option<CachedDatabase> {
        worker::lock(&self.entries).remove(cache)
    }

    fn loader(&self, cache: &Path) -> Arc<Mutex<()>> {
        Arc::clone(worker::lock(&self.loading).entry(cache.to_path_buf()).or_default())
    }

    /// Keeps `entry` hot if it fits the budget, evicting the least recently used others. A reader passes
    /// `only_if_current`: its copy is dropped when maintenance published a newer state meanwhile.
    fn publish(&self, cache: PathBuf, entry: CachedDatabase, budget: u64, only_if_current: bool) -> (usize, u64) {
        let mut entries = worker::lock(&self.entries);
        let current = !only_if_current || state_stamp(&cache).ok().flatten() == entry.stamp;
        if entry.estimated_bytes <= budget && current {
            entries.insert(cache.clone(), entry);
            while entries.len() > MAX_HOT_INDEXES || hot_index_bytes(&entries) > budget {
                let oldest = entries
                    .iter()
                    .filter(|(path, _)| *path != &cache)
                    .min_by_key(|(_, value)| value.last_used)
                    .map(|(path, _)| path.clone());
                if let Some(path) = oldest {
                    entries.remove(&path);
                } else {
                    entries.remove(&cache);
                    break;
                }
            }
        }
        (entries.len(), hot_index_bytes(&entries))
    }

    fn usage(&self) -> (usize, u64) {
        let entries = worker::lock(&self.entries);
        (entries.len(), hot_index_bytes(&entries))
    }
}

fn hot_budget(runtime: Runtime) -> u64 {
    (runtime.resources.memory_budget_bytes / 4).min(MAX_HOT_INDEX_BYTES)
}

fn estimated_index_bytes(state: &State, dimensions: usize) -> u64 {
    let vectors = state.chunks.len() as u64 * (dimensions as u64 * 4 + 64);
    let passages = state.chunks.values().fold(0u64, |total, chunk| {
        total
            .saturating_add(chunk.path.len() as u64)
            .saturating_add(chunk.kind.len() as u64)
            .saturating_add(chunk.text.len() as u64)
            .saturating_add(128)
    });
    let manifest = state.documents.iter().fold(0u64, |total, (path, hash)| {
        total
            .saturating_add(path.len() as u64)
            .saturating_add(hash.len() as u64 + 64)
    });
    vectors.saturating_add(passages).saturating_add(manifest)
}

fn hot_index_bytes(databases: &HashMap<PathBuf, CachedDatabase>) -> u64 {
    databases.values().fold(0u64, |total, cached| {
        total.saturating_add(cached.estimated_bytes)
    })
}

fn runtime_info(runtime: Runtime, selection: &device::Selection) -> serde_json::Value {
    serde_json::json!({
        "workers": runtime.workers, "threads": runtime.threads, "batch": runtime.batch,
        "resources": runtime.resources,
        "executionProvider": selection.execution_provider,
        "gpuExecutionVerified": selection.gpu_execution_verified,
        "benchmarks": selection.benchmarks,
    })
}

/// Shared engine of one request: the model loaded once, the session that embeds queries, the hot indexes.
struct Engine<'a> {
    runtime: Runtime,
    selection: &'a device::Selection,
    /// Maintenance session; also the embedder recorded in every index.
    embedder: &'a Arc<Box<dyn Embedder>>,
    /// Session that embeds query text (a query-lane session in the worker).
    query_embedder: &'a dyn Embedder,
    fingerprint: &'a str,
    hot: &'a HotIndexes,
    cancel: &'a AtomicBool,
}

/// Operations served by the worker's query lane: read-only and short.
const QUERY_OPERATIONS: [&str; 5] = ["search", "stats", "embed", "info", "profile"];

fn execute(request: Request, engine: &Engine) -> Result<serde_json::Value> {
    let Engine { runtime, selection, embedder, fingerprint, .. } = *engine;
    let passage_policy = PassagePolicy::from_model(&request.model)?;
    let runtime_info = runtime_info(runtime, selection);
    diag!(
        "KIMONO_PROGRESS {}",
        serde_json::json!({
            "phase":"runtime_configured", "completed":0, "total":0,
            "runtime": runtime_info
        })
    );
    if request.operation == "info" {
        let spec = ModelSpec::from_json(&fs::read(request.model.join("model.json"))?)?;
        let backend = model::backend_for(&request.model)?;
        let mut files = BTreeMap::new();
        for file in backend.weight_files() {
            let mut writer = HashWriter(Sha256::new());
            std::io::copy(&mut fs::File::open(request.model.join(file))?, &mut writer)?;
            files.insert(file, hex(&writer.0.finalize()));
        }
        return Ok(serde_json::json!({
            "engine": "embsearch-core", "version": "0.3.4",
            "backend": backend.as_str(),
            "truncation": backend != model::Backend::Model2Vec,
            "model": embedder.model_id(), "name": spec.name,
            "dimensions": embedder.dim(), "normalized": spec.normalize,
            "maxTokens": spec.max_tokens, "pooling": spec.pooling,
            "queryPrefix": spec.query_prefix, "documentPrefix": spec.document_prefix,
            "indexVersion": INDEX_FORMAT_VERSION, "chunkerVersion": CHUNKER_VERSION,
            "passageChars": passage_policy.max_chars,
            "smallFragmentChars": passage_policy.small_fragment_chars(),
            "sha256": files,
            "runtime": runtime_info,
            "compatibility": "Reuse model as embeddingModel for vector search. Dimensions and model labels alone cannot prove vector provenance; retain these file hashes and matching preprocessing settings to reproduce embeddings."
        }));
    }
    if request.operation == "profile" {
        return Ok(serde_json::json!({
            "engine": "embsearch-core", "version": "0.3.4",
            "model": embedder.model_id(), "fingerprint": fingerprint,
            "indexVersion": INDEX_FORMAT_VERSION, "chunkerVersion": CHUNKER_VERSION,
            "passageChars": passage_policy.max_chars,
            "smallFragmentChars": passage_policy.small_fragment_chars()
        }));
    }
    if request.operation == "embed" {
        let query_embedder = engine.query_embedder;
        let usage = request.usage.as_deref().unwrap_or("query");
        if !["query", "document"].contains(&usage) {
            return Err("usage must be query or document".into());
        }
        let valid_text = |text: &str| !text.trim().is_empty() && text.len() <= 32768;
        let spec = ModelSpec::from_json(&fs::read(request.model.join("model.json"))?)?;
        let valid_vector = |vector: &Vec<f32>| {
            vector.len() == query_embedder.dim() && vector.iter().all(|value| value.is_finite())
        };
        let backend = model::backend_for(&request.model)?;
        let mut response = serde_json::json!({
            "engine": "embsearch-core", "version": "0.3.4",
            "backend": backend.as_str(), "truncation": backend != model::Backend::Model2Vec,
            "model": query_embedder.model_id(), "usage": usage,
            "dimensions": query_embedder.dim(), "normalized": spec.normalize,
            "maxTokens": spec.max_tokens, "runtime": runtime_info
        });
        if let Some(texts) = &request.texts {
            // Several texts: one model call for the whole batch (query vectors of an `aikido_search` batch).
            if request.text.is_some() {
                return Err("Provide exactly one of text or texts".into());
            }
            if texts.is_empty() || texts.len() > MAX_EMBED_TEXTS || !texts.iter().all(|text| valid_text(text)) {
                return Err(format!(
                    "texts must hold 1-{MAX_EMBED_TEXTS} non-empty texts of at most 32768 UTF-8 bytes"
                )
                .into());
            }
            let vectors = if usage == "query" {
                query_embedder.embed_query_batch(texts)?
            } else {
                query_embedder.embed_batch(texts)?
            };
            if vectors.len() != texts.len() || !vectors.iter().all(valid_vector) {
                return Err("Invalid embedding vector".into());
            }
            response["vectors"] = serde_json::json!(vectors);
            return Ok(response);
        }
        let text = request.text.as_deref().ok_or("text is required")?;
        if !valid_text(text) {
            return Err("text must be non-empty and at most 32768 UTF-8 bytes".into());
        }
        let vector = if usage == "query" {
            query_embedder.embed_query(text)?
        } else {
            query_embedder.embed(text)?
        };
        if !valid_vector(&vector) {
            return Err("Invalid embedding vector".into());
        }
        response["vector"] = serde_json::json!(vector);
        return Ok(response);
    }
    if !["search", "update", "rebuild", "compact", "stats"].contains(&request.operation.as_str()) {
        return Err("Invalid semantic operation".into());
    }
    if matches!(request.operation.as_str(), "search" | "stats") {
        return execute_read(request, engine, runtime_info);
    }
    if request.limit.is_some_and(|limit| !(1..=101).contains(&limit)) {
        return Err("limit must be 1-101 (including the server look-ahead)".into());
    }
    fs::create_dir_all(&request.cache)?;
    let stamp = state_stamp(&request.cache)?;
    let mut cached = engine.hot.take(&request.cache);
    let cached_state_matches = cached.as_ref().is_some_and(|value| value.stamp == stamp);
    let previous = if cached_state_matches {
        let shared = std::mem::take(&mut cached.as_mut().unwrap().state);
        // A reader may still hold the published state: copy it rather than wait.
        Arc::try_unwrap(shared).unwrap_or_else(|shared| (*shared).clone())
    } else {
        read_state(&request.cache)?
    };
    if !previous.generation.is_empty() && !valid_generation(&previous.generation) {
        return Err("Invalid semantic generation in state".into());
    }
    let model_id = embedder.model_id().to_string();
    if request.sync_paths.is_some() && request.operation != "update" {
        return Err("syncPaths requires update".into());
    }
    if request.sync_paths.is_some()
        && previous.model != fingerprint
        && !previous.generation.is_empty()
    {
        return Err(
            "Embedding model changed; run a full update before targeted synchronization".into(),
        );
    }
    let read_only = matches!(request.operation.as_str(), "search" | "stats");
    let incremental = request.incremental;
    if read_only && !request.documents.is_empty() {
        return Err("Read-only semantic operations cannot include documents".into());
    }
    if incremental && request.operation != "update" {
        return Err("incremental requires update".into());
    }
    if !request.deleted_paths.is_empty() && request.operation != "update" {
        return Err("deletedPaths requires update".into());
    }
    if incremental && (previous.generation.is_empty() || previous.model != fingerprint) {
        return Err(
            "Incremental update requires a compatible existing index; run a full update".into(),
        );
    }
    if read_only && !previous.generation.is_empty() && previous.model != fingerprint {
        return Err("Embedding model changed; run a full update before searching the index".into());
    }
    let selected = |file: &str| {
        request.sync_paths.as_ref().is_none_or(|paths| {
            paths
                .iter()
                .any(|scope| file == scope || file.starts_with(&format!("{scope}/")))
        })
    };
    let mut previous_documents = previous.documents;
    // Migration from v0.2 state: hashes are unknown until each file is reread.
    for chunk in previous.chunks.values() {
        previous_documents.entry(chunk.path.clone()).or_default();
    }
    let mut documents: BTreeMap<String, String> = if read_only || incremental {
        previous_documents.clone()
    } else {
        previous_documents
            .iter()
            .filter(|(file, _)| !selected(file))
            .map(|(file, hash)| (file.clone(), hash.clone()))
            .collect()
    };
    for file in &request.deleted_paths {
        if !selected(file)
            || file.is_empty()
            || file.starts_with('/')
            || file
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == "..")
        {
            return Err("Invalid or out-of-scope deleted path".into());
        }
        documents.remove(file);
    }
    for document in &request.documents {
        if !selected(&document.path) {
            return Err("Document outside synchronization scope".into());
        }
        documents.insert(
            document.path.clone(),
            document_hash(&document.kind, &document.content)?,
        );
    }
    let added: Vec<_> = documents
        .keys()
        .filter(|file| !previous_documents.contains_key(*file))
        .cloned()
        .collect();
    let modified: Vec<_> = documents
        .iter()
        .filter(|(file, digest)| {
            previous_documents
                .get(*file)
                .is_some_and(|old| old != *digest)
        })
        .map(|(file, _)| file.clone())
        .collect();
    let deleted: Vec<_> = previous_documents
        .keys()
        .filter(|file| !documents.contains_key(*file))
        .cloned()
        .collect();
    let previous_chunk_signature = serialized_hash(&previous.chunks)?;
    let previous_hashes: BTreeMap<_, _> = previous
        .chunks
        .iter()
        .map(|(id, chunk)| (id.clone(), chunk.hash.clone()))
        .collect();
    let touched: BTreeSet<String> = request
        .documents
        .iter()
        .map(|document| document.path.clone())
        .chain(request.deleted_paths.iter().cloned())
        .collect();
    let mut current: BTreeMap<String, Chunk> = previous
        .chunks
        .into_iter()
        .filter(|(_, chunk)| {
            read_only
                || if incremental {
                    !touched.contains(&chunk.path)
                } else {
                    !selected(&chunk.path)
                }
        })
        .collect();
    current.extend(chunk_documents(request.documents, passage_policy));
    let reuse = previous.model == fingerprint
        && !previous.generation.is_empty()
        && request.operation != "rebuild";
    let updates: Vec<_> = current
        .iter()
        .filter(|(id, chunk)| !reuse || previous_hashes.get(*id) != Some(&chunk.hash))
        .collect();
    let embedded_texts: Vec<String> = updates
        .iter()
        .map(|(_, chunk)| embedding_text(chunk))
        .collect();
    let texts: Vec<&str> = embedded_texts.iter().map(String::as_str).collect();
    // The index is built in memory and only persisted after full success, so an
    // interrupted run leaves the published generation untouched.
    let mut db = if reuse {
        match cached
            .take()
            .filter(|value| cached_state_matches && value.generation == previous.generation)
        {
            // Mutate the hot copy in place unless a reader still holds it.
            Some(value) => match Arc::try_unwrap(value.database) {
                Ok(database) => database,
                Err(_) => Database::open(
                    SharedEmbedder(Arc::clone(embedder)),
                    request.cache.join(&previous.generation),
                )?,
            },
            None => Database::open(
                SharedEmbedder(Arc::clone(embedder)),
                request.cache.join(&previous.generation),
            )?,
        }
    } else {
        Database::new(SharedEmbedder(Arc::clone(embedder)), Metric::Cosine)
    };
    let mut changed = !read_only && !reuse;
    let mut embedded = 0;
    let mut failed: Vec<String> = Vec::new();
    // Each bounded batch goes straight into the index: no temporary vector file
    // grows on disk and consumed vectors are released immediately.
    embed_parallel_cancellable(
        &**embedder,
        runtime,
        &texts,
        || load_embedder(&request.model),
        |index, vector| {
            let id = updates[index].0;
            match vector {
                Some(vector) => {
                    if reuse {
                        db.remove(id)?;
                    }
                    db.add_vector(id, vector)?;
                    changed = true;
                    embedded += 1;
                }
                None => failed.push(id.to_string()),
            }
            Ok(())
        },
        engine.cancel,
    )?;
    drop(updates);
    // Ignored passages are traced and left out; they are retried on the next update.
    for id in &failed {
        diag!("kimono-semantic: chunk ignored (embedding failed): {id}");
        current.remove(id);
    }
    // Skipping isolated passages is tolerated; a systemic failure (model/runtime) is not.
    if embedded == 0 && !failed.is_empty() {
        return Err(format!(
            "None of the {} passages could be embedded; check the model and ONNX runtime",
            failed.len()
        )
        .into());
    }
    if reuse {
        for id in previous_hashes
            .keys()
            .filter(|id| !current.contains_key(*id))
        {
            db.remove(id)?;
            changed = true;
        }
    }
    if request.operation == "compact" {
        db.compact();
        changed = true;
    }
    // Last checkpoint: a cancelled run publishes nothing and the previous generation stays active.
    if engine.cancel.load(Ordering::Relaxed) {
        return Err(CANCELLED.into());
    }
    let mut generation = previous.generation.clone();
    if !read_only
        && (changed
            || documents != previous_documents
            || serialized_hash(&current)? != previous_chunk_signature)
    {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos();
        let digest = serialized_hash(&(&fingerprint, &current, nonce))?;
        generation = format!("store-{}", &digest[..24]);
        let temporary = request.cache.join("building");
        if temporary.exists() {
            fs::remove_dir_all(&temporary)?;
        }
        db.save(&temporary)?;
        let destination = request.cache.join(&generation);
        if destination.exists() {
            // An unchanged generation can be reused; never remove the live
            // store before publishing a replacement.
            fs::remove_dir_all(&temporary)?;
        } else {
            fs::rename(temporary, destination)?;
        }
        #[derive(Serialize)]
        struct StateView<'a> {
            generation: &'a str,
            chunks: &'a BTreeMap<String, Chunk>,
            model: &'a str,
            #[serde(rename = "index_version")]
            index_version: &'static str,
            documents: &'a BTreeMap<String, String>,
        }
        let state = StateView {
            generation: &generation,
            chunks: &current,
            model: fingerprint,
            index_version: INDEX_FORMAT_VERSION,
            documents: &documents,
        };
        let mut writer = BufWriter::new(fs::File::create(request.cache.join("state.pending"))?);
        serde_json::to_writer(&mut writer, &state)?;
        writer.flush()?;
        drop(writer);
        fs::rename(
            request.cache.join("state.pending"),
            request.cache.join("state.json"),
        )?;
        if !previous.generation.is_empty() && previous.generation != generation {
            // Only remove the precise previous generation produced by this helper.
            if valid_generation(&previous.generation) {
                fs::remove_dir_all(request.cache.join(previous.generation))?;
            }
        }
    }
    let chunks_count = db.len();
    let cache_path = request.cache.clone();
    let cached_state = State {
        generation: generation.clone(),
        chunks: current,
        model: fingerprint.to_string(),
        index_version: INDEX_FORMAT_VERSION.to_string(),
        documents,
    };
    let stamp = state_stamp(&cache_path)?;
    let estimated_bytes = estimated_index_bytes(&cached_state, embedder.dim());
    let (hot_indexes, hot_bytes) = engine.hot.publish(
        cache_path,
        CachedDatabase {
            generation: generation.clone(),
            database: Arc::new(db),
            state: Arc::new(cached_state),
            stamp,
            estimated_bytes,
            last_used: Instant::now(),
        },
        hot_budget(runtime),
        false,
    );
    Ok(serde_json::json!({
        "engine": "embsearch-core", "version": "0.3.4", "model": model_id,
        "chunks": chunks_count, "embedded": embedded, "skippedChunks": failed.len(), "generation": generation,
        "indexVersion": INDEX_FORMAT_VERSION, "chunkerVersion": CHUNKER_VERSION,
        "candidatesExamined": 0,
        "hotIndexes": hot_indexes, "hotIndexEstimatedBytes": hot_bytes,
        "runtime": runtime_info,
        "count": 0, "results": [],
        "changes": { "added": added, "modified": modified, "deleted": deleted }
    }))
}

/// Validated, normalized query vector of a `search` request (`vector` + `embeddingModel`).
fn request_vector(request: &Request, embedder: &dyn Embedder) -> Result<Option<Vec<f32>>> {
    let Some(vector) = &request.vector else { return Ok(None) };
    if request.embedding_model.as_deref() != Some(embedder.model_id()) {
        return Err("embeddingModel must exactly match the active model identifier returned by aikido_embed; dimensions alone do not establish compatibility".into());
    }
    if vector.len() != embedder.dim()
        || vector.iter().any(|value| !value.is_finite())
        || !vector.iter().any(|value| value.is_normal())
    {
        return Err(format!(
            "vector must contain {} finite float32 values with non-zero norm",
            embedder.dim()
        )
        .into());
    }
    // Normalize in f64 so valid large/small float32 vectors do not
    // overflow/underflow the index's float32 sum-of-squares.
    let norm = vector
        .iter()
        .map(|value| (*value as f64).powi(2))
        .sum::<f64>()
        .sqrt();
    Ok(Some(
        vector
            .iter()
            .map(|value| (*value as f64 / norm) as f32)
            .collect(),
    ))
}

/// The published index of `cache`: hot when possible, otherwise loaded once (concurrent readers wait for that one
/// load) and kept hot. A load that races a publication starts again on the new state.
fn published_index(cache: &Path, engine: &Engine) -> Result<(Arc<IndexDatabase>, Arc<State>)> {
    for attempt in 0..3 {
        let stamp = state_stamp(cache)?;
        if let Some(found) = engine.hot.snapshot(cache, &stamp) {
            return Ok(found);
        }
        let loader = engine.hot.loader(cache);
        let _loading = worker::lock(&loader);
        let stamp = state_stamp(cache)?;
        if let Some(found) = engine.hot.snapshot(cache, &stamp) {
            return Ok(found);
        }
        let state = read_state(cache)?;
        if !state.generation.is_empty() && !valid_generation(&state.generation) {
            return Err("Invalid semantic generation in state".into());
        }
        if !state.generation.is_empty() && state.model != engine.fingerprint {
            return Err("Embedding model changed; run a full update before searching the index".into());
        }
        let opened = if state.generation.is_empty() {
            Ok(Database::new(SharedEmbedder(Arc::clone(engine.embedder)), Metric::Cosine))
        } else {
            Database::open(SharedEmbedder(Arc::clone(engine.embedder)), cache.join(&state.generation))
        };
        let changed = state_stamp(cache)? != stamp;
        let database = match opened {
            Ok(database) if !changed => database,
            // Maintenance replaced the generation while it was read: read the new one.
            _ if changed && attempt < 2 => continue,
            Ok(database) => database,
            Err(error) => return Err(error.into()),
        };
        let estimated_bytes = estimated_index_bytes(&state, engine.embedder.dim());
        let (database, state) = (Arc::new(database), Arc::new(state));
        engine.hot.publish(
            cache.to_path_buf(),
            CachedDatabase {
                generation: state.generation.clone(),
                database: Arc::clone(&database),
                state: Arc::clone(&state),
                stamp,
                estimated_bytes,
                last_used: Instant::now(),
            },
            hot_budget(engine.runtime),
            true,
        );
        return Ok((database, state));
    }
    unreachable!("the last attempt always returns")
}

/// `search` and `stats`: read the published index without blocking other readers or maintenance.
fn execute_read(request: Request, engine: &Engine, runtime_info: serde_json::Value) -> Result<serde_json::Value> {
    let limit = request.limit.unwrap_or(25);
    if !(1..=101).contains(&limit) {
        return Err("limit must be 1-101 (including the server look-ahead)".into());
    }
    if request.operation == "search" {
        if request.vector.is_some() {
            if request.query.is_some() {
                return Err("Provide exactly one of query or vector".into());
            }
        } else if request.query.as_deref().unwrap_or("").trim().is_empty() {
            return Err("search query must not be empty".into());
        }
    }
    if request.sync_paths.is_some() {
        return Err("syncPaths requires update".into());
    }
    if !request.documents.is_empty() {
        return Err("Read-only semantic operations cannot include documents".into());
    }
    if request.incremental {
        return Err("incremental requires update".into());
    }
    if !request.deleted_paths.is_empty() {
        return Err("deletedPaths requires update".into());
    }
    let search_vector = request_vector(&request, engine.query_embedder)?;
    fs::create_dir_all(&request.cache)?;
    let (db, state) = published_index(&request.cache, engine)?;
    let mut hits = Vec::new();
    let mut candidates_examined = 0;
    if request.operation == "search" && !db.is_empty() {
        // The vector API cannot filter its graph traversal. Over-fetch a bounded
        // pool for filtered searches, then apply filters before the result limit.
        let filtered = request.kind.is_some() || request.paths.is_some();
        let candidate_count = candidate_limit(db.len(), limit, filtered);
        // Query text is embedded on this lane's session, never on the maintenance one.
        let vector = match search_vector {
            Some(vector) => vector,
            None => engine.query_embedder.embed_query(request.query.as_deref().unwrap())?,
        };
        for hit in db.query_vector(&vector, candidate_count)? {
            candidates_examined += 1;
            let chunk = state.chunks.get(&hit.id).ok_or("Index returned an unknown chunk")?;
            if request.kind.as_ref().is_some_and(|kind| kind != &chunk.kind) {
                continue;
            }
            if request.paths.as_ref().is_some_and(|paths| !paths.contains(&chunk.path)) {
                continue;
            }
            hits.push(Hit {
                path: chunk.path.clone(),
                line: chunk.line,
                score: hit.score,
                excerpt: chunk.text.clone(),
            });
            if hits.len() == limit {
                break;
            }
        }
    }
    let (hot_indexes, hot_bytes) = engine.hot.usage();
    let no_changes: [String; 0] = [];
    Ok(serde_json::json!({
        "engine": "embsearch-core", "version": "0.3.4", "model": engine.embedder.model_id(),
        "chunks": db.len(), "embedded": 0, "skippedChunks": 0, "generation": state.generation,
        "indexVersion": INDEX_FORMAT_VERSION, "chunkerVersion": CHUNKER_VERSION,
        "candidatesExamined": candidates_examined,
        "hotIndexes": hot_indexes, "hotIndexEstimatedBytes": hot_bytes,
        "runtime": runtime_info,
        "count": hits.len(), "results": hits,
        "changes": { "added": no_changes, "modified": no_changes, "deleted": no_changes }
    }))
}

/// `analyze`: one `code-graph/1` `fileAnalysis` per document (no model needed), except for a path that holds the `#` of
/// the symbol ids: it is left out alone. `failed`: the files whose analysis broke, left out as well.
fn analyze_documents(request: &Request) -> Result<serde_json::Value> {
    let valid = |path: &str| {
        !path.is_empty()
            && !path.starts_with('/')
            && !path.ends_with('/')
            && !path.contains('\0')
            && path.split('/').all(|segment| !segment.is_empty() && segment != "." && segment != "..")
    };
    if let Some(path) = request
        .documents
        .iter()
        .map(|document| document.path.as_str())
        .chain(request.files.iter().flatten().map(String::as_str))
        .find(|path| !valid(path))
    {
        return Err(format!("Invalid repository-relative path: {path}").into());
    }
    let documents: Vec<analysis::Document> = request
        .documents
        .iter()
        .filter(|document| !document.path.contains('#'))
        .map(|document| analysis::Document { path: &document.path, content: &document.content })
        .collect();
    let files: Option<Vec<String>> =
        request.files.as_ref().map(|files| files.iter().filter(|path| !path.contains('#')).cloned().collect());
    let outcome = if request.symbols_only {
        analysis::define(&documents)
    } else {
        analysis::analyze(&documents, files.as_deref(), &request.context)
    };
    let mut answer = serde_json::json!({ "analyses": outcome.analyses });
    if !outcome.failed.is_empty() {
        answer["failed"] = outcome.failed.into();
    }
    Ok(answer)
}

fn valid_generation(value: &str) -> bool {
    value.starts_with("store-")
        && value.len() == 30
        && value[6..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// The model of one worker process: a maintenance session and a pool of query sessions over the same model files.
struct WorkerEngine {
    model: PathBuf,
    runtime: Runtime,
    selection: device::Selection,
    embedder: Arc<Box<dyn Embedder>>,
    query_sessions: worker::Pool<Arc<Box<dyn Embedder>>>,
    fingerprint: String,
    hot: HotIndexes,
}

impl WorkerEngine {
    fn run(&self, lane: worker::Lane, job: &worker::Job) -> Result<serde_json::Value> {
        let request: Request = serde_json::from_reader(BufReader::new(fs::File::open(&job.request_path)?))?;
        let query = QUERY_OPERATIONS.contains(&request.operation.as_str());
        if lane == worker::Lane::Query && !query {
            return Err(format!("{} is not a query operation", request.operation).into());
        }
        if request.operation == "analyze" {
            return analyze_documents(&request);
        }
        if request.model != self.model {
            return Err("Worker request model does not match the initialized model".into());
        }
        // Queries (on either lane) embed on a query session, so they never wait for an embedding batch.
        let session = query.then(|| self.query_sessions.lease());
        let engine = Engine {
            runtime: self.runtime,
            selection: &self.selection,
            embedder: &self.embedder,
            query_embedder: session.as_ref().map_or(&**self.embedder, |session| &***session),
            fingerprint: &self.fingerprint,
            hot: &self.hot,
            cancel: &job.cancel,
        };
        execute(request, &engine)
    }
}

impl worker::Handler for WorkerEngine {
    fn handle(&self, lane: worker::Lane, job: &worker::Job) -> std::result::Result<serde_json::Value, String> {
        self.run(lane, job).map_err(|error| error.to_string())
    }
}

fn run_worker(model: PathBuf) -> Result<()> {
    if !model.is_absolute() {
        return Err("Worker model directory must be absolute".into());
    }
    let selection = device::select(&model)?;
    let runtime = configure_runtime(&model, &selection.execution_provider)?;
    let concurrency = worker::query_concurrency(std::env::var("KIMONO_SEMANTIC_QUERY_CONCURRENCY").ok().as_deref())?;
    let static_model = model::backend_for(&model)? == model::Backend::Model2Vec;
    let sessions = worker::query_sessions(
        std::env::var("KIMONO_SEMANTIC_QUERY_SESSIONS").ok().as_deref(),
        concurrency,
        selection.execution_provider != "cpu",
    )?;
    // The maintenance session and the query sessions load in parallel. A static (Model2Vec) model has no session
    // state and is shared lock-free by every query; an ONNX session runs one call at a time, so queries get their own.
    let (embedder, query_sessions) = std::thread::scope(|scope| -> Result<_> {
        let extra = if static_model { 0 } else { sessions };
        let loads: Vec<_> = (0..extra)
            .map(|_| scope.spawn(|| load_embedder(&model).map(Arc::new).map_err(|error| error.to_string())))
            .collect();
        let embedder = Arc::new(load_embedder_with_progress(&model)?);
        let mut query_sessions = Vec::new();
        for load in loads {
            query_sessions.push(load.join().map_err(|_| "Query session loading panicked")??);
        }
        if static_model {
            query_sessions = vec![Arc::clone(&embedder); concurrency];
        }
        Ok((embedder, query_sessions))
    })?;
    let engine = WorkerEngine {
        fingerprint: model_fingerprint(&model)?,
        model,
        runtime,
        selection,
        embedder,
        query_sessions: worker::Pool::new(query_sessions),
        hot: HotIndexes::default(),
    };
    let stdin = std::io::stdin();
    worker::serve(stdin.lock(), BufWriter::new(std::io::stdout()), concurrency, Arc::new(engine))?;
    Ok(())
}

/// Ends this program when the one that started it is gone: nobody would read its answer.
#[cfg(unix)]
fn follow_parent() {
    let parent = std::os::unix::process::parent_id();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(1));
        if std::os::unix::process::parent_id() != parent {
            std::process::exit(1);
        }
    });
}

#[cfg(not(unix))]
fn follow_parent() {}

fn main() {
    follow_parent();
    let result = (|| -> Result<()> {
        let mut args = std::env::args().skip(1);
        let first = args.next().ok_or("Expected a JSON request file")?;
        if first == "--worker" {
            let model = args.next().ok_or("Expected a model directory")?;
            if args.next().is_some() {
                return Err("Unexpected worker arguments".into());
            }
            return run_worker(PathBuf::from(model));
        }
        if first == "--rerank" {
            let model = args.next().ok_or("Expected a reranker model directory")?;
            if args.next().is_some() {
                return Err("Unexpected reranker arguments".into());
            }
            return rerank::run(PathBuf::from(model));
        }
        let path = first;
        if path == "--benchmark" {
            let model = args.next().ok_or("Expected a model directory")?;
            let device = std::env::var("KIMONO_SEMANTIC_DEVICE")?;
            if requested_device(Some(&device))? == "auto" {
                return Err("Benchmark requires an explicit provider".into());
            }
            let runtime = configure_runtime(Path::new(&model), &device)?;
            println!(
                "{}",
                serde_json::to_string(&device::benchmark(Path::new(&model), runtime, &device)?)?
            );
            return Ok(());
        }
        let request: Request = serde_json::from_reader(BufReader::new(fs::File::open(path)?))?;
        if request.operation == "analyze" {
            println!("{}", serde_json::to_string(&analyze_documents(&request)?)?);
            return Ok(());
        }
        let selection = device::select(&request.model)?;
        let runtime = configure_runtime(&request.model, &selection.execution_provider)?;
        eprintln!(
            "KIMONO_PROGRESS {}",
            serde_json::json!({
                "phase":"runtime_configured", "completed":0, "total":0,
                "runtime": runtime_info(runtime, &selection)
            })
        );
        let embedder = Arc::new(load_embedder_with_progress(&request.model)?);
        let fingerprint = model_fingerprint(&request.model)?;
        let hot = HotIndexes::default();
        let output = execute(
            request,
            &Engine {
                runtime,
                selection: &selection,
                embedder: &embedder,
                query_embedder: &**embedder,
                fingerprint: &fingerprint,
                hot: &hot,
                cancel: &AtomicBool::new(false),
            },
        )?;
        println!("{}", serde_json::to_string(&output)?);
        Ok(())
    })();
    if let Err(error) = result {
        eprintln!("kimono-semantic: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAX_CHUNK_CHARS: usize = 750;

    fn chunks(documents: Vec<Document>) -> BTreeMap<String, Chunk> {
        chunk_documents(
            documents,
            PassagePolicy {
                max_chars: MAX_CHUNK_CHARS,
            },
        )
    }

    #[test]
    fn passage_policy_is_model_specific_and_rejects_invalid_limits() {
        assert_eq!(
            PassagePolicy::from_config(&serde_json::json!({}))
                .unwrap()
                .max_chars,
            500
        );
        for (limit, threshold) in [(384, 153), (500, 200), (750, 300)] {
            let policy =
                PassagePolicy::from_config(&serde_json::json!({"chunk_chars": limit})).unwrap();
            assert_eq!(policy.max_chars, limit);
            assert_eq!(policy.small_fragment_chars(), threshold);
            let content = "A paragraph about indexing and local code retrieval.\n\n".repeat(100);
            let chunks = chunk_documents(
                vec![Document {
                    path: "notes.txt".into(),
                    kind: "knowledge".into(),
                    content: content.clone(),
                }],
                policy,
            );
            assert!(chunks
                .values()
                .all(|chunk| chunk.text.chars().count() <= limit));
            let mut ordered: Vec<_> = chunks.iter().collect();
            ordered.sort_by_key(|(id, _)| id.rsplit_once('#').unwrap().1.parse::<usize>().unwrap());
            assert_eq!(
                ordered
                    .iter()
                    .map(|(_, chunk)| chunk.text.as_str())
                    .collect::<String>(),
                content
            );
        }
        for value in [
            serde_json::json!(null),
            serde_json::json!("750"),
            serde_json::json!(127),
            serde_json::json!(2049),
            serde_json::json!(750.5),
        ] {
            assert!(
                PassagePolicy::from_config(&serde_json::json!({"chunk_chars": value})).is_err()
            );
        }
    }

    #[test]
    fn hot_index_estimate_accounts_for_vectors_and_corpus_metadata() {
        let chunk = Chunk {
            context: String::new(),
            path: "src/lib.rs".into(),
            kind: "code".into(),
            line: 1,
            text: "fn search() {}".into(),
            hash: "abc".into(),
        };
        let state = State {
            chunks: BTreeMap::from([("chunk-1".into(), chunk)]),
            documents: BTreeMap::from([("src/lib.rs".into(), "hash".into())]),
            ..State::default()
        };
        let estimate = estimated_index_bytes(&state, 8);
        assert!(estimate >= 8 * 4 + 64);
        assert!(estimate > estimated_index_bytes(&State::default(), 8));
    }

    #[test]
    fn passages_follow_symbols_and_embed_a_context_header() {
        let content = "export class Greeter {\n  greet(name: string): string {\n    return b(name);\n  }\n}\n\n# not markdown\n";
        let produced = chunks(vec![Document {
            path: "src/greeter.ts".into(),
            kind: "code".into(),
            content: content.into(),
        }]);
        let passages: Vec<&Chunk> = produced.values().collect();
        assert!(passages.iter().all(|chunk| chunk.context.starts_with("src/greeter.ts")));
        let class = passages.iter().find(|chunk| chunk.text.contains("class Greeter")).unwrap();
        assert!(class.context.starts_with("src/greeter.ts \u{203a} Greeter"), "{}", class.context);
        assert_eq!(embedding_text(class), format!("{}\n{}", class.context, class.text));
        assert_eq!(class.hash, hash(embedding_text(class).as_bytes()));
        let markdown = chunks(vec![Document {
            path: "docs/guide.md".into(),
            kind: "document".into(),
            content: "# Guide\n\nIntro.\n\n## Install\n\nRun it.\n".into(),
        }]);
        let install = markdown.values().find(|chunk| chunk.text.contains("Run it")).unwrap();
        assert_eq!(install.context, "docs/guide.md \u{203a} Guide");
    }

    #[test]
    fn chunks_are_bounded_and_keep_source_lines() {
        let result = chunks(vec![Document {
            path: ".aikido/doc.md".into(),
            kind: "knowledge".into(),
            content: format!("{}\nsecond line\n", "é".repeat(1000)),
        }]);
        assert!(result.len() >= 2);
        assert!(result
            .values()
            .all(|chunk| chunk.text.chars().count() <= MAX_CHUNK_CHARS));
        assert!(result.values().all(|chunk| chunk.line > 0));
        let lines = chunks(vec![Document {
            path: "lines.md".into(),
            kind: "knowledge".into(),
            content: format!("{}\nsecond line\n", "a".repeat(MAX_CHUNK_CHARS - 1)),
        }]);
        assert!(lines
            .values()
            .any(|chunk| chunk.text.contains("second line") && chunk.line == 2));
        let code = chunks(vec![Document {
            path: "src/lib.rs".into(),
            kind: "knowledge".into(),
            content: "fn first() {\n    return 1;\n}\npub fn second() {\n    return 2;\n}".into(),
        }]);
        assert_eq!(code.len(), 1);
        assert!(code
            .values()
            .any(|chunk| chunk.text.contains("pub fn second()")));
    }

    #[test]
    fn cobol_passages_follow_its_paragraphs() {
        let body = |name: &str| {
            let lines = "           MOVE WS-SOURCE-FIELD TO WS-TARGET-FIELD.\n".repeat(7);
            format!("       {name}.\n{lines}")
        };
        let result = chunks(vec![Document {
            path: "src/PAYROLL.cbl".into(),
            kind: "knowledge".into(),
            content: format!(
                "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PAYROLL.\n       PROCEDURE DIVISION.\n{}{}",
                body("1000-READ"), body("2000-POST")
            ),
        }]);
        let post = result.values().find(|chunk| chunk.text.contains("2000-POST.")).unwrap();
        assert_eq!(post.line, 12, "{}", post.text);
        assert!(post.text.trim_start().starts_with("2000-POST."));
        assert!(post.context.contains("PAYROLL") && post.context.contains("2000-POST"), "{}", post.context);
    }

    #[test]
    fn blank_lines_do_not_multiply_embedding_work() {
        let paragraph = "A paragraph about local retrieval, indexing and project search.";
        for path in ["notes.md", "notes.txt"] {
            let result = chunks(vec![Document {
                path: path.into(),
                kind: "knowledge".into(),
                content: format!("{paragraph}\n\n").repeat(100),
            }]);
            assert!(
                result.len() <= 10,
                "excessive chunks for {path}: {}",
                result.len()
            );
            assert_eq!(
                result
                    .values()
                    .map(|chunk| chunk.text.matches(paragraph).count())
                    .sum::<usize>(),
                100
            );
            for chunk in result.values() {
                assert!(chunk.text.chars().count() <= MAX_CHUNK_CHARS);
                assert_eq!(chunk.line % 2, 1);
            }
        }
        let result = chunks(vec![Document {
            path: "notes.txt".into(),
            kind: "knowledge".into(),
            content: "first\n\nthird\n".into(),
        }]);
        assert_eq!(result.len(), 1);
        assert_eq!(result.values().next().unwrap().text, "first\n\nthird\n");
    }

    #[test]
    fn every_bundled_grammar_loads_and_parses() {
        for (name, language) in bundled_languages().into_iter().chain(grammars::all()) {
            let mut parser = tree_sitter::Parser::new();
            parser
                .set_language(&language)
                .unwrap_or_else(|error| panic!("{name}: {error}"));
            assert!(parser.parse("x", None).is_some(), "{name}: no tree");
        }
    }

    #[test]
    fn tree_sitter_recognises_definitions_in_every_bundled_grammar() {
        let cases: &[(&str, &str, &[usize])] = &[
            ("a.c", "struct point { int x; };\nstruct point p;\nint main(void) { return 0; }\n", &[1, 3]),
            ("a.hpp", "namespace n {\nclass A { void f(); };\n}\ntemplate <typename T> T id(T v) { return v; }\n", &[1, 2, 4]),
            ("a.cs", "namespace N {\nrecord R(int X);\nclass C {\n  C() {}\n  void M() {}\n}\n}\n", &[1, 2, 3, 4, 5]),
            ("a.go", "package p\ntype T struct{}\nfunc (t T) M() {}\nfunc F() {}\n", &[2, 3, 4]),
            ("A.java", "enum E { A }\nrecord R(int x) {}\nclass C {\n  C() {}\n}\n", &[1, 2, 3, 4]),
            ("a.cjs", "const handler = () => 1;\nfunction* gen() {}\nconst value = 2;\n", &[1, 2]),
            ("a.mts", "export enum E { A }\nnamespace N {}\nabstract class B {}\n", &[1, 2, 3]),
            ("a.tsx", "export const View = function () { return null; };\n", &[1]),
            ("a.php", "<?php\nenum Suit {}\nclass C { function m() {} }\n", &[2, 3]),
            ("a.pyi", "class C:\n    def m(self): ...\n", &[1, 2]),
            ("a.rb", "module M\n  class C\n    def m; end\n    def self.s; end\n  end\nend\n", &[1, 2, 3, 4]),
            ("a.rs", "macro_rules! m { () => {} }\ntype T = u8;\nunion U { a: u8 }\n", &[1, 2, 3]),
            ("a.scala", "object O {\n  def f(): Int = 1\n}\ntrait T\nclass C\n", &[1, 2, 4, 5]),
            ("a.sh", "deploy() {\n  echo ok\n}\n", &[1]),
            ("a.cxx", "int f() { return 0; }\n", &[1]),
            ("a.phtml", "<?php function f() {}\n", &[1]),
            ("A.agda", "data Bool : Set where\n  true : Bool\nid : Bool → Bool\nid x = x\n", &[1, 2, 3, 4]),
            ("a.css", "a { color: red; }\n@media print {\n  b { color: blue; }\n}\n", &[1, 2, 3]),
            ("A.hs", "module A where\ndata T = T\nf :: Int\nf = 1\n", &[1, 2, 4]),
            ("a.jl", "module M\nstruct P end\nfunction f() end\nend\n", &[1, 2, 3]),
            ("a.ml", "let f x = x\ntype t = int\nmodule M = struct end\n", &[1, 2, 3]),
            ("a.mli", "val f : int -> int\n", &[1]),
            ("a.sv", "module m;\nendmodule\n", &[1]),
            ("a.html", "<p>x</p>\n<script>let a = 1;</script>\n", &[2]),
            ("a.json", "{\n  \"name\": \"k\",\n  \"deps\": { \"a\": 1 }\n}\n", &[2, 3]),
            ("a.js", "/**\n * @typedef {object} User\n */\nconst x = 1;\n", &[1]),
            // Third-party grammars, generic definition kinds.
            ("a.swift", "func f() {}\nclass C {}\nlet x = 1\n", &[1, 2]),
            ("a.kt", "fun f() {}\nclass C\nval x = 1\n", &[1, 2]),
            ("a.lua", "local x = 1\nfunction f() end\n", &[2]),
        ];
        for &(path, content, expected) in cases {
            let lines = syntax_definition_lines(path, content)
                .unwrap_or_else(|| panic!("{path}: no syntax tree"));
            assert_eq!(
                lines.into_iter().collect::<Vec<_>>(),
                expected.to_vec(),
                "{path}"
            );
        }
    }

    #[test]
    fn tree_sitter_detects_boundaries_and_retains_small_definitions_when_coalesced() {
        let cases = [
            (
                "src/lib.rs",
                "fn first() {\n    return 1;\n}\npub fn second() {\n    return 2;\n}",
                "pub fn second()",
                4,
            ),
            (
                "src/lib.ts",
                "export function first() { return 1; }\nexport function second() { return 2; }",
                "export function second()",
                2,
            ),
            (
                "src/lib.py",
                "def first():\n    return 1\n\ndef second():\n    return 2",
                "def second():",
                4,
            ),
            (
                "src/lib.c",
                "int first() { return 1; }\nint second() { return 2; }",
                "int second()",
                2,
            ),
            (
                "src/lib.cpp",
                "int first() { return 1; }\nint second() { return 2; }",
                "int second()",
                2,
            ),
            (
                "src/lib.go",
                "func first() int { return 1 }\nfunc second() int { return 2 }",
                "func second()",
                2,
            ),
            (
                "src/lib.java",
                "class Sample {\n    int first() { return 1; }\n    int second() { return 2; }\n}",
                "int second()",
                3,
            ),
            (
                "src/lib.php",
                "<?php\nclass Sample {\n    public function first() { return 1; }\n    public function second() { return 2; }\n}",
                "public function second()",
                4,
            ),
            (
                "src/lib.PHP",
                "<?php\nnamespace App;\ntrait Sample {\n    public function first() { return 1; }\n    public function second() { return 2; }\n}",
                "public function second()",
                5,
            ),
            (
                "src/lib.js",
                "function first() { return 1; }\nfunction second() { return 2; }",
                "function second()",
                2,
            ),
        ];
        for (path, content, second_definition, line) in cases {
            assert!(is_code_source(path), "not recognized as code: {path}");
            assert!(
                syntax_definition_lines(path, content)
                    .unwrap()
                    .contains(&line),
                "missing Tree-sitter definition for {path}"
            );
            let result = chunks(vec![Document {
                path: path.into(),
                kind: "knowledge".into(),
                content: content.into(),
            }]);
            assert_eq!(result.len(), 1, "small definitions not packed for {path}");
            let chunk = result.values().next().unwrap();
            assert!(
                chunk.text.contains(second_definition),
                "missing definition for {path}"
            );
            assert_eq!(chunk.line, 1, "wrong packed source line for {path}");
            assert_eq!(chunk.text.trim_end(), content, "lost source for {path}");
        }
    }

    #[test]
    fn substantial_definitions_remain_separate_and_small_symbols_are_retained() {
        let body = format!("    // {}\n", "explanation ".repeat(25));
        let content = format!("fn first() {{\n{body}}}\nfn second() {{\n{body}}}\n");
        let result = chunks(vec![Document {
            path: "src/lib.rs".into(),
            kind: "knowledge".into(),
            content,
        }]);
        assert_eq!(result.len(), 2);
        assert!(result["src/lib.rs#0"].text.contains("fn first()"));
        assert!(!result["src/lib.rs#0"].text.contains("fn second()"));
        assert_eq!(result["src/lib.rs#1"].line, 4);

        let content = "import { x } from './x';\n\n// Keep this explanation.\nexport type Id = string;\nexport const zero = 0;\nexport const disabled = false;\n";
        let result = chunks(vec![Document {
            path: "src/types.ts".into(),
            kind: "knowledge".into(),
            content: content.into(),
        }]);
        assert_eq!(result.len(), 1);
        assert_eq!(result["src/types.ts#0"].text, content);
        assert_eq!(result["src/types.ts#0"].hash, hash(embedding_text(&result["src/types.ts#0"]).as_bytes()));
    }

    #[test]
    fn many_tiny_definitions_share_bounded_passages_without_losing_symbols() {
        let content: String = (0..100)
            .map(|index| format!("export function symbol_{index}() {{ return {index}; }}\n"))
            .collect();
        let result = chunks(vec![Document {
            path: "src/symbols.ts".into(),
            kind: "knowledge".into(),
            content: content.clone(),
        }]);
        assert!(
            result.len() <= 7,
            "tiny definitions fragmented into {} passages",
            result.len()
        );
        for index in 0..100 {
            let definition = format!("export function symbol_{index}()");
            assert_eq!(
                result
                    .values()
                    .map(|chunk| chunk.text.matches(&definition).count())
                    .sum::<usize>(),
                1
            );
        }
        let lines: Vec<_> = content.lines().collect();
        for chunk in result.values() {
            assert_eq!(chunk.text.lines().next().unwrap(), lines[chunk.line - 1]);
            assert!(chunk.text.chars().count() <= MAX_CHUNK_CHARS);
        }
    }

    #[test]
    fn closing_delimiters_get_context_without_dropping_source_or_exceeding_limit() {
        let content = format!("{}\n{}\n}}\n", "a".repeat(398), "b".repeat(350));
        let result = chunks(vec![Document {
            path: "notes.txt".into(),
            kind: "knowledge".into(),
            content: content.clone(),
        }]);
        assert_eq!(result.len(), 2);
        assert_eq!(result["notes.txt#0"].line, 1);
        assert_eq!(result["notes.txt#1"].line, 2);
        assert_eq!(
            format!(
                "{}{}",
                result["notes.txt#0"].text, result["notes.txt#1"].text
            ),
            content
        );
        for chunk in result.values() {
            assert!(has_chunk_content(&chunk.text));
            assert!(chunk.text.chars().count() <= MAX_CHUNK_CHARS);
            assert_eq!(chunk.hash, hash(embedding_text(chunk).as_bytes()));
        }
        let result = chunks(vec![Document {
            path: "symbols.txt".into(),
            kind: "knowledge".into(),
            content: "{}\n🙂\n---\n".into(),
        }]);
        assert_eq!(result.len(), 1);
        assert_eq!(result["symbols.txt#0"].text, "{}\n🙂\n---\n");
    }

    #[test]
    fn chunk_packing_preserves_unicode_source_order_and_line_offsets() {
        let content = format!(
            "\n{}\n\n{}\nlast line\n",
            "é".repeat(1600),
            "界".repeat(300)
        );
        let result = chunks(vec![Document {
            path: "unicode.txt".into(),
            kind: "knowledge".into(),
            content: content.clone(),
        }]);
        let mut ordered: Vec<_> = result.iter().collect();
        ordered.sort_by_key(|(id, _)| id.rsplit_once('#').unwrap().1.parse::<usize>().unwrap());
        let joined: String = ordered
            .iter()
            .map(|(_, chunk)| chunk.text.as_str())
            .collect();
        assert_eq!(
            joined
                .chars()
                .filter(|value| !value.is_whitespace())
                .collect::<String>(),
            content
                .chars()
                .filter(|value| !value.is_whitespace())
                .collect::<String>()
        );
        let lines: Vec<_> = content.lines().collect();
        for (_, chunk) in ordered {
            assert!(chunk.text.chars().count() <= MAX_CHUNK_CHARS);
            assert!(lines[chunk.line - 1].contains(chunk.text.lines().next().unwrap()));
        }
    }

    #[test]
    fn syntax_chunking_falls_back_for_parse_errors_large_and_unknown_files() {
        let invalid = "fn first() {\npub fn second() {\n";
        assert!(syntax_definition_lines("src/lib.rs", invalid).is_none());
        assert!(
            syntax_definition_lines("src/large.rs", &" ".repeat(MAX_TREE_SITTER_BYTES + 1))
                .is_none()
        );
        assert!(syntax_definition_lines("src/component.vue", "export default {}").is_none());
        let fallback = chunks(vec![Document {
            path: "src/lib.rs".into(),
            kind: "knowledge".into(),
            content: invalid.into(),
        }]);
        assert!(fallback
            .values()
            .any(|chunk| chunk.text.contains("fn first")));
        assert!(fallback
            .values()
            .any(|chunk| chunk.text.contains("pub fn second")));
    }

    #[test]
    fn rejects_generation_path_traversal() {
        assert!(valid_generation("store-0123456789abcdef01234567"));
        assert!(!valid_generation("store-../../private"));
        assert!(!valid_generation("../store-0123456789abcdef01234567"));
        assert!(!valid_generation("store-0123456789abcdef0123456g"));
    }

    #[test]
    fn filtered_search_oversamples_with_a_hard_candidate_bound() {
        assert_eq!(candidate_limit(80, 5, true), 80);
        assert_eq!(candidate_limit(10_000, 5, true), 256);
        assert_eq!(candidate_limit(10_000, 100, true), 1600);
        assert_eq!(candidate_limit(10_000, 100, false), 100);
        assert_eq!(
            candidate_limit(usize::MAX, usize::MAX, true),
            MAX_SEARCH_CANDIDATES
        );
    }

    #[test]
    fn batches_cover_input_once_and_balance_lengths() {
        let owned: Vec<_> = (1..=35).map(|size| "x".repeat(size)).collect();
        let input: Vec<_> = owned.iter().map(String::as_str).collect();
        let batches = embedding_batches(&input, 8);
        assert_eq!(
            batches.iter().map(|batch| batch[0]).collect::<Vec<_>>(),
            vec![0, 32, 8, 24, 16]
        );
        assert!(batches
            .iter()
            .all(|batch| !batch.is_empty() && batch.len() <= 8));
        let mut indices: Vec<_> = batches.into_iter().flatten().collect();
        indices.sort();
        assert_eq!(indices, (0..35).collect::<Vec<_>>());
        assert!(embedding_batches(&[], 8).is_empty());
    }

    #[test]
    fn bounded_pipeline_consumes_each_result_and_propagates_failures() {
        use embsearch_core::MockEmbedder;
        let runtime = Runtime {
            workers: 3,
            threads: 1,
            batch: 2,
            ..Runtime::default()
        };
        let primary = MockEmbedder::new(8);
        let mut received = BTreeMap::new();
        embed_parallel(
            &primary,
            runtime,
            &["a", "bb", "ccc", "dddd", "ee", "f"],
            || Ok(MockEmbedder::new(8)),
            |index, vector| {
                assert_eq!(vector.unwrap().len(), 8);
                assert!(received.insert(index, ()).is_none());
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(received.len(), 6);
        let error = embed_parallel(
            &primary,
            runtime,
            &["a"; 64],
            || Ok(MockEmbedder::new(8)),
            |_, _| Err("spool write failed".into()),
        )
        .unwrap_err();
        assert!(error.to_string().contains("spool write failed"));
        let error = embed_parallel(
            &primary,
            runtime,
            &["a"; 64],
            || Err("session creation failed".into()),
            |_, _| Ok(()),
        )
        .unwrap_err();
        assert!(error.to_string().contains("session creation failed"));
        embed_parallel(
            &primary,
            runtime,
            &[],
            || Err("must not load".into()),
            |_, _| Err("must not consume".into()),
        )
        .unwrap();
    }

    #[test]
    fn serialized_hash_matches_previous_buffered_hash() {
        let value = chunks(vec![Document {
            path: "a.md".into(),
            kind: "knowledge".into(),
            content: "a\nb".into(),
        }]);
        assert_eq!(
            serialized_hash(&value).unwrap(),
            hash(&serde_json::to_vec(&value).unwrap())
        );
    }

    #[test]
    fn batches_are_indexed_directly_without_temporary_vector_files() {
        use embsearch_core::MockEmbedder;
        let cache = std::env::temp_dir().join(format!("kimono-direct-{}", std::process::id()));
        fs::create_dir_all(&cache).unwrap();
        let shared = Arc::new(MockEmbedder::new(8));
        let mut db = Database::new(SharedEmbedder(Arc::clone(&shared)), Metric::Cosine);
        let mut inserted = 0;
        let texts: Vec<String> = (0..64).map(|index| format!("passage {index}")).collect();
        let refs: Vec<&str> = texts.iter().map(String::as_str).collect();
        let runtime = Runtime {
            workers: 2,
            threads: 1,
            batch: 4,
            ..Runtime::default()
        };
        embed_parallel(
            &*shared,
            runtime,
            &refs,
            || Ok(MockEmbedder::new(8)),
            |index, vector| {
                if let Some(vector) = vector {
                    db.add_vector(&format!("c{index}"), vector)?;
                    inserted += 1;
                }
                // Inserted progressively, never accumulated in a cache-side file.
                assert_eq!(fs::read_dir(&cache)?.count(), 0);
                Ok(())
            },
        )
        .unwrap();
        assert!(inserted > 0);
        assert_eq!(db.len(), inserted);
        fs::remove_dir_all(&cache).unwrap();
    }
}
