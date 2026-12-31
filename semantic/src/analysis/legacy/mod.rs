//! Languages read line by line instead of through a tree-sitter grammar: COBOL, RPG, PL/I, Natural, JCL…
//!
//! Fixed columns, embedded SQL or CICS and vendor dialects break a grammar at the first error, and most of these
//! languages have none. A line rule keeps working around what it does not know. `languages.rs` holds the rules; this
//! file applies them: layout and comments, definitions with their ranges, calls, included files.

mod languages;

use super::text::{basename, dirname, extname, in_repo, join};
use super::{Range, Reference, Symbol};
use regex::Regex;
use std::collections::{BTreeMap, HashMap, HashSet};

const SIGNATURE_LIMIT: usize = 200;

#[derive(Clone, Copy, PartialEq)]
pub enum Layout {
    Free,
    /// 80-column cards: a sequence number in columns 73-80 is dropped.
    Card,
    /// Sequence area, indicator in column 7, code in 8-72; or free format.
    Cobol,
    /// Specification letter in column 6 (`C|…` in the rules), or free format from column 8.
    Rpg,
    /// Optional four-digit line numbers.
    Natural,
}

/// Comment marks. `start` applies in column 1 of the code, `inline` anywhere outside a string.
#[derive(Default)]
pub struct Comments {
    pub start: &'static [&'static str],
    pub inline: &'static [&'static str],
    pub block: Option<(&'static str, &'static str)>,
    /// Block that only opens as the first mark of a line (SAS `* … ;`).
    pub leading: Option<(&'static str, &'static str)>,
}

#[derive(Clone, Copy, PartialEq)]
pub enum FileModule {
    No,
    /// The file is the program, whatever it declares (RPG, Natural, CL, REXX).
    Always,
    /// The file is the program when it declares none (JCL procedures).
    WhenNone,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Exports {
    /// Other files can only call the program.
    Programs,
    /// Other files can also call its procedures.
    Procedures,
}

pub struct Definition {
    /// Group 1 is the name, on this line or, with `next`, on the following one.
    pub pattern: Regex,
    pub next: Option<Regex>,
    pub except: Option<Regex>,
    pub kind: &'static str,
    /// A definition ends the open ones of the same or a deeper level.
    pub level: u8,
    /// Only inside the region of the language (COBOL PROCEDURE DIVISION).
    pub in_region: bool,
    /// The first match of the file is its program (PL/I).
    pub first_is_program: bool,
}

/// End of the open definitions of `level` and deeper; group 1, when present, names the one that ends.
pub struct End {
    pub pattern: Regex,
    pub level: u8,
    /// The line is already outside the definition (RPG data structure before its first calculation).
    pub before: bool,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Scope {
    /// Inside the file (`PERFORM paragraph`).
    Local,
    /// The file, then the procedures of the other files, by name.
    Procedure,
    /// The file, then the programs of any language (`CALL 'PAYROLL'`, `EXEC PGM=PAYROLL`).
    Program,
}

pub struct Call {
    pub pattern: Regex,
    pub scope: Scope,
    /// Names that are functions of the language.
    pub except: Option<Regex>,
}

pub struct Inclusion {
    pub pattern: Regex,
    pub kind: &'static str,
    pub extensions: &'static [&'static str],
}

pub struct Language {
    pub layout: Layout,
    pub comments: Comments,
    pub file_module: FileModule,
    pub exports: Exports,
    /// Lines that open and close the region of `in_region` definitions; a file with neither is all region.
    pub region: Option<(Regex, Regex)>,
    pub definitions: Vec<Definition>,
    pub ends: Vec<End>,
    pub calls: Vec<Call>,
    pub inclusions: Vec<Inclusion>,
}

pub fn is_legacy(grammar: &str) -> bool {
    languages::IDS.contains(&grammar)
}

/// Grammar id of a file whose extension several languages share, from its content.
pub fn refine(grammar: &'static str, path: &str, content: &str) -> &'static str {
    languages::refine(grammar, path, content)
}

struct Row<'t> {
    number: usize,
    code: String,
    raw: &'t str,
}

fn columns(line: &str, from: usize, to: usize) -> String {
    line.chars().skip(from).take(to - from).collect()
}

/// Whether COBOL source keeps the sequence area: read from the column of its first recognizable words.
fn cobol_fixed(content: &str) -> bool {
    for line in content.lines().take(400) {
        let upper = line.to_ascii_uppercase();
        if upper.contains("SOURCE") && upper.contains("FREE") {
            return false;
        }
        let indicator = line.chars().nth(6);
        let sequence = line.chars().take(6).all(|c| c == ' ' || c.is_ascii_digit());
        if sequence && line.chars().count() > 6 && matches!(indicator, Some('*' | '/')) {
            return true;
        }
        if let Some(found) = languages::cobol_landmark().find(&upper) {
            return upper[..found.start()].chars().count() >= 7;
        }
    }
    content.lines().find(|line| !line.trim().is_empty()).is_some_and(|line| line.starts_with("       "))
}

/// Code of each line without its margins; a comment line gives an empty text.
fn rows<'t>(language: &Language, content: &'t str) -> Vec<Row<'t>> {
    let first = content.lines().find(|line| !line.trim().is_empty()).unwrap_or("");
    let fixed = match language.layout {
        Layout::Cobol => cobol_fixed(content),
        Layout::Rpg => !first.trim_start().to_ascii_uppercase().starts_with("**FREE"),
        Layout::Natural => languages::numbered().is_match(first),
        Layout::Card => true,
        Layout::Free => false,
    };
    let mut open: Option<&'static str> = None;
    let mut rows = Vec::new();
    for (index, raw) in content.lines().enumerate() {
        let code = match (language.layout, fixed) {
            (Layout::Cobol, true) => match raw.chars().nth(6) {
                Some('*' | '/' | '$') | None => String::new(),
                Some(_) => columns(raw, 7, 72),
            },
            (Layout::Rpg, true) => rpg_code(raw),
            (Layout::Natural, true) => columns(raw, 5, usize::MAX),
            (Layout::Card, _) if raw.chars().count() == 80
                && raw.chars().skip(72).all(|c| c == ' ' || c.is_ascii_digit()) => columns(raw, 0, 72),
            _ => raw.to_owned(),
        };
        let code = uncommented(&code, &language.comments, &mut open);
        rows.push(Row { number: index + 1, code, raw });
    }
    rows
}

fn rpg_code(raw: &str) -> String {
    let specification = raw.chars().nth(5).unwrap_or(' ').to_ascii_uppercase();
    match raw.chars().nth(6) {
        Some('*') => String::new(),
        Some('/') => columns(raw, 6, usize::MAX),
        _ if "HFDIECOP".contains(specification) => format!("{specification}|{}", columns(raw, 6, 80)),
        _ => columns(raw, 7, usize::MAX),
    }
}

fn uncommented(line: &str, comments: &Comments, open: &mut Option<&'static str>) -> String {
    let mut out = String::new();
    let mut rest = line;
    if open.is_none() {
        if comments.start.iter().any(|mark| line.starts_with(mark)) {
            return out;
        }
        if let Some((mark, close)) = comments.leading {
            if line.trim_start().starts_with(mark) {
                *open = Some(close);
            }
        }
    }
    let mut quote = None;
    while let Some(next) = rest.chars().next() {
        if let Some(close) = *open {
            let Some(end) = rest.find(close) else { break };
            *open = None;
            out.push(' ');
            rest = &rest[end + close.len()..];
            continue;
        }
        if quote.is_some() {
            if quote == Some(next) {
                quote = None;
            }
        } else {
            if let Some((mark, close)) = comments.block {
                if rest.starts_with(mark) {
                    *open = Some(close);
                    rest = &rest[mark.len()..];
                    continue;
                }
            }
            if comments.inline.iter().any(|mark| rest.starts_with(mark)) {
                break;
            }
            if matches!(next, '\'' | '"') {
                quote = Some(next);
            }
        }
        out.push(next);
        rest = &rest[next.len_utf8()..];
    }
    if out.trim().is_empty() { String::new() } else { out }
}

fn collapsed(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn stem(path: &str) -> &str {
    let name = basename(path);
    name.strip_suffix(extname(name)).unwrap_or(name)
}

/// Name of the object a source file holds: `DEPTS.PGM.RPGLE`, `zcl_pay.clas.abap`.
fn object_name(path: &str) -> &str {
    let name = stem(path);
    name.split_once('.').map_or(name, |(object, _)| if object.is_empty() { name } else { object })
}

struct OpenSymbol {
    index: usize,
    level: u8,
}

/// Calls and inclusions of a file as written, before the workspace resolves them.
pub struct Reading {
    /// Called name, line, scope and qualified name of the enclosing symbol.
    calls: Vec<(String, usize, Scope, Option<String>)>,
    /// Included name, line and rule.
    inclusions: Vec<(String, usize, usize)>,
}

fn scan(language: &Language, path: &str, content: &str) -> (Vec<Symbol>, Reading) {
    let rows = rows(language, content);
    let mut symbols: Vec<Symbol> = Vec::new();
    let mut open: Vec<OpenSymbol> = Vec::new();
    let mut calls: Vec<(String, usize, Scope, Option<usize>)> = Vec::new();
    let mut inclusions = Vec::new();
    let last_line = rows.iter().rev().find(|row| !row.raw.trim().is_empty()).map_or(1, |row| row.number);
    let has_region = language.region.as_ref().is_some_and(|(enter, leave)| {
        rows.iter().any(|row| enter.is_match(&row.code) || leave.is_match(&row.code))
    });
    let mut in_region = !has_region;
    let mut last_code = 1;
    let mut pending: Option<(&Definition, usize)> = None;
    if language.file_module == FileModule::Always {
        symbols.push(module(path, last_line));
        open.push(OpenSymbol { index: 0, level: 0 });
    }
    let base = open.len();
    let mut programs = 0;
    for row in rows.iter().filter(|row| !row.code.is_empty()) {
        let code = row.code.as_str();
        if let Some((enter, leave)) = &language.region {
            let enters = enter.is_match(code);
            if enters || leave.is_match(code) {
                in_region = enters;
                close(&mut open, &mut symbols, base, last_code, |symbol, _| symbol.level > 0);
            }
        }
        for end in language.ends.iter().filter(|end| end.before && end.pattern.is_match(code)) {
            close(&mut open, &mut symbols, base, last_code, |symbol, _| symbol.level >= end.level);
        }
        let mut found: Option<(&Definition, String, usize)> = None;
        if let Some((definition, line)) = pending.take() {
            found = definition.next.as_ref()
                .and_then(|next| next.captures(code))
                .and_then(|groups| groups.get(1).map(|name| (definition, collapsed(name.as_str()), line)));
        } else {
            for definition in &language.definitions {
                if definition.in_region && !in_region {
                    continue;
                }
                let Some(groups) = definition.pattern.captures(code) else { continue };
                if definition.next.is_some() {
                    pending = Some((definition, row.number));
                    break;
                }
                let Some(name) = groups.get(1).map(|name| collapsed(name.as_str())) else { continue };
                if name.is_empty() || definition.except.as_ref().is_some_and(|except| except.is_match(&name)) {
                    continue;
                }
                found = Some((definition, name, row.number));
                break;
            }
        }
        let mut defined = None;
        if let Some((definition, name, line)) = found {
            let program = definition.first_is_program && programs == 0;
            let (kind, level) = if program { ("module", 0) } else { (definition.kind, definition.level) };
            // A control section is resumed under the same name: one symbol.
            let resumed = kind == "module"
                && symbols.iter().any(|symbol| symbol.kind == "module" && symbol.name.eq_ignore_ascii_case(&name));
            if resumed {
                close(&mut open, &mut symbols, base, last_code, |symbol, _| symbol.level > 0);
            } else {
                if kind == "module" {
                    programs += 1;
                }
                close(&mut open, &mut symbols, base, last_code, |symbol, _| symbol.level >= level);
                let parent = open.last().map(|parent| symbols[parent.index].qualified());
                let signature = matches!(kind, "function" | "method" | "macro")
                    .then(|| collapsed(code).chars().take(SIGNATURE_LIMIT).collect());
                symbols.push(Symbol {
                    name: name.clone(),
                    kind: kind.into(),
                    range: Range { start: line, end: last_line },
                    parent,
                    signature,
                    span: (0, 0),
                });
                open.push(OpenSymbol { index: symbols.len() - 1, level });
            }
            defined = Some(name);
        }
        // Data does not call: a statement after a declaration belongs to the program around it.
        let from = open.iter().rev().map(|symbol| symbol.index)
            .find(|index| !matches!(symbols[*index].kind.as_str(), "struct" | "enum"));
        for rule in &language.calls {
            for groups in rule.pattern.captures_iter(code) {
                let Some(name) = groups.get(1) else { continue };
                if rule.except.as_ref().is_some_and(|except| except.is_match(name.as_str())) {
                    continue;
                }
                if defined.as_deref().is_none_or(|own| !own.eq_ignore_ascii_case(name.as_str())) {
                    calls.push((name.as_str().to_owned(), row.number, rule.scope, from));
                }
            }
        }
        for (index, rule) in language.inclusions.iter().enumerate() {
            for groups in rule.pattern.captures_iter(code) {
                if let Some(name) = groups.get(1) {
                    inclusions.push((name.as_str().to_owned(), row.number, index));
                }
            }
        }
        for end in language.ends.iter().filter(|end| !end.before) {
            let Some(groups) = end.pattern.captures(code) else { continue };
            match groups.get(1) {
                Some(name) => {
                    let named = open.iter().rposition(|symbol| {
                        symbol.level >= end.level && symbols[symbol.index].name.eq_ignore_ascii_case(name.as_str())
                    });
                    if let Some(position) = named {
                        close(&mut open, &mut symbols, base, row.number, |_, at| at >= position);
                    }
                }
                None => close(&mut open, &mut symbols, base, row.number, |symbol, _| symbol.level >= end.level),
            }
        }
        last_code = row.number;
    }
    if language.file_module == FileModule::WhenNone && programs == 0 && !symbols.is_empty() {
        let name = module(path, last_line);
        for symbol in &mut symbols {
            symbol.parent = Some(match symbol.parent.take() {
                Some(parent) => format!("{}.{parent}", name.name),
                None => name.name.clone(),
            });
        }
        symbols.insert(0, name);
        for call in &mut calls {
            call.3 = Some(call.3.map_or(0, |index| index + 1));
        }
    }
    let calls = calls.into_iter()
        .map(|(name, line, scope, from)| (name, line, scope, from.map(|index| symbols[index].qualified())))
        .collect();
    (symbols, Reading { calls, inclusions })
}

fn module(path: &str, last_line: usize) -> Symbol {
    Symbol {
        name: object_name(path).to_owned(),
        kind: "module".into(),
        range: Range { start: 1, end: last_line },
        parent: None,
        signature: None,
        span: (0, 0),
    }
}

/// Ends the open symbols that `closes` selects, from the innermost; the first `base` ones stay open.
fn close(
    open: &mut Vec<OpenSymbol>,
    symbols: &mut [Symbol],
    base: usize,
    line: usize,
    closes: impl Fn(&OpenSymbol, usize) -> bool,
) {
    while open.len() > base && closes(&open[open.len() - 1], open.len() - 1) {
        let symbol = &mut symbols[open.pop().unwrap().index];
        symbol.range.end = line.max(symbol.range.start);
    }
}

/// Symbols of a file, with its calls and inclusions for `references`; `None` when `grammar` has no line rules.
pub fn read(grammar: &str, path: &str, content: &str) -> Option<(Vec<Symbol>, Reading)> {
    languages::language(grammar).map(|language| scan(language, path, content))
}

/// What the files of a workspace offer to a call or an inclusion written with a bare name.
pub struct Catalogue<'a> {
    /// Upper-case name → path, qualified name, and whether only a program call may reach it.
    callables: HashMap<String, Vec<(&'a str, String, bool)>>,
    /// Upper-case file name without extension → paths.
    files: HashMap<String, Vec<&'a str>>,
    paths: &'a HashSet<String>,
}

impl<'a> Catalogue<'a> {
    pub fn new(paths: &'a HashSet<String>, tables: &'a HashMap<String, Vec<Symbol>>) -> Self {
        let mut callables: HashMap<String, Vec<(&str, String, bool)>> = HashMap::new();
        let mut ordered: Vec<_> = tables.iter().collect();
        ordered.sort_unstable_by_key(|(path, _)| *path);
        for (path, symbols) in ordered {
            let language = super::rules().grammar_for(path).and_then(languages::language)
                .or_else(|| languages::sharing(path));
            for symbol in symbols {
                let procedure = matches!(symbol.kind.as_str(), "function" | "method" | "macro" | "class");
                let only_programs = match language {
                    Some(_) if symbol.kind == "module" => false,
                    Some(language) if procedure && language.exports == Exports::Procedures => false,
                    // A COBOL or JCL call can also reach a C function; a name in an expression cannot.
                    None if symbol.kind == "function" && symbol.parent.is_none() => true,
                    _ => continue,
                };
                callables.entry(symbol.name.to_ascii_uppercase()).or_default()
                    .push((path, symbol.qualified(), only_programs));
            }
        }
        let mut files: HashMap<String, Vec<&str>> = HashMap::new();
        for path in paths {
            files.entry(stem(path).to_ascii_uppercase()).or_default().push(path);
            if object_name(path) != stem(path) {
                files.entry(object_name(path).to_ascii_uppercase()).or_default().push(path);
            }
        }
        for list in files.values_mut() {
            list.sort_unstable();
        }
        Self { callables, files, paths }
    }

    fn call(
        &self,
        path: &str,
        symbols: &[Symbol],
        name: &str,
        line: usize,
        scope: Scope,
    ) -> Option<(String, &'static str)> {
        // A step of the job CBEXPORT that runs PGM=CBEXPORT names the program, not the job around it.
        let local = symbols.iter()
            .filter(|symbol| symbol.name.eq_ignore_ascii_case(name) && match symbol.kind.as_str() {
                "function" | "method" | "macro" | "section" => true,
                "module" => !(symbol.range.start..=symbol.range.end).contains(&line),
                _ => false,
            })
            .min_by_key(|symbol| symbol.kind == "module");
        if let Some(symbol) = local {
            return Some((format!("{path}#{}", symbol.qualified()), "local"));
        }
        if scope == Scope::Local {
            return None;
        }
        let mut known: Vec<_> = self.callables.get(&name.to_ascii_uppercase())?.iter()
            .filter(|(target, _, only_programs)| *target != path && (scope == Scope::Program || !only_programs))
            .collect();
        // A PL/SQL package body stands for its specification; an ABAP class is defined, then implemented.
        let bodies: Vec<_> = known.iter().copied().filter(|(target, _, _)| extname(target) != ".pks").collect();
        known = if bodies.is_empty() { known } else { bodies };
        known.dedup();
        match known.as_slice() {
            [] => None,
            [(target, qualified, _)] => {
                Some((format!("{target}#{qualified}"), if scope == Scope::Program { "import" } else { "name" }))
            }
            [(_, qualified, _), ..] => {
                Some((format!("#{}", qualified.rsplit('.').next().unwrap_or(qualified)), "name"))
            }
        }
    }

    /// File of an inclusion, or the names it would have next to `path` (weak: a system member is not in the project).
    fn inclusion(&self, path: &str, raw: &str, extensions: &[&str]) -> Option<(Vec<String>, bool)> {
        let raw = raw.trim().trim_matches(['\'', '"']).replace('\\', "/").trim_start_matches('/').to_owned();
        let dir = dirname(path);
        if raw.contains('/') || extname(&raw).len() > 1 {
            let candidates: Vec<String> = [join(&[dir.as_str(), &raw]), raw.clone()]
                .iter().filter_map(|target| in_repo(target)).collect();
            if let Some(found) = candidates.iter().find(|target| self.paths.contains(*target)) {
                return Some((vec![found.clone()], false));
            }
        }
        // `LIB/QCPYSRC,MEMBER`, `LIBRARY(MEMBER)`, `dir/member.ext`: the member names the file.
        let member = raw.rsplit(['/', ',', '(']).next().unwrap_or(&raw).trim_end_matches(')');
        let name = if extname(member).len() > 1 { stem(member) } else { member };
        if name.is_empty() {
            return None;
        }
        let found = self.files.get(&name.to_ascii_uppercase()).and_then(|paths| {
            paths.iter()
                .filter(|target| !target.contains('#'))
                .filter_map(|target| {
                    let extension = extname(target).trim_start_matches('.').to_ascii_lowercase();
                    let rank = extensions.iter().position(|known| *known == extension)?;
                    Some((dirname(target) != dir, rank, *target))
                })
                .min()
        });
        if let Some((_, _, target)) = found {
            // An IMS database names itself.
            return (target != path).then(|| (vec![target.to_owned()], false));
        }
        let candidates: Vec<String> = extensions.iter()
            .filter_map(|extension| in_repo(&join(&[dir.as_str(), &format!("{name}.{extension}")])))
            .filter(|target| !target.contains('#'))
            .collect();
        (!candidates.is_empty()).then_some((candidates, true))
    }
}

/// Calls and inclusions of a file, resolved in the workspace.
pub fn references(
    catalogue: &Catalogue,
    grammar: &str,
    path: &str,
    symbols: &[Symbol],
    reading: &Reading,
    limit: usize,
) -> Vec<Reference> {
    let Some(language) = languages::language(grammar) else { return Vec::new() };
    let mut included: BTreeMap<(Vec<String>, &str), (usize, bool)> = BTreeMap::new();
    for (name, line, rule) in &reading.inclusions {
        let rule = &language.inclusions[*rule];
        if let Some((to, weak)) = catalogue.inclusion(path, name, rule.extensions) {
            included.entry((to, rule.kind)).or_insert((*line, weak));
        }
    }
    let mut calls: BTreeMap<(String, Option<String>), (usize, &'static str)> = BTreeMap::new();
    for (name, line, scope, from) in &reading.calls {
        if let Some((to, confidence)) = catalogue.call(path, symbols, name, *line, *scope) {
            calls.entry((to, from.clone())).or_insert((*line, confidence));
        }
    }
    let mut references: Vec<Reference> = included.into_iter()
        .map(|((to, kind), (line, weak))| Reference {
            to,
            kind: kind.into(),
            weak,
            confidence: if weak { "name" } else { "explicit" }.into(),
            line,
            from: None,
        })
        .chain(calls.into_iter().map(|((to, from), (line, confidence))| Reference {
            to: vec![to],
            kind: "call".into(),
            weak: false,
            confidence: confidence.into(),
            line,
            from,
        }))
        .collect();
    super::sort_references(&mut references);
    references.truncate(limit);
    references
}

#[cfg(test)]
mod tests;
