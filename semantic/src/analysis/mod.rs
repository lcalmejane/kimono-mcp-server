//! `analyze`: one tree-sitter analysis per file (`code-graph/1#/$defs/fileAnalysis`):
//! symbols, raw references and calls. See `rules/links.json` and `schemas/code-graph-1.schema.json`.

mod calls;
mod legacy;
mod references;
mod rules;
mod symbols;
pub mod text;
pub mod tree;

pub use rules::rules;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;
use tree_sitter::{Language, Parser, Tree};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Range {
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Symbol {
    pub name: String,
    pub kind: String,
    pub range: Range,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub signature: Option<String>,
    /// Byte span of the definition (enclosing symbol of a call); not serialized.
    #[serde(skip)]
    pub span: (usize, usize),
}

impl Symbol {
    pub fn qualified(&self) -> String {
        match &self.parent {
            Some(parent) => format!("{parent}.{}", self.name),
            None => self.name.clone(),
        }
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn serialize_weak<S: serde::Serializer>(_: &bool, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_bool(true)
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Reference {
    pub to: Vec<String>,
    pub kind: String,
    #[serde(skip_serializing_if = "is_false", serialize_with = "serialize_weak")]
    pub weak: bool,
    pub confidence: String,
    pub line: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct FileAnalysis {
    pub path: String,
    pub language: String,
    pub symbols: Vec<Symbol>,
    pub references: Vec<Reference>,
    /// Names the file calls or includes that no file of the workspace defines: a later definition concerns it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unknown: Vec<String>,
}

/// Symbols of a file analysed earlier, used to resolve calls into files outside the batch.
#[derive(Clone, Debug, Deserialize)]
pub struct ContextFile {
    pub path: String,
    #[serde(default)]
    pub symbols: Vec<Symbol>,
}

/// Grammar ids that links.ts injects without an extension of their own.
fn injected_language(id: &str) -> Option<Language> {
    Some(match id {
        "md" => tree_sitter_md::LANGUAGE.into(),
        "md.inline" => tree_sitter_md::INLINE_LANGUAGE.into(),
        "html" => tree_sitter_html::LANGUAGE.into(),
        "javascript" => tree_sitter_javascript::LANGUAGE.into(),
        "css" => tree_sitter_css::LANGUAGE.into(),
        _ => return None,
    })
}

/// Language of a grammar id of `rules/links.json`: one of its extensions, mapped like the chunker.
pub fn language_for_grammar(id: &str) -> Option<Language> {
    static FIRST_EXTENSION: OnceLock<HashMap<String, String>> = OnceLock::new();
    if let Some(language) = injected_language(id) {
        return Some(language);
    }
    let extensions = FIRST_EXTENSION.get_or_init(|| {
        let mut first: BTreeMap<String, String> = BTreeMap::new();
        for (extension, grammar) in &rules().extensions {
            let entry = first
                .entry(grammar.clone())
                .or_insert_with(|| extension.clone());
            if extension < entry {
                *entry = extension.clone();
            }
        }
        first.into_iter().collect()
    });
    let extension = extensions.get(id)?;
    crate::official_language(extension).or_else(|| crate::grammars::language_for(extension))
}

/// Host-file syntax tree, or `None` when the grammar is missing or the text too long.
pub fn parse(grammar: &str, content: &str) -> Option<Tree> {
    if text::js_len(content) > rules().limits.max_syntax_bytes {
        return None;
    }
    let language = language_for_grammar(grammar)?;
    let mut parser = Parser::new();
    parser.set_language(&language).ok()?;
    parser.parse(content, None)
}

pub fn sort_references(references: &mut [Reference]) {
    references.sort_by(|left, right| {
        left.line
            .cmp(&right.line)
            .then_with(|| text::locale_compare(&left.to[0], &right.to[0]))
            .then_with(|| left.kind.cmp(&right.kind))
    });
}

pub fn sort_symbols(symbols: &mut [Symbol]) {
    symbols.sort_by(|left, right| {
        left.range
            .start
            .cmp(&right.range.start)
            .then_with(|| text::locale_compare(&left.name, &right.name))
    });
}

/// Grammar id of a document: its extension in `rules/links.json`, then its content when languages share the extension.
fn grammar_of(path: &str, content: &str) -> Option<&'static str> {
    Some(legacy::refine(rules().grammar_for(path)?, path, content))
}

/// Grammar id and syntax tree of a document, when `rules/links.json` gives it a grammar.
pub fn parse_document(path: &str, content: &str) -> Option<(&'static str, Tree)> {
    let grammar = grammar_of(path, content)?;
    Some((grammar, parse(grammar, content)?))
}

/// Sorted symbols of a document read by line rules (COBOL, RPG, JCL…), `None` for the other languages.
pub fn legacy_symbols(path: &str, content: &str) -> Option<Vec<Symbol>> {
    let grammar = grammar_of(path, content).filter(|grammar| legacy::is_legacy(grammar))?;
    let (mut symbols, _) = legacy::read(grammar, path, content)?;
    sort_symbols(&mut symbols);
    Some(symbols)
}

/// Sorted symbols of a parsed document.
pub fn symbols_of(grammar: &str, tree: &Tree, content: &str) -> Vec<Symbol> {
    let mut symbols = symbols::extract(grammar, tree, content);
    sort_symbols(&mut symbols);
    symbols
}

/// Symbol kinds that start a passage of their own.
pub fn opens_passage(kind: &str) -> bool {
    matches!(
        kind,
        "module" | "namespace" | "class" | "struct" | "interface" | "trait" | "enum" | "type_alias"
            | "function" | "method" | "constructor" | "macro" | "heading" | "section"
    )
}

/// Context header of a passage (A1): `path › container › symbol`, then the signature, for the
/// innermost symbol whose range holds the first line of the passage; the path alone otherwise.
pub fn passage_context(path: &str, symbols: &[Symbol], line: usize) -> String {
    let symbol = symbols
        .iter()
        .filter(|symbol| symbol.range.start <= line && line <= symbol.range.end)
        .max_by(|left, right| {
            left.range.start.cmp(&right.range.start).then_with(|| right.range.end.cmp(&left.range.end))
        });
    let Some(symbol) = symbol else { return path.to_owned() };
    let mut header = path.to_owned();
    for segment in symbol.parent.iter().map(String::as_str).chain([symbol.name.as_str()]) {
        header.push_str(" \u{203a} ");
        header.push_str(segment);
    }
    if let Some(signature) = &symbol.signature {
        header.push('\n');
        header.push_str(signature);
    }
    header
}

pub struct Document<'a> {
    pub path: &'a str,
    pub content: &'a str,
}

/// Results in the order of the items, computed on half of the processors Kimono may use. `None`: that item failed.
fn parallel<T: Sync, R: Send>(items: &[T], task: impl Fn(&T) -> R + Sync) -> Vec<Option<R>> {
    let processors = std::thread::available_parallelism().map_or(1, usize::from);
    let percent = std::env::var("KIMONO_SEMANTIC_CPU_PERCENT")
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .filter(|value| (1..=100).contains(value))
        .unwrap_or(80);
    let width = (processors * percent / 200).clamp(1, items.len().max(1));
    let next = AtomicUsize::new(0);
    let work = || {
        let mut done = Vec::new();
        loop {
            let position = next.fetch_add(1, Ordering::Relaxed);
            let Some(item) = items.get(position) else {
                return done;
            };
            done.push((position, guarded(|| task(item))));
        }
    };
    let mut results: Vec<(usize, Option<R>)> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..width)
            .map_while(|_| {
                std::thread::Builder::new().stack_size(tree::STACK).spawn_scoped(scope, work).ok()
            })
            .collect();
        // No thread left for this process: this one does the work.
        let mut results = if workers.is_empty() { work() } else { Vec::new() };
        for worker in workers {
            results.extend(worker.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic)));
        }
        results
    });
    results.sort_by_key(|(position, _)| *position);
    results.into_iter().map(|(_, result)| result).collect()
}

/// The result of a task on one file, or `None` when it panics: a file never costs the others.
fn guarded<R>(task: impl FnOnce() -> R) -> Option<R> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(task)).ok()
}

/// [`guarded`], on a thread whose stack holds the walk of a deep syntax tree.
pub fn on_own_stack<R: Send>(task: impl FnOnce() -> R + Send) -> Option<R> {
    std::thread::scope(|scope| {
        std::thread::Builder::new().stack_size(tree::STACK).spawn_scoped(scope, task).ok()?.join().ok()
    })
}

/// Analyses of a request, and the paths of the files whose analysis failed.
#[derive(Default)]
pub struct Outcome {
    pub analyses: Vec<FileAnalysis>,
    pub failed: Vec<String>,
}

struct Parsed<'d> {
    path: &'d str,
    content: &'d str,
    grammar: &'static str,
    tree: Option<Tree>,
    reading: Option<legacy::Reading>,
    symbols: Vec<Symbol>,
}

/// Documents without a grammar or under a hidden path are skipped.
fn read<'d>(document: &Document<'d>) -> Option<Parsed<'d>> {
    if rules().is_hidden(document.path) {
        return None;
    }
    let grammar = grammar_of(document.path, document.content)?;
    let (mut symbols, reading, tree) = match legacy::read(grammar, document.path, document.content) {
        Some((symbols, reading)) => (symbols, Some(reading), None),
        None => {
            let tree = parse(grammar, document.content);
            let symbols = tree
                .as_ref()
                .map(|tree| symbols::extract(grammar, tree, document.content))
                .unwrap_or_default();
            (symbols, None, tree)
        }
    };
    sort_symbols(&mut symbols);
    Some(Parsed {
        path: document.path,
        content: document.content,
        grammar,
        tree,
        reading,
        symbols,
    })
}

/// `analyze` with `symbolsOnly`: what the files define, without their references.
pub fn define(documents: &[Document]) -> Outcome {
    let (parsed, failed) = read_all(documents);
    let analyses = parsed
        .into_iter()
        .map(|file| FileAnalysis {
            path: file.path.into(),
            language: file.grammar.into(),
            symbols: file.symbols,
            references: Vec::new(),
            unknown: Vec::new(),
        })
        .collect();
    Outcome { analyses, failed }
}

fn read_all<'d>(documents: &[Document<'d>]) -> (Vec<Parsed<'d>>, Vec<String>) {
    let (mut parsed, mut failed) = (Vec::new(), Vec::new());
    for (document, file) in documents.iter().zip(parallel(documents, read)) {
        match file {
            Some(file) => parsed.extend(file),
            None => failed.push(document.path.to_owned()),
        }
    }
    (parsed, failed)
}

/// `analyze` over a batch. `files` lists the repository paths (existence checks of call targets; defaults to the
/// batch); `context` brings symbols of files outside the batch.
pub fn analyze(
    documents: &[Document],
    files: Option<&[String]>,
    context: &[ContextFile],
) -> Outcome {
    let rules = rules();
    let (parsed, mut failed) = read_all(documents);
    let mut tables: HashMap<String, Vec<Symbol>> = context
        .iter()
        .filter(|file| !rules.is_hidden(&file.path))
        .map(|file| (file.path.clone(), file.symbols.clone()))
        .collect();
    for file in &parsed {
        tables.insert(file.path.to_owned(), file.symbols.clone());
    }
    let files: HashSet<String> = match files {
        Some(files) => files
            .iter()
            .filter(|path| !rules.is_hidden(path))
            .cloned()
            .collect(),
        None => tables.keys().cloned().collect(),
    };
    let workspace = calls::Workspace::new(&files, &tables);
    let catalogue = parsed
        .iter()
        .any(|file| file.reading.is_some())
        .then(|| legacy::Catalogue::new(&files, &tables));
    let results = parallel(&parsed, |file| {
        let (mut references, mut unknown) = (Vec::new(), Vec::new());
        if let (Some(catalogue), Some(reading)) = (&catalogue, &file.reading) {
            (references, unknown) = legacy::references(
                catalogue, file.grammar, file.path, &file.symbols, reading, rules.limits.max_references,
            );
        } else {
            references.extend(references::Collector::new(file.path).extract(
                file.grammar,
                file.content,
                file.tree.as_ref(),
            ));
            if let Some(tree) = &file.tree {
                let (calls, missing) =
                    calls::extract(&workspace, file.grammar, file.path, tree, file.content, &file.symbols);
                references.extend(calls);
                unknown = missing;
            }
            sort_references(&mut references);
        }
        FileAnalysis {
            path: file.path.into(),
            language: file.grammar.into(),
            symbols: file.symbols.clone(),
            references,
            unknown,
        }
    });
    let mut analyses = Vec::with_capacity(results.len());
    for (file, analysis) in parsed.iter().zip(results) {
        match analysis {
            Some(analysis) => analyses.push(analysis),
            None => failed.push(file.path.to_owned()),
        }
    }
    Outcome { analyses, failed }
}

#[cfg(test)]
mod tests;
