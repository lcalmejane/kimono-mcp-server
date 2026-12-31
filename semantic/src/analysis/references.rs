//! Raw file references (non-call), a port of tatami-views `src/core/links.ts` (`Collector`) and of
//! the kind/line annotation of its parity harness (`tests/parity/analysis.ts`), driven by
//! `rules/links.json`.
//!
//! Two records are kept per occurrence, exactly as in tatami-views:
//! - the `LinkRef` (`to` candidates, `weak`), merged by identical `to` list;
//! - the occurrence `(kind, line)` keyed by its first target, the smallest line winning
//!   (same line: include < import < link < call < mention).

use super::rules::{rules, Rules};
use super::text::*;
use super::tree::Parents;
use super::{language_for_grammar, Reference};
use std::collections::HashMap;
use tree_sitter::{Node, Parser, Tree};

struct LinkRef {
    to: Vec<String>,
    weak: bool,
    line: usize,
}

#[derive(Clone, Copy)]
struct Occurrence {
    kind: &'static str,
    line: usize,
}

fn priority(kind: &str) -> u8 {
    match kind {
        "include" => 0,
        "import" => 1,
        "link" => 2,
        "call" => 3,
        _ => 4,
    }
}

struct Nested {
    grammar: &'static str,
    text: String,
    offset: usize,
}

pub struct Collector<'a> {
    path: &'a str,
    dir: String,
    rules: &'static Rules,
    refs: Vec<LinkRef>,
    index: HashMap<String, usize>,
    found: HashMap<String, Occurrence>,
}

impl<'a> Collector<'a> {
    pub fn new(path: &'a str) -> Self {
        Self {
            path,
            dir: dirname(path),
            rules: rules(),
            refs: Vec::new(),
            index: HashMap::new(),
            found: HashMap::new(),
        }
    }

    /// `extractLinks` then `analysisOf`: references sorted by line, first target, kind.
    pub fn extract(mut self, grammar: &str, content: &str, tree: Option<&Tree>) -> Vec<Reference> {
        let parsed = match tree {
            Some(tree) => {
                self.process(grammar, tree, content, 0, 0);
                true
            }
            None => {
                js_len(content) <= self.rules.limits.max_syntax_bytes
                    && self.parse(grammar, content, 0, 0)
            }
        };
        if !parsed {
            self.fallback(content);
        }
        let mut references: Vec<Reference> = self
            .refs
            .into_iter()
            .map(|reference| {
                let occurrence = self.found.get(&reference.to[0]).copied();
                Reference {
                    kind: occurrence.map_or("link", |value| value.kind).into(),
                    confidence: if reference.weak { "name" } else { "explicit" }.into(),
                    line: occurrence.map_or(reference.line, |value| value.line),
                    weak: reference.weak,
                    from: None,
                    to: reference.to,
                }
            })
            .collect();
        super::sort_references(&mut references);
        references
    }

    /// Patterns used when no syntax tree is available (Markdown and HTML links).
    fn fallback(&mut self, content: &str) {
        let lines = Lines::new(content);
        for (index, raw) in markdown_links(content) {
            self.explicit(&raw, None, "link", lines.at(index) + 1);
        }
        for (index, raw) in href_attributes(content) {
            self.explicit(&raw, None, "link", lines.at(index) + 1);
        }
    }

    fn parse(&mut self, grammar: &str, text: &str, offset: usize, depth: usize) -> bool {
        let Some(language) = language_for_grammar(grammar) else {
            return false;
        };
        let mut parser = Parser::new();
        if parser.set_language(&language).is_err() {
            return false;
        }
        let Some(tree) = parser.parse(text, None) else {
            return false;
        };
        self.process(grammar, &tree, text, offset, depth);
        true
    }

    fn process(&mut self, grammar: &str, tree: &Tree, text: &str, offset: usize, depth: usize) {
        let mut nested = Vec::new();
        self.walk(grammar, tree.root_node(), text, offset, &mut nested);
        if matches!(grammar, "css" | "scss" | "less") {
            let lines = Lines::new(text);
            for (index, raw) in css_urls(text) {
                self.explicit(&raw, None, "link", offset + lines.at(index) + 1);
            }
        }
        if depth < self.rules.limits.max_injection_depth {
            for inner in nested {
                self.parse(inner.grammar, &inner.text, inner.offset, depth + 1);
            }
        }
    }

    fn walk(
        &mut self,
        grammar: &str,
        root: Node,
        text: &str,
        offset: usize,
        nested: &mut Vec<Nested>,
    ) {
        let parents = Parents::new(root);
        let mut cursor = root.walk();
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            if self.refs.len() >= self.rules.limits.max_references {
                break;
            }
            if let Some(inner) = injection(grammar, node, &parents) {
                nested.push(Nested {
                    grammar: inner,
                    text: node_text(node, text).into(),
                    offset: offset + node.start_position().row,
                });
                if inner != "html" {
                    continue;
                }
            }
            if self.visit(grammar, node, &parents, text, offset + node.start_position().row + 1) {
                continue;
            }
            let first = stack.len();
            stack.extend(node.named_children(&mut cursor));
            stack[first..].reverse();
        }
    }

    /// One node; true when its children have nothing more to give.
    fn visit(&mut self, grammar: &str, node: Node, parents: &Parents, text: &str, line: usize) -> bool {
        let kind = node.kind();
        if kind == "link_destination" {
            self.explicit(&unwrap_angle(node_text(node, text)), None, "link", line);
            return true;
        }
        if kind == "code_span" {
            self.mentions(node_text(node, text), line);
            return true;
        }
        if kind == "attribute" {
            self.attribute(node, text, line);
            return true;
        }
        if kind == "call_expression"
            && grammar == "css"
            && node
                .named_child(0)
                .is_some_and(|callee| node_text(callee, text) == "url")
        {
            if let Some(argument) = node.named_child(1) {
                let inner = node_text(argument, text);
                let inner = inner.strip_prefix('(').unwrap_or(inner);
                let inner = inner.strip_suffix(')').unwrap_or(inner);
                self.explicit(&unquote(inner), None, "link", line);
            }
            return true;
        }
        if kind == "mod_item" && grammar == "rust" && node.child_by_field_name("body").is_none() {
            if let Some(name) = node.child_by_field_name("name") {
                self.rust_module(node_text(name, text), line);
            }
            return true;
        }
        if grammar == "python" && (kind == "import_statement" || kind == "import_from_statement") {
            self.python_import(node, text);
            self.python_annotation(node, text, line);
            return true;
        }
        if kind == "comment" || kind.ends_with("_comment") {
            self.mentions(node_text(node, text), line);
            return true;
        }
        if self.rules.is_string_node(kind) {
            let Some(value) = self.string_value(node, text) else {
                return false;
            };
            let string_kind = self.string_kind(node, parents, text);
            if string_kind == "mention" {
                self.weak(&value, "mention", line);
            } else {
                self.explicit(&value, Some(grammar), string_kind, line);
            }
            return true;
        }
        false
    }

    fn string_value(&self, node: Node, text: &str) -> Option<String> {
        let mut cursor = node.walk();
        if node.named_children(&mut cursor).any(|child| {
            child.kind().contains("substitution") || child.kind().contains("interpolation")
        }) {
            return None;
        }
        let value = unquote(node_text(node, text));
        (!value.is_empty()
            && js_len(&value) <= self.rules.limits.max_string_length
            && !value.contains(['\n', '\r']))
        .then_some(value)
    }

    /// Nearest explicit-context ancestor, else loader call, else a plain string (`mention`).
    fn string_kind(&self, node: Node, parents: &Parents, text: &str) -> &'static str {
        let mut current = parents.of(node);
        for _ in 0..self.rules.limits.explicit_context_levels {
            let Some(ancestor) = current else { break };
            current = parents.of(ancestor);
            // The root (`module` in Python, `source_file` in Go and Rust) says nothing of a string: a constant is no import.
            if current.is_none() {
                break;
            }
            if let Some(token) = self.rules.explicit_token(ancestor.kind()) {
                return self.rules.token_kind(token);
            }
        }
        let mut current = parents.of(node);
        for _ in 0..self.rules.limits.loader_call_levels {
            let Some(ancestor) = current else { break };
            current = parents.of(ancestor);
            if !self.rules.call_types.contains(ancestor.kind()) {
                continue;
            }
            let callee = ancestor
                .child_by_field_name("function")
                .or_else(|| ancestor.child_by_field_name("name"))
                .or_else(|| ancestor.child_by_field_name("macro"))
                .or_else(|| ancestor.named_child(0));
            let Some(callee) = callee.filter(|callee| callee.id() != node.id()) else {
                break;
            };
            let callee = node_text(callee, text);
            if !self.rules.is_loader(callee) {
                break;
            }
            let include = ["include", "include_once"].iter().any(|name| {
                callee.strip_suffix(name).is_some_and(|before| {
                    before.is_empty() || before.ends_with('.') || before.ends_with(':')
                })
            });
            return if include { "include" } else { "import" };
        }
        "mention"
    }

    fn attribute(&mut self, node: Node, text: &str, line: usize) {
        let mut cursor = node.walk();
        let children: Vec<Node> = node.named_children(&mut cursor).collect();
        let name = children
            .iter()
            .find(|child| child.kind().ends_with("attribute_name"))
            .map(|child| node_text(*child, text).to_lowercase());
        let value = children.iter().find(|child| {
            child.kind().contains("attribute_value") || child.kind().contains("string")
        });
        let (Some(name), Some(value)) = (name, value) else {
            return;
        };
        let value = unquote(node_text(*value, text));
        if name.ends_with("srcset") {
            for part in value.split(',') {
                let first = js_trim(part).split(is_js_space).next().unwrap_or("");
                self.explicit(first, None, "link", line);
            }
            return;
        }
        if name == "content" {
            if let Some(target) = refresh_url(&value) {
                self.explicit(&target, None, "link", line);
            }
            return;
        }
        if name == "style" {
            for (_, raw) in style_urls(&value) {
                self.explicit(&raw, None, "link", line);
            }
            return;
        }
        if self.rules.link_attributes.contains(&name) || name.ends_with(":href") {
            self.explicit(&value, None, "link", line);
        } else {
            self.weak(&value, "mention", line);
        }
    }

    fn note(&mut self, key: Option<String>, kind: &'static str, line: usize) {
        let Some(key) = key else { return };
        let replace = match self.found.get(&key) {
            None => true,
            Some(previous) => {
                line < previous.line
                    || (line == previous.line && priority(kind) < priority(previous.kind))
            }
        };
        if replace {
            self.found.insert(key, Occurrence { kind, line });
        }
    }

    /// Explicit reference: broken when no target exists. Module specifiers completed by grammar.
    fn explicit(&mut self, raw: &str, grammar: Option<&str>, kind: &'static str, line: usize) {
        self.note(resolve_target(self.path, raw), kind, line);
        if let Some(to) = explicit_candidates(self.path, raw, grammar) {
            self.add(to.0, to.1, line);
        }
    }

    /// Ordinary string: a reference only when it looks like a path and a target exists.
    fn weak(&mut self, raw: &str, kind: &'static str, line: usize) {
        self.note(resolve_target(self.path, raw), kind, line);
        if !looks_like_path(raw, self.rules.limits.max_path_length) {
            return;
        }
        let Some(target) = resolve_target(self.path, raw) else {
            return;
        };
        let mut to = vec![target];
        to.extend(root_variants(raw, None));
        self.add(to, true, line);
    }

    /// Paths quoted in free text (comment, code span).
    fn mentions(&mut self, text: &str, line: usize) {
        let lines = Lines::new(text);
        for (index, raw) in mention_matches(text) {
            self.weak(&raw, "mention", line + lines.at(index));
        }
    }

    fn rust_module(&mut self, name: &str, line: usize) {
        let file = basename(self.path);
        let base = if ["lib.rs", "main.rs", "mod.rs"].contains(&file) {
            self.dir.clone()
        } else {
            join(&[self.dir.as_str(), file.strip_suffix(".rs").unwrap_or(file)])
        };
        self.note(
            Some(join(&[base.as_str(), &format!("{name}.rs")])),
            "import",
            line,
        );
        let to: Vec<String> = rust_module_candidates(self.path, name);
        if !to.is_empty() {
            self.add(to, false, line);
        }
    }

    fn python_import(&mut self, node: Node, text: &str) {
        let line = node.start_position().row + 1;
        let mut cursor = node.walk();
        let children: Vec<Node> = node.named_children(&mut cursor).collect();
        for child in children {
            let module = if child.kind() == "aliased_import" {
                child.named_child(0)
            } else {
                Some(child)
            };
            let Some(module) = module.filter(|module| {
                module.kind().contains("dotted_name") || module.kind().contains("relative_import")
            }) else {
                continue;
            };
            let module_text = node_text(module, text);
            let dots = module_text.len() - module_text.trim_start_matches('.').len();
            let parts: Vec<&str> = module_text[dots..]
                .split('.')
                .filter(|part| !part.is_empty())
                .collect();
            let bases: Vec<String> = if dots > 0 {
                let mut segments = vec![self.dir.clone()];
                segments.extend(std::iter::repeat_n("..".to_owned(), dots - 1));
                vec![join(&segments)]
            } else {
                vec![self.dir.clone(), String::new()]
            };
            let mut to = Vec::new();
            for base in &bases {
                let mut segments = vec![base.clone()];
                segments.extend(parts.iter().map(|part| part.to_string()));
                let stem = join(&segments);
                to.push(format!("{stem}.py"));
                to.push(format!("{stem}.pyi"));
                to.push(join(&[stem.as_str(), "__init__.py"]));
                if dots > 0 && parts.is_empty() {
                    to.push(join(&[base.as_str(), "__init__.py"]));
                }
            }
            if dots > 0 && parts.is_empty() {
                to = vec![join(&[bases[0].as_str(), "__init__.py"])];
            }
            let valid: Vec<String> = to.iter().filter_map(|target| in_repo(target)).collect();
            if !valid.is_empty() {
                self.add(valid, dots == 0, line);
            }
            if node.kind() == "import_from_statement" {
                let stem = if dots > 0 {
                    let mut segments = vec![bases[0].clone()];
                    segments.extend(parts.iter().map(|part| part.to_string()));
                    join(&segments)
                } else {
                    parts.join("/")
                };
                let mut cursor = node.walk();
                let names: Vec<Node> = node.children_by_field_name("name", &mut cursor).collect();
                for name in names {
                    let imported = if name.kind() == "aliased_import" {
                        name.named_child(0)
                    } else {
                        Some(name)
                    };
                    let Some(imported) = imported.map(|value| node_text(value, text)) else {
                        continue;
                    };
                    if imported.is_empty() {
                        continue;
                    }
                    let mut segments = vec![stem.clone()];
                    segments.extend(imported.split('.').map(str::to_owned));
                    if let Some(path) = in_repo(&join(&segments)) {
                        let init = join(&[path.as_str(), "__init__.py"]);
                        self.add(vec![format!("{path}.py"), init], true, line);
                    }
                }
                break;
            }
        }
    }

    /// Occurrences of a Python import, as the parity harness records them.
    fn python_annotation(&mut self, node: Node, text: &str, line: usize) {
        let dir = if self.dir == "." {
            String::new()
        } else {
            self.dir.clone()
        };
        let mut cursor = node.walk();
        let children: Vec<Node> = node.named_children(&mut cursor).collect();
        for child in children {
            let module = if child.kind() == "aliased_import" {
                child.named_child(0)
            } else {
                Some(child)
            };
            let Some(module) = module.filter(|module| {
                module.kind().contains("dotted_name") || module.kind().contains("relative_import")
            }) else {
                continue;
            };
            let module_text = node_text(module, text);
            let dots = module_text.len() - module_text.trim_start_matches('.').len();
            let parts: Vec<String> = module_text[dots..]
                .split('.')
                .filter(|part| !part.is_empty())
                .map(str::to_owned)
                .collect();
            let base = if dots > 0 {
                let mut segments = vec![dir.clone()];
                segments.extend(std::iter::repeat_n("..".to_owned(), dots - 1));
                join(&segments)
            } else {
                dir.clone()
            };
            let key = if dots > 0 && parts.is_empty() {
                normalize(&join(&[base.as_str(), "__init__.py"]))
            } else {
                let mut segments = vec![base.clone()];
                segments.extend(parts.iter().cloned());
                normalize(&format!("{}.py", join(&segments)))
            };
            self.note(Some(key), "import", line);
            if node.kind() == "import_from_statement" {
                let stem = if dots > 0 {
                    let mut segments = vec![base.clone()];
                    segments.extend(parts.iter().cloned());
                    join(&segments)
                } else {
                    parts.join("/")
                };
                let mut cursor = node.walk();
                let names: Vec<Node> = node.children_by_field_name("name", &mut cursor).collect();
                for name in names {
                    let imported = if name.kind() == "aliased_import" {
                        name.named_child(0)
                    } else {
                        Some(name)
                    };
                    let Some(imported) = imported.map(|value| node_text(value, text)) else {
                        continue;
                    };
                    if imported.is_empty() {
                        continue;
                    }
                    let mut segments = vec![stem.clone()];
                    segments.extend(imported.split('.').map(str::to_owned));
                    self.note(
                        Some(format!("{}.py", normalize(&join(&segments)))),
                        "import",
                        line,
                    );
                }
                break;
            }
        }
    }

    fn add(&mut self, to: Vec<String>, weak: bool, line: usize) {
        let mut distinct: Vec<String> = Vec::new();
        for target in to {
            if target != self.path && !distinct.contains(&target) {
                distinct.push(target);
            }
        }
        if distinct.is_empty() {
            return;
        }
        let key = distinct.join("\n");
        if let Some(&index) = self.index.get(&key) {
            let existing = &mut self.refs[index];
            if !weak {
                existing.weak = false;
            }
            existing.line = existing.line.min(line);
            return;
        }
        self.index.insert(key, self.refs.len());
        self.refs.push(LinkRef {
            to: distinct,
            weak,
            line,
        });
    }
}

/// Candidates of `explicit(raw, grammar)` and whether the reference is weak.
pub fn explicit_candidates(
    path: &str,
    raw: &str,
    grammar: Option<&str>,
) -> Option<(Vec<String>, bool)> {
    let target = resolve_target(path, raw)?;
    let relative = raw.starts_with("./") || raw.starts_with("../") || raw.starts_with('/');
    let mut candidates = module_variants(&target, grammar);
    candidates.insert(0, target);
    // Bare specifier (`react`, `os`, or a scoped package `@scope/name/sub.js` in code): weak, never said broken.
    if !relative
        && (!looks_like_path(raw, rules().limits.max_path_length)
            || (grammar.is_some() && scoped_package(raw)))
    {
        candidates.extend(root_variants(raw, grammar));
        return Some((candidates, true));
    }
    if !relative {
        candidates.extend(root_variants(raw, grammar));
    }
    Some((candidates, false))
}

/// npm scoped package specifier: `@scope/name` followed by anything (`@modelcontextprotocol/sdk/types.js`). An alias
/// such as `@/components/x` has no scope name and stays a path.
pub fn scoped_package(raw: &str) -> bool {
    let Some(rest) = raw.strip_prefix('@') else {
        return false;
    };
    let mut parts = rest.splitn(3, '/');
    let valid = |part: &str| {
        !part.is_empty()
            && part
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric())
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    matches!((parts.next(), parts.next()), (Some(scope), Some(name)) if valid(scope) && valid(name))
}

#[cfg(test)]
mod scoped_tests {
    use super::*;

    #[test]
    fn scoped_package_imports_are_bare_specifiers() {
        assert!(scoped_package("@modelcontextprotocol/sdk/types.js"));
        assert!(scoped_package("@types/node"));
        assert!(!scoped_package("@/components/button"));
        assert!(!scoped_package("./@scope/x.js"));
        assert!(!scoped_package("@scope"));
        let (candidates, weak) = explicit_candidates(
            "src/server.ts",
            "@modelcontextprotocol/sdk/types.js",
            Some("typescript.typescript"),
        )
        .unwrap();
        assert!(weak, "{candidates:?}");
        let (_, weak) = explicit_candidates(
            "src/server.ts",
            "./graph/index.js",
            Some("typescript.typescript"),
        )
        .unwrap();
        assert!(!weak);
        // Without grammar (Markdown links, attributes), a path starting with `@` stays explicit.
        let (_, weak) = explicit_candidates("docs/a.md", "@scope/name/page.md", None).unwrap();
        assert!(!weak);
    }
}

/// `mod name;` → `name.rs` or `name/mod.rs`, next to the module file.
pub fn rust_module_candidates(path: &str, name: &str) -> Vec<String> {
    let dir = dirname(path);
    let file = basename(path);
    let base = if ["lib.rs", "main.rs", "mod.rs"].contains(&file) {
        dir
    } else {
        join(&[dir.as_str(), file.strip_suffix(".rs").unwrap_or(file)])
    };
    [
        join(&[base.as_str(), &format!("{name}.rs")]),
        join(&[base.as_str(), name, "mod.rs"]),
    ]
    .iter()
    .filter_map(|target| in_repo(target))
    .collect()
}

/// Files that a module specifier without extension designates, or compiled (`./a.js` → `a.ts`).
pub fn module_variants(target: &str, grammar: Option<&str>) -> Vec<String> {
    let Some(grammar) = grammar else {
        return Vec::new();
    };
    let rules = rules();
    let mut variants = Vec::new();
    let extension = extname(target);
    let compiled: &[&str] = match extension {
        ".js" => &[".ts", ".tsx"],
        ".jsx" => &[".tsx"],
        ".mjs" => &[".mts"],
        ".cjs" => &[".cts"],
        _ => &[],
    };
    for replacement in compiled {
        variants.push(format!(
            "{}{replacement}",
            &target[..target.len() - extension.len()]
        ));
    }
    let style = matches!(grammar, "css" | "scss" | "less");
    let list = if style {
        &rules.style_extensions
    } else {
        &rules.script_extensions
    };
    for extension in list {
        variants.push(format!("{target}{extension}"));
    }
    if style {
        let dir = dirname(target);
        let base = basename(target);
        for extension in list {
            variants.push(join(&[dir.as_str(), &format!("_{base}{extension}")]));
        }
    }
    for extension in list {
        variants.push(join(&[target, &format!("index{extension}")]));
    }
    variants
}

/// The same target read from the repository root (paths without `./`, project aliases).
pub fn root_variants(raw: &str, grammar: Option<&str>) -> Vec<String> {
    if raw.starts_with('.') || raw.starts_with('/') {
        return Vec::new();
    }
    match resolve_target("", raw) {
        Some(target) => {
            let mut variants = module_variants(&target, grammar);
            variants.insert(0, target);
            variants
        }
        None => Vec::new(),
    }
}

/// Grammar injected by a host node.
fn injection(grammar: &str, node: Node, parents: &Parents) -> Option<&'static str> {
    let kind = node.kind();
    if grammar == "md" && kind == "inline" {
        return Some("md.inline");
    }
    if (grammar == "md" || grammar == "md.inline") && (kind == "html_block" || kind == "html_tag") {
        return Some("html");
    }
    if kind == "raw_text" {
        match parents.of(node).map(|parent| parent.kind()) {
            Some("script_element") => return Some("javascript"),
            Some("style_element") => return Some("css"),
            _ => {}
        }
    }
    None
}

pub fn node_text<'t>(node: Node, text: &'t str) -> &'t str {
    &text[node.start_byte()..node.end_byte()]
}

fn is_mention_delimiter(value: char) -> bool {
    is_js_space(value)
        || matches!(
            value,
            '`' | '\'' | '"' | ')' | '>' | ']' | ',' | ';' | ':' | '#' | '?'
        )
}

fn is_mention_start(value: char) -> bool {
    is_js_space(value) || matches!(value, '`' | '\'' | '"' | '(' | '<' | '[')
}

fn is_mention_char(value: char) -> bool {
    is_word(value) || matches!(value, '@' | '~' | '.' | '/' | '-')
}

/// A mention path starting at `start`: its end, when the regex group matches there.
fn mention_at(text: &str, start: usize) -> Option<usize> {
    let end = text[start..]
        .find(|value: char| !is_mention_char(value))
        .map_or(text.len(), |offset| start + offset);
    if end == start {
        return None;
    }
    if let Some(next) = text[end..].chars().next() {
        if !is_mention_delimiter(next) {
            return None;
        }
    }
    let run = &text[start..end];
    let rest = run.strip_prefix('/').unwrap_or(run);
    if rest.split('/').any(str::is_empty) {
        return None;
    }
    let last = rest.rsplit('/').next().unwrap_or(rest);
    let dot = last.rfind('.')?;
    (dot > 0 && has_extension(last)).then_some(end)
}

/// `mentions.pattern` (flags gi): `(match.index, group 1)` of every match.
pub fn mention_matches(text: &str) -> Vec<(usize, String)> {
    let mut matches = Vec::new();
    let mut position = 0;
    while position < text.len() {
        if position == 0 {
            if let Some(end) = mention_at(text, 0) {
                matches.push((0, text[..end].to_owned()));
                position = end;
                continue;
            }
        }
        let value = text[position..].chars().next().unwrap();
        let after = position + value.len_utf8();
        if is_mention_start(value) {
            if let Some(end) = mention_at(text, after) {
                matches.push((position, text[after..end].to_owned()));
                position = end;
                continue;
            }
        }
        position = after;
    }
    matches
}

fn skip_spaces(text: &str, mut index: usize) -> usize {
    while let Some(value) = text[index..].chars().next() {
        if !is_js_space(value) {
            break;
        }
        index += value.len_utf8();
    }
    index
}

/// `url(...)` with a capture that stops at quotes, `)` and, when `stop_space`, white space.
fn url_matches(text: &str, stop_space: bool) -> Vec<(usize, String)> {
    let mut matches = Vec::new();
    let mut from = 0;
    while let Some(offset) = text[from..].find("url(") {
        let start = from + offset;
        from = start + 1;
        let mut index = skip_spaces(text, start + 4);
        if text[index..].starts_with(['\'', '"']) {
            index += 1;
        }
        let capture_end = text[index..]
            .find(|value: char| {
                matches!(value, '\'' | '"' | ')') || (stop_space && is_js_space(value))
            })
            .map_or(text.len(), |offset| index + offset);
        if capture_end == index {
            continue;
        }
        let mut end = capture_end;
        if text[end..].starts_with(['\'', '"']) {
            end += 1;
        }
        end = skip_spaces(text, end);
        if text[end..].starts_with(')') {
            matches.push((start, text[index..capture_end].to_owned()));
            from = end + 1;
        }
    }
    matches
}

/// `traversal.postWalk` (stylesheets).
pub fn css_urls(text: &str) -> Vec<(usize, String)> {
    url_matches(text, true)
}

/// `attributes.cases` `style`.
fn style_urls(text: &str) -> Vec<(usize, String)> {
    url_matches(text, false)
}

/// `attributes.cases` `content`: `url\s*=\s*([^;\s]+)` (i), first match.
fn refresh_url(value: &str) -> Option<String> {
    let lower = value.to_ascii_lowercase();
    let mut from = 0;
    while let Some(offset) = lower[from..].find("url") {
        let start = from + offset;
        from = start + 1;
        let index = skip_spaces(value, start + 3);
        if !value[index..].starts_with('=') {
            continue;
        }
        let index = skip_spaces(value, index + 1);
        let end = value[index..]
            .find(|character: char| character == ';' || is_js_space(character))
            .map_or(value.len(), |offset| index + offset);
        if end > index {
            return Some(value[index..end].to_owned());
        }
    }
    None
}

/// Fallback `!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`.
fn markdown_links(text: &str) -> Vec<(usize, String)> {
    let mut matches = Vec::new();
    let mut from = 0;
    while let Some(offset) = text[from..].find('[') {
        let open = from + offset;
        from = open + 1;
        let Some(close) = text[open + 1..].find(']').map(|offset| open + 1 + offset) else {
            break;
        };
        if !text[close + 1..].starts_with('(') {
            continue;
        }
        let mut index = skip_spaces(text, close + 2);
        if text[index..].starts_with('<') {
            index += 1;
        }
        let end = text[index..]
            .find(|value: char| value == ')' || value == '>' || is_js_space(value))
            .map_or(text.len(), |offset| index + offset);
        if end == index {
            continue;
        }
        let mut tail = end;
        if text[tail..].starts_with('>') {
            tail += 1;
        }
        let spaced = skip_spaces(text, tail);
        if spaced > tail && text[spaced..].starts_with('"') {
            if let Some(quote) = text[spaced + 1..].find('"') {
                tail = spaced + 1 + quote + 1;
            }
        }
        tail = skip_spaces(text, tail);
        if text[tail..].starts_with(')') {
            let index_of = if open > 0 && text[..open].ends_with('!') {
                open - 1
            } else {
                open
            };
            matches.push((index_of, text[index..end].to_owned()));
            from = tail + 1;
        }
    }
    matches
}

/// Fallback `\b(?:href|src)\s*=\s*["']([^"']+)["']` (gi).
fn href_attributes(text: &str) -> Vec<(usize, String)> {
    let lower = text.to_ascii_lowercase();
    let mut matches = Vec::new();
    for name in ["href", "src"] {
        let mut from = 0;
        while let Some(offset) = lower[from..].find(name) {
            let start = from + offset;
            from = start + 1;
            if start > 0 && text[..start].chars().next_back().is_some_and(is_word) {
                continue;
            }
            let index = skip_spaces(text, start + name.len());
            if !text[index..].starts_with('=') {
                continue;
            }
            let index = skip_spaces(text, index + 1);
            if !text[index..].starts_with(['"', '\'']) {
                continue;
            }
            let value_start = index + 1;
            let Some(end) = text[value_start..]
                .find(['"', '\''])
                .map(|offset| value_start + offset)
            else {
                continue;
            };
            if end > value_start {
                matches.push((start, text[value_start..end].to_owned()));
                from = end + 1;
            }
        }
    }
    matches.sort_by_key(|(index, _)| *index);
    matches
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mentions_follow_the_contract_pattern() {
        let found =
            mention_matches("See `docs/other.md` and (../a/b.png), x.y.Z9: /abs/c.md a//b.md");
        let values: Vec<&str> = found.iter().map(|(_, value)| value.as_str()).collect();
        assert_eq!(
            values,
            ["docs/other.md", "../a/b.png", "x.y.Z9", "/abs/c.md"]
        );
        assert_eq!(
            mention_matches("// Usage notes live in docs/guide.md")[0].1,
            "docs/guide.md"
        );
        assert!(mention_matches("file.md!").is_empty());
        assert_eq!(mention_matches("a.md\nb.md")[1], (4, "b.md".to_owned()));
    }

    #[test]
    fn url_patterns_follow_the_contract() {
        assert_eq!(
            css_urls("a{b:url( 'x.png' )} c{d:url(y z)}"),
            [(4, "x.png".to_owned())]
        );
        assert_eq!(style_urls("background:url( a b.png )")[0].1, "a b.png ");
        assert_eq!(
            refresh_url("0; URL = next.html;x"),
            Some("next.html".into())
        );
        assert_eq!(
            markdown_links("![d](<a b.png>) [x](y.md \"t\") ![i](<c.png>)"),
            [(16, "y.md".to_owned()), (30, "c.png".to_owned())]
        );
        assert_eq!(markdown_links("[x](y.md \"t\")")[0].1, "y.md");
        assert_eq!(href_attributes("<a HREF='p.html'>")[0].1, "p.html");
    }
}
