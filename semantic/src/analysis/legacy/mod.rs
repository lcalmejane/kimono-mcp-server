//! Languages read line by line instead of through a tree-sitter grammar: COBOL, RPG, PL/I, Natural, JCL…
//!
//! Fixed columns, embedded SQL or CICS and vendor dialects break a grammar at the first error, and most of these
//! languages have none. A line rule keeps working around what it does not know. `languages.rs` holds the rules; this
//! file applies them: layout and comments, definitions with their ranges, calls, included files; `resolve.rs` finds
//! what the calls and the included files name.

mod languages;
mod resolve;

use super::text::{basename, extname};
use super::{Range, Symbol};
use regex::{Captures, Match, Regex};
use std::borrow::Cow;
use std::collections::HashMap;

pub use resolve::{references, Catalogue};

const SIGNATURE_LIMIT: usize = 200;

#[derive(Clone, Copy, PartialEq)]
pub enum Layout {
    Free,
    /// 80-column cards: a sequence number in columns 73-80 is dropped.
    Card,
    /// Cards whose in-stream data can hold other jobs.
    Jcl,
    /// Sequence area, indicator in column 7, code in 8-72; or free format.
    Cobol,
    /// Comment mark in column 7.
    Dds,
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
    /// Can hold other procedures: it ends with its own `END` (`Language.blocks`).
    pub block: bool,
    /// The symbol keeps its line as signature, whatever its kind.
    pub signed: bool,
}

/// End of the open definitions of `level` and deeper; group 1, when present, names the one that ends.
pub struct End {
    pub pattern: Regex,
    pub level: u8,
    /// The line is already outside the definition (RPG data structure before its first calculation).
    pub before: bool,
}

/// Statements that open and close a block, to find the end of the procedures that hold others.
pub struct Blocks {
    /// `END` words close, group 1 names the procedure they end; the other words open.
    pub words: Regex,
    /// The first match after the header tells a declaration (group 1) from a body (PL/SQL). Without it, the header opens the block.
    pub header: Option<Regex>,
}

/// A statement that goes on with the next lines, up to the first one that `start` does not match.
pub struct Continuation {
    pub start: Regex,
    /// What the next line must be.
    pub next: Option<Regex>,
    /// Last line of the statement, instead.
    pub until: Option<Regex>,
    /// Each line but the last ends with `+` or `-`.
    pub marked: bool,
}

/// `INCLUDE: a, b.`: group 1 is the statement, group 2 its list.
pub struct Chain {
    pub pattern: Regex,
    pub separator: char,
}

/// What may answer a call.
pub mod reach {
    /// A procedure of the program around the call, then of the files it includes.
    pub const OWN: u8 = 1;
    /// A program, by its name.
    pub const PROGRAMS: u8 = 2;
    /// A C or assembler function, by its linkage name.
    pub const LINKED: u8 = 4;
    /// A JCL procedure, in the job or cataloged.
    pub const CATALOGED: u8 = 8;
    /// An ABAP function module.
    pub const FUNCTIONS: u8 = 16;
    /// A procedure of another file of the language: only its name is known.
    pub const OTHERS: u8 = 32;
    /// A program of the language called like a function: only its name is known.
    pub const AS_FUNCTION: u8 = 64;
}

/// Groups of the pattern: `name` (or 1), `q` the package, class or object before it, `lib` its library, `dir` and
/// `ext` the written path.
pub struct Call {
    pub pattern: Regex,
    pub reach: u8,
    /// Names of the language: only a procedure of the program redefines them.
    pub except: Option<Regex>,
    /// Kind of the procedures it reaches, all when `None`.
    pub kind: Option<&'static str>,
    /// `q` is an object: when its class is not known, any method of this name may answer.
    pub object: bool,
    /// Extensions of the programs it reaches, all when empty.
    pub extensions: &'static [&'static str],
    /// Also read inside the strings (REXX passes commands as text).
    pub in_text: bool,
}

/// Groups of the pattern: 1 the member, `lib` its library.
pub struct Inclusion {
    pub pattern: Regex,
    pub kind: &'static str,
    /// Kinds of member from the likeliest, each with its extensions.
    pub extensions: &'static [&'static [&'static str]],
    /// Whether the member can hold a program.
    pub programs: bool,
    /// The name is a type: `lib.Base` is `lib/Base`.
    pub dotted: bool,
}

pub struct Language {
    pub layout: Layout,
    pub comments: Comments,
    pub file_module: FileModule,
    pub exports: Exports,
    /// Extensions whose module is no program (copybooks, data areas); `None` when no module is one.
    pub no_program: Option<&'static [&'static str]>,
    /// Its programs only answer the calls of the language.
    pub own_programs: bool,
    /// Lines that open and close the region of `in_region` definitions; a file with neither is all region.
    pub region: Option<(Regex, Regex)>,
    pub blocks: Option<Blocks>,
    pub continuations: Vec<Continuation>,
    pub chain: Option<Chain>,
    /// Group 1 an object, group 2 its class.
    pub objects: Vec<Regex>,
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

fn untabbed(line: &str) -> Cow<'_, str> {
    if !line.contains('\t') {
        return Cow::Borrowed(line);
    }
    let mut out = String::new();
    let mut column = 0;
    for next in line.chars() {
        let width = if next == '\t' { 8 - column % 8 } else { 1 };
        out.extend(std::iter::repeat_n(if next == '\t' { ' ' } else { next }, width));
        column += width;
    }
    Cow::Owned(out)
}

fn spaces(line: &str) -> usize {
    line.bytes().take_while(|byte| *byte == b' ').count()
}

/// Margin of free-format COBOL, `None` when the source keeps the sequence area: read from its first recognizable words.
fn cobol_margin(content: &str) -> Option<usize> {
    for line in content.lines().take(400).map(untabbed) {
        let upper = line.to_ascii_uppercase();
        if languages::free_format().is_match(&upper) {
            return Some(0);
        }
        let indicator = line.chars().nth(6);
        let sequence = line.chars().take(6).all(|c| c == ' ' || c.is_ascii_digit());
        if sequence && line.chars().count() > 6 && matches!(indicator, Some('*' | '/')) {
            return None;
        }
        if let Some(found) = languages::cobol_landmark().find(&upper) {
            let margin = spaces(&upper);
            return (upper[..found.start()].chars().count() < 7).then_some(margin);
        }
    }
    let first = content.lines().find(|line| !line.trim().is_empty())?;
    (!untabbed(first).starts_with("       ")).then_some(0)
}

/// Code of each line without its margins; a comment line gives an empty text.
fn rows<'t>(language: &Language, content: &'t str) -> Vec<Row<'t>> {
    let first = content.lines().find(|line| !line.trim().is_empty()).unwrap_or("");
    let margin = if language.layout == Layout::Cobol { cobol_margin(content) } else { None };
    let fixed = match language.layout {
        Layout::Cobol => margin.is_none(),
        Layout::Rpg => !first.trim_start().to_ascii_uppercase().starts_with("**FREE"),
        Layout::Natural => languages::numbered().is_match(first),
        Layout::Card | Layout::Jcl | Layout::Dds => true,
        Layout::Free => false,
    };
    let mut open: Option<&'static str> = None;
    let mut data: Option<String> = None;
    let mut rows = Vec::new();
    for (index, raw) in content.lines().enumerate() {
        let code = match (language.layout, fixed) {
            (Layout::Cobol, true) => {
                let line = untabbed(raw);
                match line.chars().nth(6) {
                    Some('*' | '/' | '$') | None => String::new(),
                    Some(_) => columns(&line, 7, 72),
                }
            }
            (Layout::Cobol, false) => {
                let line = untabbed(raw);
                line[spaces(&line).min(margin.unwrap_or(0))..].to_owned()
            }
            (Layout::Rpg, true) => rpg_code(raw),
            (Layout::Natural, true) => columns(raw, 5, usize::MAX),
            (Layout::Dds, _) if raw.chars().nth(6) == Some('*') => String::new(),
            (Layout::Jcl, _) if data.is_some() || languages::instream().is_match(raw) => {
                let end = data.as_ref().is_some_and(|mark| raw.starts_with(mark));
                let inside = data.is_some() && !end;
                data = match data {
                    Some(_) if end => None,
                    Some(mark) => Some(mark),
                    None => Some(languages::instream().captures(raw).and_then(|groups| groups.get(1).or(groups.get(2)))
                        .map_or("/*", |mark| mark.as_str()).to_owned()),
                };
                // The jobs of in-stream data are not the job around them.
                if inside && raw.starts_with("//") { String::new() } else { raw.to_owned() }
            }
            (Layout::Card | Layout::Jcl, _) if raw.chars().count() == 80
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

/// One statement: its text, the same without what its strings hold, and where each of its lines starts.
struct Statement {
    code: String,
    /// `None` when the text has no string.
    masked: Option<String>,
    lines: Vec<(usize, usize)>,
}

const IN_STRING: u8 = 1;

/// Text with each character of its strings replaced; a quote left open runs to the end, except on a card (`L'FIELD`).
fn masked(code: &str, card: bool) -> Option<String> {
    let mut bytes = code.as_bytes().to_vec();
    let mut at = bytes.iter().position(|byte| matches!(byte, b'\'' | b'"'))?;
    loop {
        let quote = bytes[at];
        let end = bytes[at + 1..].iter().position(|byte| *byte == quote).map(|end| at + 1 + end);
        if end.is_none() && card {
            break;
        }
        let end = end.unwrap_or(bytes.len());
        bytes[at + 1..end].fill(IN_STRING);
        match bytes.iter().skip(end + 1).position(|byte| matches!(byte, b'\'' | b'"')) {
            Some(next) => at = end + 1 + next,
            None => break,
        }
    }
    String::from_utf8(bytes).ok()
}

fn name_of<'t>(groups: &Captures<'t>) -> Option<Match<'t>> {
    groups.name("name").or_else(|| groups.get(1))
}

impl Statement {
    fn new(language: &Language, code: String, lines: Vec<(usize, usize)>) -> Self {
        let masked = masked(&code, matches!(language.layout, Layout::Card | Layout::Jcl));
        Self { code, masked, lines }
    }

    /// The statement that starts at `rows[*position]`, which moves after it.
    fn read(language: &Language, rows: &[&Row], position: &mut usize) -> Self {
        let first = rows[*position];
        *position += 1;
        let mut code = first.code.clone();
        let mut lines = vec![(0, first.number)];
        let rule = language.continuations.iter().find(|rule| {
            rule.start.is_match(&first.code) && rule.next.as_ref().is_none_or(|next| {
                rows.get(*position).is_some_and(|row| next.is_match(&row.code))
            })
        });
        while let (Some(rule), Some(row)) = (rule, rows.get(*position)) {
            *position += 1;
            if rule.marked {
                code.truncate(code.trim_end().len() - 1);
            }
            code.push(' ');
            lines.push((code.len(), row.number));
            let text = row.code.trim();
            code.push_str(text);
            let last = match &rule.until {
                Some(until) => until.is_match(text),
                None if rule.marked => !text.ends_with(['+', '-']),
                None => !rule.start.is_match(text),
            };
            if last {
                break;
            }
        }
        Self::new(language, code, lines)
    }

    fn bare(&self) -> &str {
        self.masked.as_deref().unwrap_or(&self.code)
    }

    fn line(&self, at: usize) -> usize {
        self.lines.iter().rev().find(|(start, _)| *start <= at).map_or(self.lines[0].1, |(_, number)| *number)
    }

    fn last_line(&self) -> usize {
        self.lines[self.lines.len() - 1].1
    }

    /// Matches of a rule outside the strings, with their line: only a rule that writes a quote reads a string, as its operand.
    fn matches(&self, pattern: &Regex, in_text: bool) -> Vec<(usize, Captures<'_>)> {
        let quoted = in_text || pattern.as_str().contains(['\'', '"']);
        let text = if quoted { self.code.as_str() } else { self.bare() };
        let mut found = Vec::new();
        let mut at = 0;
        while let Some(groups) = pattern.captures_at(text, at) {
            let Some(name) = name_of(&groups) else { break };
            if name.end() <= at {
                break;
            }
            at = name.end();
            let start = groups.get(0).map_or(0, |all| all.start());
            let word = text[start..].find(|c: char| c.is_alphanumeric()).map_or(start, |offset| start + offset);
            if in_text || self.bare().as_bytes().get(word) != Some(&IN_STRING) {
                found.push((self.line(word), groups));
            }
        }
        found
    }

    /// The statements a chained one stands for.
    fn parts(self, language: &Language) -> Vec<Self> {
        let Some(chain) = &language.chain else { return vec![self] };
        let parts: Vec<Self> = match chain.pattern.captures(&self.code) {
            Some(groups) => {
                let list = &groups[2];
                let start = groups.get(2).map_or(0, |list| list.start());
                list.split(chain.separator)
                    .filter(|part| !part.trim().is_empty())
                    .map(|part| {
                        let at = start + (part.as_ptr() as usize - list.as_ptr() as usize) + part.len() - part.trim_start().len();
                        Self::new(language, format!("{} {}", &groups[1], part.trim()), vec![(0, self.line(at))])
                    })
                    .collect()
            }
            None => Vec::new(),
        };
        if parts.is_empty() { vec![self] } else { parts }
    }
}

struct OpenSymbol {
    index: usize,
    level: u8,
    block: Option<Block>,
}

/// Progress of a procedure that can hold others.
#[derive(Clone, Copy)]
struct Block {
    /// Blocks open in its body, its own included.
    depth: usize,
    begun: bool,
    /// Its header is not read to the end.
    header: bool,
    /// Declared here, written elsewhere.
    declared: bool,
}

/// Call as written, before the workspace resolves it.
struct Site {
    rule: usize,
    name: String,
    line: usize,
    /// Qualified name of the enclosing symbol.
    from: Option<String>,
    qualifier: Option<String>,
    library: Option<String>,
    directory: Option<String>,
    extension: Option<String>,
}

/// Calls and inclusions of a file, before the workspace resolves them.
pub struct Reading {
    calls: Vec<Site>,
    /// Included name, its library, line and rule.
    inclusions: Vec<(String, Option<String>, usize, usize)>,
    /// Object → its class; `None` when the file gives it several. Lower case.
    objects: HashMap<String, Option<String>>,
}

fn scan(language: &Language, path: &str, content: &str) -> (Vec<Symbol>, Reading) {
    let rows = rows(language, content);
    let mut symbols: Vec<Symbol> = Vec::new();
    let mut open: Vec<OpenSymbol> = Vec::new();
    let mut calls: Vec<(Site, Option<usize>)> = Vec::new();
    let mut inclusions = Vec::new();
    let mut objects: HashMap<String, Option<String>> = HashMap::new();
    let last_line = rows.iter().rev().find(|row| !row.raw.trim().is_empty()).map_or(1, |row| row.number);
    let has_region = language.region.as_ref().is_some_and(|(enter, leave)| {
        rows.iter().any(|row| enter.is_match(&row.code) || leave.is_match(&row.code))
    });
    let mut in_region = !has_region;
    let mut last_code = 1;
    let mut pending: Option<(&Definition, usize)> = None;
    if language.file_module == FileModule::Always {
        symbols.push(module(path, last_line));
        open.push(OpenSymbol { index: 0, level: 0, block: None });
    }
    let base = open.len();
    let mut programs = 0;
    let rows: Vec<&Row> = rows.iter().filter(|row| !row.code.is_empty()).collect();
    let mut position = 0;
    while position < rows.len() {
        let statement = Statement::read(language, &rows, &mut position);
        let bare = statement.bare();
        if let Some((enter, leave)) = &language.region {
            let enters = enter.is_match(bare);
            if enters || leave.is_match(bare) {
                in_region = enters;
                close(&mut open, &mut symbols, base, last_code, |symbol, _| symbol.level > 0);
            }
        }
        for end in language.ends.iter().filter(|end| end.before && end.pattern.is_match(bare)) {
            close(&mut open, &mut symbols, base, last_code, |symbol, _| symbol.level >= end.level);
        }
        let mut found: Option<(&Definition, String, usize, usize)> = None;
        if let Some((definition, line)) = pending.take() {
            found = definition.next.as_ref()
                .and_then(|next| next.captures(bare))
                .and_then(|groups| groups.get(1).map(|name| (definition, collapsed(name.as_str()), line, name.end())));
        } else {
            for definition in &language.definitions {
                if definition.in_region && !in_region {
                    continue;
                }
                if definition.next.is_some() {
                    if definition.pattern.is_match(bare) {
                        pending = Some((definition, statement.lines[0].1));
                        break;
                    }
                    continue;
                }
                let matches = statement.matches(&definition.pattern, false);
                let Some(name) = matches.first().and_then(|(_, groups)| name_of(groups)) else { continue };
                let (at, name) = (name.end(), collapsed(name.as_str()));
                if name.is_empty() || definition.except.as_ref().is_some_and(|except| except.is_match(&name)) {
                    continue;
                }
                found = Some((definition, name, statement.lines[0].1, at));
                break;
            }
        }
        let mut defined = None;
        if let Some((definition, name, line, at)) = found {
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
                let holds = |symbol: &OpenSymbol| {
                    level > 0 && symbol.block.is_some_and(|block| {
                        !block.declared && (!block.begun || language.blocks.as_ref().is_some_and(|blocks| blocks.header.is_none()))
                    })
                };
                close(&mut open, &mut symbols, base, last_code, |symbol, _| symbol.level >= level && !holds(symbol));
                let parent = open.last().map(|parent| symbols[parent.index].qualified());
                let signature = (definition.signed || matches!(kind, "function" | "method" | "macro"))
                    .then(|| collapsed(&statement.code).chars().take(SIGNATURE_LIMIT).collect());
                symbols.push(Symbol {
                    name: name.clone(),
                    kind: kind.into(),
                    range: Range { start: line, end: last_line },
                    parent,
                    signature,
                    span: (0, 0),
                });
                let block = language.blocks.as_ref().filter(|_| definition.block).map(|blocks| {
                    let header = blocks.header.is_some();
                    Block { depth: usize::from(!header), begun: !header, header, declared: false }
                });
                open.push(OpenSymbol { index: symbols.len() - 1, level, block });
            }
            defined = Some((name, at));
        }
        // Data does not call: a statement after a declaration belongs to the program around it.
        let from = open.iter().rev().map(|symbol| symbol.index)
            .find(|index| !matches!(symbols[*index].kind.as_str(), "struct" | "enum"));
        for pattern in &language.objects {
            for groups in pattern.captures_iter(bare) {
                let (Some(object), Some(class)) = (groups.get(1), groups.get(2)) else { continue };
                let class = Some(class.as_str().to_lowercase());
                objects.entry(object.as_str().to_lowercase())
                    .and_modify(|known| if *known != class { *known = None })
                    .or_insert(class);
            }
        }
        let after_name = defined.as_ref().map_or(0, |(_, at)| *at);
        end_blocks(language, &mut open, &mut symbols, base, &statement, after_name);
        for end in language.ends.iter().filter(|end| !end.before) {
            let Some(groups) = end.pattern.captures(bare) else { continue };
            let line = statement.last_line();
            match groups.get(1) {
                Some(name) => {
                    let named = open.iter().rposition(|symbol| {
                        symbol.level >= end.level && symbols[symbol.index].name.eq_ignore_ascii_case(name.as_str())
                    });
                    if let Some(position) = named {
                        close(&mut open, &mut symbols, base, line, |_, at| at >= position);
                    }
                }
                None => close(&mut open, &mut symbols, base, line, |symbol, _| symbol.level >= end.level),
            }
        }
        last_code = statement.last_line();
        for statement in statement.parts(language) {
            for (index, rule) in language.calls.iter().enumerate() {
                for (line, groups) in statement.matches(&rule.pattern, rule.in_text) {
                    let Some(name) = name_of(&groups) else { continue };
                    let group = |key: &str| groups.name(key).map(|group| group.as_str().trim().to_owned()).filter(|text| !text.is_empty());
                    let qualifier = group("q");
                    // The header of a procedure is written like a call to it.
                    let header = rule.reach & reach::OWN != 0 && qualifier.is_none()
                        && defined.as_ref().is_some_and(|(own, _)| own.eq_ignore_ascii_case(name.as_str()));
                    if !header {
                        calls.push((Site {
                            rule: index,
                            name: name.as_str().to_owned(),
                            line,
                            from: None,
                            qualifier,
                            library: group("lib"),
                            directory: group("dir"),
                            extension: group("ext"),
                        }, from));
                    }
                }
            }
            for (index, rule) in language.inclusions.iter().enumerate() {
                for (line, groups) in statement.matches(&rule.pattern, false) {
                    if let Some(name) = name_of(&groups) {
                        let library = groups.name("lib").map(|library| library.as_str().to_owned());
                        inclusions.push((name.as_str().to_owned(), library, line, index));
                    }
                }
            }
        }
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
        for (_, from) in &mut calls {
            *from = Some(from.map_or(0, |index| index + 1));
        }
    }
    let calls = calls.into_iter()
        .map(|(site, from)| Site { from: from.map(|index| symbols[index].qualified()), ..site })
        .collect();
    (symbols, Reading { calls, inclusions, objects })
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

/// Follows the blocks of a statement, read from `at`, and ends the procedures they close.
fn end_blocks(
    language: &Language,
    open: &mut Vec<OpenSymbol>,
    symbols: &mut [Symbol],
    base: usize,
    statement: &Statement,
    at: usize,
) {
    let Some(blocks) = &language.blocks else { return };
    let (text, line) = (statement.bare(), statement.last_line());
    let innermost = |open: &[OpenSymbol]| open.iter().rposition(|symbol| symbol.block.is_some());
    if let (Some(header), Some(position)) = (&blocks.header, innermost(open)) {
        let block = open[position].block.as_mut().unwrap();
        if let Some(groups) = block.header.then(|| header.captures_at(text, at)).flatten() {
            block.header = false;
            block.declared = groups.get(1).is_some();
        }
    }
    for groups in blocks.words.captures_iter(text) {
        if groups[0].len() < 3 || !groups[0][..3].eq_ignore_ascii_case("END") {
            let Some(block) = innermost(open).and_then(|position| open[position].block.as_mut()) else { continue };
            if block.begun || groups[0].eq_ignore_ascii_case("BEGIN") {
                (block.begun, block.header, block.depth) = (true, false, block.depth + 1);
            }
            continue;
        }
        let name = groups.get(1).map_or("", |name| name.as_str());
        // `END BEFORE STATEMENT` ends a section of a compound trigger.
        if ["BEFORE", "AFTER", "INSTEAD"].iter().any(|word| word.eq_ignore_ascii_case(name)) {
            continue;
        }
        let named = open.iter().rposition(|symbol| symbols[symbol.index].name.eq_ignore_ascii_case(name));
        let ended = named.or_else(|| {
            let position = innermost(open)?;
            let block = open[position].block.as_mut().unwrap();
            block.depth = block.depth.saturating_sub(1);
            (block.begun && block.depth == 0).then_some(position)
        });
        if let Some(position) = ended {
            close(open, symbols, base, line, |_, at| at >= position);
        }
    }
}

/// Symbols of a file, with its calls and inclusions for `references`; `None` when `grammar` has no line rules.
pub fn read(grammar: &str, path: &str, content: &str) -> Option<(Vec<Symbol>, Reading)> {
    languages::language(grammar).map(|language| scan(language, path, content))
}

#[cfg(test)]
mod tests;
