//! Optional cross-encoder reranker (D2 of the code-graph plan): `kimono-semantic --rerank <model directory>`.
//!
//! The model directory holds `model.onnx` (an XLM-RoBERTa sequence classifier such as bge-reranker-v2-m3, one logit
//! per pair) and `tokenizer.json`. The process loads them once and then answers one JSON request per stdin line:
//!
//! `{"version":1,"id":"…","query":"…","passages":["…"],"maxTokens":128}`
//!
//! with `{"version":1,"id":"…","ok":true,"scores":[…],"ms":…,"tokens":…}` (scores in 0..1, the sigmoid of the logit,
//! in the passages' order), or `{"ok":false,"error":"…"}`. End of input stops the process. Kimono decides which
//! candidates to send, the time budget and the fallback: this side only scores.

use ndarray::Array2;
use ort::session::Session;
use ort::value::{DynValue, Value};
use serde::Deserialize;
use std::collections::HashMap;
use std::io::{BufRead, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;
use tokenizers::Tokenizer;

use crate::Result;

/// Hard limits of the protocol: Kimono sends at most 20 candidates of at most 256 tokens.
pub const MAX_PASSAGES: usize = 50;
pub const MAX_PASSAGE_TOKENS: usize = 256;
pub const MIN_PASSAGE_TOKENS: usize = 16;
pub const DEFAULT_PASSAGE_TOKENS: usize = 128;
/// The query rarely needs more; a longer one is cut so that the passage keeps its budget.
pub const MAX_QUERY_TOKENS: usize = 64;
const MAX_LINE_BYTES: usize = 1024 * 1024;
const MAX_TEXT_BYTES: usize = 32 * 1024;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RerankRequest {
    pub version: u32,
    pub id: String,
    pub query: String,
    pub passages: Vec<String>,
    #[serde(rename = "maxTokens")]
    pub max_tokens: Option<usize>,
}

impl RerankRequest {
    pub fn validate(&self) -> Result<usize> {
        if self.version != 1 || self.id.is_empty() || self.id.len() > 128 {
            return Err("Invalid rerank protocol version or request ID".into());
        }
        if self.query.trim().is_empty() || self.query.len() > MAX_TEXT_BYTES {
            return Err("query must be non-empty and at most 32768 UTF-8 bytes".into());
        }
        if self.passages.len() > MAX_PASSAGES {
            return Err(format!("at most {MAX_PASSAGES} passages can be reranked").into());
        }
        if self
            .passages
            .iter()
            .any(|passage| passage.len() > MAX_TEXT_BYTES)
        {
            return Err("each passage must be at most 32768 UTF-8 bytes".into());
        }
        let tokens = self.max_tokens.unwrap_or(DEFAULT_PASSAGE_TOKENS);
        if !(MIN_PASSAGE_TOKENS..=MAX_PASSAGE_TOKENS).contains(&tokens) {
            return Err(
                format!("maxTokens must be {MIN_PASSAGE_TOKENS}-{MAX_PASSAGE_TOKENS}").into(),
            );
        }
        Ok(tokens)
    }
}

/// Special tokens of the XLM-RoBERTa pair template: `<s> query </s></s> passage </s>`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PairTokens {
    pub cls: u32,
    pub sep: u32,
    pub pad: u32,
}

impl PairTokens {
    pub fn from_tokenizer(tokenizer: &Tokenizer) -> Result<Self> {
        let id = |token: &str| {
            tokenizer
                .token_to_id(token)
                .ok_or_else(|| format!("reranker tokenizer has no {token} token"))
        };
        Ok(Self {
            cls: id("<s>")?,
            sep: id("</s>")?,
            pad: id("<pad>")?,
        })
    }
}

/// Token ids of one pair: the query cut to `MAX_QUERY_TOKENS`, the passage cut to `passage_tokens`.
pub fn pair_ids(
    query: &[u32],
    passage: &[u32],
    passage_tokens: usize,
    special: PairTokens,
) -> Vec<u32> {
    let query = &query[..query.len().min(MAX_QUERY_TOKENS)];
    let passage = &passage[..passage.len().min(passage_tokens)];
    let mut ids = Vec::with_capacity(query.len() + passage.len() + 4);
    ids.push(special.cls);
    ids.extend_from_slice(query);
    ids.push(special.sep);
    ids.push(special.sep);
    ids.extend_from_slice(passage);
    ids.push(special.sep);
    ids
}

/// Pads the pairs to one batch: `(input_ids, attention_mask)`.
pub fn batch(pairs: &[Vec<u32>], pad: u32) -> (Array2<i64>, Array2<i64>) {
    let rows = pairs.len();
    let columns = pairs.iter().map(Vec::len).max().unwrap_or(0);
    let mut ids = Array2::<i64>::from_elem((rows, columns), pad as i64);
    let mut mask = Array2::<i64>::zeros((rows, columns));
    for (row, pair) in pairs.iter().enumerate() {
        for (column, &id) in pair.iter().enumerate() {
            ids[[row, column]] = id as i64;
            mask[[row, column]] = 1;
        }
    }
    (ids, mask)
}

pub fn sigmoid(logit: f32) -> f32 {
    1.0 / (1.0 + (-logit).exp())
}

pub struct Reranker {
    session: Session,
    tokenizer: Tokenizer,
    special: PairTokens,
}

impl Reranker {
    pub fn load(model: &Path) -> Result<Self> {
        // From the file, not from a copy in memory: the int8 graph is 571 MB.
        let session = Session::builder()?.commit_from_file(model.join("model.onnx"))?;
        let tokenizer = Tokenizer::from_file(model.join("tokenizer.json"))
            .map_err(|error| format!("Invalid reranker tokenizer: {error}"))?;
        let special = PairTokens::from_tokenizer(&tokenizer)?;
        if !session.inputs.iter().any(|input| input.name == "input_ids")
            || !session
                .inputs
                .iter()
                .any(|input| input.name == "attention_mask")
        {
            return Err("Reranker ONNX must declare input_ids and attention_mask".into());
        }
        Ok(Self {
            session,
            tokenizer,
            special,
        })
    }

    fn tokens(&self, text: &str) -> Result<Vec<u32>> {
        Ok(self
            .tokenizer
            .encode(text, false)
            .map_err(|error| format!("Reranker tokenization failed: {error}"))?
            .get_ids()
            .to_vec())
    }

    /// Scores every passage against the query; returns the scores and the number of tokens processed.
    pub fn score(
        &mut self,
        query: &str,
        passages: &[String],
        passage_tokens: usize,
    ) -> Result<(Vec<f32>, usize)> {
        if passages.is_empty() {
            return Ok((Vec::new(), 0));
        }
        let query = self.tokens(query)?;
        let pairs = passages
            .iter()
            .map(|passage| {
                Ok(pair_ids(
                    &query,
                    &self.tokens(passage)?,
                    passage_tokens,
                    self.special,
                ))
            })
            .collect::<Result<Vec<_>>>()?;
        let tokens = pairs.iter().map(Vec::len).sum();
        let (ids, mask) = batch(&pairs, self.special.pad);
        let rows = pairs.len();
        let mut inputs = HashMap::<String, DynValue>::new();
        for input in &self.session.inputs {
            let value: DynValue = match input.name.as_str() {
                "input_ids" => Value::from_array(ids.clone())?.into(),
                "attention_mask" => Value::from_array(mask.clone())?.into(),
                "token_type_ids" => Value::from_array(Array2::<i64>::zeros(ids.raw_dim()))?.into(),
                name => return Err(format!("Unsupported reranker ONNX input '{name}'").into()),
            };
            inputs.insert(input.name.clone(), value);
        }
        let outputs = self.session.run(inputs)?;
        if outputs.len() == 0 {
            return Err("Reranker returned no output tensor".into());
        }
        let (shape, data) = outputs[0].try_extract_tensor::<f32>()?;
        // A sequence classifier with one label: [rows, 1] (or [rows]).
        let width = match shape.len() {
            1 => 1,
            2 => shape[1] as usize,
            _ => 0,
        };
        if width != 1 || shape[0] as usize != rows || data.len() != rows {
            return Err(format!("Reranker returned an unexpected tensor shape: {shape:?}").into());
        }
        let scores: Vec<f32> = data.iter().map(|&logit| sigmoid(logit)).collect();
        if scores.iter().any(|score| !score.is_finite()) {
            return Err("Reranker returned a non-finite score".into());
        }
        Ok((scores, tokens))
    }
}

fn configure(device: &str) -> Result<()> {
    let threads = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(4)
        .clamp(1, 8);
    let options = ort::environment::GlobalThreadPoolOptions::default()
        .with_intra_threads(threads)?
        .with_inter_threads(1)?
        .with_spin_control(false)?;
    ort::init()
        .with_execution_providers(crate::device::providers(device)?)
        .with_global_thread_pool(options)
        .commit()?;
    Ok(())
}

fn respond(id: &str, result: Result<(Vec<f32>, usize, f64)>) -> serde_json::Value {
    match result {
        Ok((scores, tokens, ms)) => serde_json::json!({
            "version": 1, "id": id, "ok": true, "scores": scores, "tokens": tokens, "ms": ms
        }),
        Err(error) => {
            serde_json::json!({ "version": 1, "id": id, "ok": false, "error": error.to_string() })
        }
    }
}

/// Scores `(query, passages, passage tokens)`; returns the scores and the number of tokens processed.
pub type Scorer<'a> = dyn FnMut(&str, &[String], usize) -> Result<(Vec<f32>, usize)> + 'a;

/// Answers one request line (the model is loaded on first use, so a broken model reports per request).
pub fn handle_line(line: &str, scorer: &mut Scorer) -> serde_json::Value {
    let id = serde_json::from_str::<serde_json::Value>(line)
        .ok()
        .and_then(|value| {
            value
                .get("id")
                .and_then(|id| id.as_str())
                .map(str::to_owned)
        })
        .unwrap_or_default();
    let result = (|| -> Result<(Vec<f32>, usize, f64)> {
        if line.len() > MAX_LINE_BYTES {
            return Err("Rerank protocol message exceeds 1 MiB".into());
        }
        let request: RerankRequest = serde_json::from_str(line)?;
        let tokens = request.validate()?;
        let started = Instant::now();
        let (scores, processed) = scorer(&request.query, &request.passages, tokens)?;
        Ok((
            scores,
            processed,
            (started.elapsed().as_secs_f64() * 10_000.0).round() / 10.0,
        ))
    })();
    respond(&id, result)
}

/// `kimono-semantic --rerank <model directory>`: loads the model, then serves stdin until it closes.
pub fn run(model: PathBuf) -> Result<()> {
    if !model.is_absolute() {
        return Err("Reranker model directory must be absolute".into());
    }
    let device =
        std::env::var("KIMONO_SEMANTIC_RERANK_DEVICE").unwrap_or_else(|_| "cpu".to_owned());
    if !["cpu", "coreml", "cuda"].contains(&device.as_str()) {
        return Err("KIMONO_SEMANTIC_RERANK_DEVICE must be cpu, coreml or cuda".into());
    }
    configure(&device)?;
    let mut loaded: Option<Reranker> = None;
    let mut load_error: Option<String> = None;
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut output = BufWriter::new(stdout.lock());
    let mut line = String::new();
    let mut input = stdin.lock();
    loop {
        line.clear();
        if input.read_line(&mut line)? == 0 {
            return Ok(());
        }
        if line.trim().is_empty() {
            continue;
        }
        let mut score =
            |query: &str, passages: &[String], tokens: usize| -> Result<(Vec<f32>, usize)> {
                if loaded.is_none() {
                    if let Some(error) = &load_error {
                        return Err(error.clone().into());
                    }
                    match Reranker::load(&model) {
                        Ok(reranker) => loaded = Some(reranker),
                        Err(error) => {
                            let message = format!("Reranker model could not be loaded: {error}");
                            load_error = Some(message.clone());
                            return Err(message.into());
                        }
                    }
                }
                loaded
                    .as_mut()
                    .ok_or("Reranker model is not loaded")?
                    .score(query, passages, tokens)
            };
        let response = handle_line(&line, &mut score);
        serde_json::to_writer(&mut output, &response)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokenizers::models::wordlevel::WordLevel;
    use tokenizers::pre_tokenizers::whitespace::Whitespace;

    const SPECIAL: PairTokens = PairTokens {
        cls: 0,
        sep: 2,
        pad: 1,
    };

    fn request(value: serde_json::Value) -> Result<usize> {
        serde_json::from_value::<RerankRequest>(value)?.validate()
    }

    #[test]
    fn pair_follows_the_xlm_roberta_template_and_truncates_each_side() {
        let query: Vec<u32> = (100..200).collect();
        let passage: Vec<u32> = (1000..1300).collect();
        let ids = pair_ids(&query, &passage, 128, SPECIAL);
        assert_eq!(ids.len(), 1 + MAX_QUERY_TOKENS + 2 + 128 + 1);
        assert_eq!(ids[0], 0);
        assert_eq!(&ids[1..=MAX_QUERY_TOKENS], &query[..MAX_QUERY_TOKENS]);
        assert_eq!(&ids[MAX_QUERY_TOKENS + 1..MAX_QUERY_TOKENS + 3], &[2, 2]);
        assert_eq!(ids[MAX_QUERY_TOKENS + 3], 1000);
        assert_eq!(*ids.last().unwrap(), 2);
        let short = pair_ids(&[7], &[8, 9], 128, SPECIAL);
        assert_eq!(short, vec![0, 7, 2, 2, 8, 9, 2]);
    }

    #[test]
    fn batch_pads_with_the_pad_token_and_masks_padding() {
        let (ids, mask) = batch(&[vec![0, 5, 2], vec![0, 2]], 1);
        assert_eq!(ids.shape(), &[2, 3]);
        assert_eq!(ids.row(1).to_vec(), vec![0, 2, 1]);
        assert_eq!(mask.row(0).to_vec(), vec![1, 1, 1]);
        assert_eq!(mask.row(1).to_vec(), vec![1, 1, 0]);
    }

    #[test]
    fn sigmoid_maps_logits_to_probabilities() {
        assert!((sigmoid(0.0) - 0.5).abs() < 1e-6);
        assert!(sigmoid(8.0) > 0.99 && sigmoid(-8.0) < 0.01);
    }

    #[test]
    fn requests_are_bounded() {
        let base = serde_json::json!({ "version": 1, "id": "a", "query": "q", "passages": ["p"] });
        assert_eq!(request(base.clone()).unwrap(), DEFAULT_PASSAGE_TOKENS);
        let mut value = base.clone();
        value["maxTokens"] = serde_json::json!(256);
        assert_eq!(request(value).unwrap(), 256);
        for (field, bad) in [
            ("maxTokens", serde_json::json!(257)),
            ("maxTokens", serde_json::json!(8)),
            ("query", serde_json::json!("  ")),
            ("version", serde_json::json!(2)),
            ("passages", serde_json::json!(vec!["p"; MAX_PASSAGES + 1])),
        ] {
            let mut value = base.clone();
            value[field] = bad;
            assert!(request(value).is_err(), "{field} should be rejected");
        }
        let mut unknown = base;
        unknown["extra"] = serde_json::json!(true);
        assert!(serde_json::from_value::<RerankRequest>(unknown).is_err());
    }

    #[test]
    fn special_tokens_come_from_the_tokenizer() {
        let vocab = [
            ("<s>", 0),
            ("<pad>", 1),
            ("</s>", 2),
            ("<unk>", 3),
            ("code", 4),
        ]
        .into_iter()
        .map(|(token, id)| (token.to_owned(), id))
        .collect();
        let model = WordLevel::builder()
            .vocab(vocab)
            .unk_token("<unk>".into())
            .build()
            .unwrap();
        let mut tokenizer = Tokenizer::new(model);
        tokenizer.with_pre_tokenizer(Some(Whitespace {}));
        assert_eq!(PairTokens::from_tokenizer(&tokenizer).unwrap(), SPECIAL);
        let empty = Tokenizer::new(
            WordLevel::builder()
                .vocab([("<unk>".to_owned(), 0)].into_iter().collect())
                .unk_token("<unk>".into())
                .build()
                .unwrap(),
        );
        assert!(PairTokens::from_tokenizer(&empty).is_err());
    }

    #[test]
    fn invalid_lines_and_model_errors_answer_without_stopping() {
        let mut failing = |_: &str, _: &[String], _: usize| -> Result<(Vec<f32>, usize)> {
            Err("model missing".into())
        };
        let mut counting =
            |_: &str, passages: &[String], tokens: usize| -> Result<(Vec<f32>, usize)> {
                Ok((vec![0.5; passages.len()], tokens))
            };
        let scored = handle_line(
            r#"{"version":1,"id":"r0","query":"q","passages":["a","b"],"maxTokens":64}"#,
            &mut counting,
        );
        assert_eq!(scored["ok"], true);
        assert_eq!(scored["scores"].as_array().unwrap().len(), 2);
        assert_eq!(scored["tokens"], 64);
        let invalid = handle_line("{not json", &mut failing);
        assert_eq!(invalid["ok"], false);
        let missing = handle_line(
            r#"{"version":1,"id":"r1","query":"q","passages":["p"]}"#,
            &mut failing,
        );
        assert_eq!(missing["id"], "r1");
        assert_eq!(missing["ok"], false);
        assert!(missing["error"].as_str().unwrap().contains("model missing"));
        let bounded = handle_line(
            r#"{"version":1,"id":"r2","query":"q","passages":["p"],"maxTokens":999}"#,
            &mut failing,
        );
        assert!(bounded["error"].as_str().unwrap().contains("maxTokens"));
    }
}
