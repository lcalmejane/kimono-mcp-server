//! Calls (`kind: call`): `to` = `<path>#<qualifiedName>` when the target is known, `#<name>` when it
//! can only be matched by name, `confidence` = `local` | `import` | `name`, `from` = enclosing symbol.
//!
//! Resolution uses the file's own symbols and imports, and the symbol tables of the batch (and of the
//! `context` files). Calls whose name is defined nowhere in the workspace (`printf`, `String`,
//! `len`) are dropped: they would only add edges to the standard library.
//!
//! Receivers: a module or package binding (`util.run`, `util::helper`, `pkg.core.compute`), a type
//! (`Helper.greet`, `new Service().greet`, a variable declared with an explicit type), `this`/`self`,
//! else the method name alone when a plain variable receives it.

use super::references::{explicit_candidates, node_text, rust_module_candidates};
use super::rules::rules;
use super::text::{dirname, join, unquote};
use super::tree::{Parents, MAX_DEPTH};
use super::{Reference, Symbol};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use tree_sitter::{Node, Tree};

const TYPE_KINDS: &[&str] = &[
    "class",
    "struct",
    "interface",
    "trait",
    "enum",
    "module",
    "namespace",
];
const CALLABLE_KINDS: &[&str] = &["function", "method", "constructor", "macro"];

pub struct Workspace<'a> {
    files: &'a HashSet<String>,
    tables: &'a HashMap<String, Vec<Symbol>>,
    paths: Vec<&'a String>,
    /// Group of languages of each path ([`group`]).
    groups: Vec<&'a str>,
    /// Name -> its symbols, as (path, symbol) positions: in the order of the paths, then of each file.
    by_name: HashMap<&'a str, Vec<(usize, usize)>>,
    /// Qualified name -> the types that bear it, in the same order.
    types: HashMap<String, Vec<(usize, usize)>>,
    known_any: HashSet<&'a str>,
    known_member: HashSet<&'a str>,
    directories: BTreeMap<String, Vec<String>>,
    /// File name -> its paths, in order.
    by_file_name: HashMap<&'a str, Vec<&'a str>>,
}

impl<'a> Workspace<'a> {
    pub fn new(files: &'a HashSet<String>, tables: &'a HashMap<String, Vec<Symbol>>) -> Self {
        let mut paths: Vec<&String> = tables.keys().collect();
        paths.sort();
        let mut known_any = HashSet::new();
        let mut known_member = HashSet::new();
        let mut by_name: HashMap<&str, Vec<(usize, usize)>> = HashMap::new();
        let mut types: HashMap<String, Vec<(usize, usize)>> = HashMap::new();
        for (file, path) in paths.iter().enumerate() {
            for (position, symbol) in tables[*path].iter().enumerate() {
                by_name
                    .entry(symbol.name.as_str())
                    .or_default()
                    .push((file, position));
                if TYPE_KINDS.contains(&symbol.kind.as_str()) {
                    types
                        .entry(symbol.qualified())
                        .or_default()
                        .push((file, position));
                }
                if CALLABLE_KINDS.contains(&symbol.kind.as_str()) {
                    known_member.insert(symbol.name.as_str());
                    known_any.insert(symbol.name.as_str());
                } else if matches!(symbol.kind.as_str(), "class" | "struct") {
                    known_any.insert(symbol.name.as_str());
                }
            }
        }
        let mut directories: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut by_file_name: HashMap<&str, Vec<&str>> = HashMap::new();
        for file in files {
            by_file_name
                .entry(file.rsplit('/').next().unwrap_or(file))
                .or_default()
                .push(file);
            directories
                .entry(dirname(file))
                .or_default()
                .push(file.clone());
        }
        for list in directories.values_mut() {
            list.sort();
        }
        for list in by_file_name.values_mut() {
            list.sort_unstable();
        }
        let groups = paths
            .iter()
            .map(|path| rules().grammar_for(path).map_or("", group))
            .collect();
        Self {
            files,
            tables,
            paths,
            groups,
            by_name,
            types,
            known_any,
            known_member,
            directories,
            by_file_name,
        }
    }

    fn exists(&self, path: &str) -> bool {
        self.files.contains(path)
    }

    fn first_existing(&self, candidates: &[String]) -> Option<String> {
        candidates
            .iter()
            .find(|candidate| self.exists(candidate))
            .cloned()
    }

    fn symbols(&self, path: &str) -> &[Symbol] {
        self.tables.get(path).map_or(&[], Vec::as_slice)
    }

    /// Files at a path of the repository or of one of its source folders.
    fn ending_with(&self, suffix: &str) -> Vec<String> {
        let name = suffix.rsplit('/').next().unwrap_or(suffix);
        self.by_file_name
            .get(name)
            .into_iter()
            .flatten()
            .filter(|path| {
                path.strip_suffix(suffix)
                    .is_some_and(|before| before.is_empty() || before.ends_with('/'))
            })
            .map(|path| (*path).to_owned())
            .collect()
    }

    fn at(
        &self,
        positions: Option<&Vec<(usize, usize)>>,
        group: &str,
    ) -> impl Iterator<Item = (&'a str, &'a Symbol)> {
        let found: Vec<(&'a str, &'a Symbol)> = positions
            .into_iter()
            .flatten()
            .filter(|(file, _)| self.groups[*file] == group)
            .map(|&(file, position)| {
                let path = self.paths[file];
                (path.as_str(), &self.tables[path][position])
            })
            .collect();
        found.into_iter()
    }

    /// Every symbol of this name in a group of languages, file by file.
    fn named(&self, name: &str, group: &str) -> impl Iterator<Item = (&'a str, &'a Symbol)> {
        self.at(self.by_name.get(name), group)
    }

    /// Every type of this qualified name in a group of languages, file by file.
    fn types_named(
        &self,
        qualified: &str,
        group: &str,
    ) -> impl Iterator<Item = (&'a str, &'a Symbol)> {
        self.at(self.types.get(qualified), group)
    }
}

#[derive(Clone, Debug)]
enum Binding {
    /// A module, package or file namespace: its files (empty when outside the repository).
    Module(Vec<String>),
    /// A named symbol of these files (empty when outside the repository).
    Symbol { files: Vec<String>, name: String },
    /// A symbol known by its namespace, whatever its file (`use App\Models\User;`).
    Qualified {
        parent: Option<String>,
        name: String,
    },
    /// A path to resolve at use (`use a::b::c;`).
    Path(Vec<String>),
}

#[derive(Clone, Debug)]
enum Receiver {
    Path(Vec<String>),
    New(Vec<String>),
    This,
    Other,
}

#[derive(Debug)]
enum Callee {
    Name(String),
    Member(Receiver, String),
    New(Vec<String>),
}

impl Callee {
    /// Name that a definition added later may answer; none for a receiver that is never resolved.
    fn name(&self) -> Option<&str> {
        match self {
            Callee::Member(Receiver::Other, _) => None,
            Callee::Name(name) | Callee::Member(_, name) => Some(name),
            Callee::New(path) => path.last().map(String::as_str),
        }
    }
}

struct Site<'t> {
    callee: Callee,
    line: usize,
    node: Node<'t>,
}

struct FileContext<'w, 'a, 's> {
    workspace: &'w Workspace<'a>,
    grammar: &'s str,
    path: &'s str,
    dir: String,
    text: &'s str,
    parents: Parents<'s>,
    symbols: &'s [Symbol],
    /// The symbols of each name, in their order.
    named: HashMap<&'s str, Vec<&'s Symbol>>,
    /// Innermost code symbol from each byte on ([`innermost`]).
    innermost: Vec<(usize, Option<usize>)>,
    bindings: HashMap<String, Binding>,
    visible: Vec<String>,
    namespaces: Vec<String>,
}

/// Languages whose files can name what another defines.
fn group(grammar: &str) -> &str {
    match family(grammar) {
        "vue-next" | "svelte-ng" | "astro-next" | "arkts" => "js",
        "objc" => "c",
        "kotlin-ng" | "scala" | "groovy" => "java",
        "vb-dotnet" | "fsharp.fsharp" | "razor" => "c-sharp",
        other => other,
    }
}

fn family(grammar: &str) -> &str {
    match grammar {
        "typescript.typescript" | "typescript.tsx" | "javascript" => "js",
        "c" | "cpp" | "cuda" | "arduino" => "c",
        "php.php" => "php",
        other => other,
    }
}

pub fn extract(
    workspace: &Workspace,
    grammar: &str,
    path: &str,
    tree: &Tree,
    text: &str,
    symbols: &[Symbol],
) -> (Vec<Reference>, Vec<String>) {
    if !matches!(
        family(grammar),
        "js" | "python" | "rust" | "go" | "c" | "c-sharp" | "java" | "php" | "ruby"
    ) {
        return Default::default();
    }
    let mut named: HashMap<&str, Vec<&Symbol>> = HashMap::new();
    for symbol in symbols {
        named.entry(symbol.name.as_str()).or_default().push(symbol);
    }
    let mut context = FileContext {
        workspace,
        grammar,
        path,
        dir: dirname(path),
        text,
        parents: Parents::new(tree.root_node()),
        symbols,
        named,
        innermost: innermost(symbols),
        bindings: HashMap::new(),
        visible: Vec::new(),
        namespaces: Vec::new(),
    };
    let mut sites = Vec::new();
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        context.imports(node);
        if let Some(site) = context.site(node) {
            sites.push(site);
        }
        let mut cursor = node.walk();
        let children: Vec<Node> = node.named_children(&mut cursor).collect();
        stack.extend(children.into_iter().rev());
    }
    if family(grammar) == "go" || family(grammar) == "java" {
        // Same package: the other files of the directory.
        let extension = if family(grammar) == "go" {
            ".go"
        } else {
            ".java"
        };
        if let Some(siblings) = workspace.directories.get(&context.dir) {
            for sibling in siblings {
                if sibling != path
                    && sibling.ends_with(extension)
                    && !context.visible.contains(sibling)
                {
                    context.visible.push(sibling.clone());
                }
            }
        }
    }
    let mut calls: BTreeMap<(String, Option<String>), usize> = BTreeMap::new();
    let mut confidence: HashMap<String, &'static str> = HashMap::new();
    let mut unknown: BTreeSet<String> = BTreeSet::new();
    for site in sites {
        let from = context.enclosing(site.node);
        let Some((to, level)) = context.resolve(&site, from.as_deref()) else {
            unknown.extend(site.callee.name().map(str::to_owned));
            continue;
        };
        confidence.insert(to.clone(), level);
        let entry = calls.entry((to, from)).or_insert(site.line);
        *entry = (*entry).min(site.line);
    }
    let calls = calls
        .into_iter()
        .map(|((to, from), line)| Reference {
            confidence: confidence[&to].into(),
            to: vec![to],
            kind: "call".into(),
            weak: false,
            line,
            from,
        })
        .collect();
    (calls, unknown.into_iter().collect())
}

/// The shortest code symbol open from each byte where a symbol starts or ends, until the next such byte.
fn innermost(symbols: &[Symbol]) -> Vec<(usize, Option<usize>)> {
    let mut edges = Vec::new();
    for (index, symbol) in symbols.iter().enumerate() {
        let (start, end) = symbol.span;
        if start < end && !matches!(symbol.kind.as_str(), "heading" | "key" | "section") {
            edges.extend([(start, true, (end - start, index)), (end, false, (end - start, index))]);
        }
    }
    edges.sort_unstable();
    let mut open = BTreeSet::new();
    let mut result: Vec<(usize, Option<usize>)> = Vec::new();
    for (byte, opens, symbol) in edges {
        if opens {
            open.insert(symbol);
        } else {
            open.remove(&symbol);
        }
        let inner = open.first().map(|(_, index)| *index);
        match result.last_mut() {
            Some(last) if last.0 == byte => last.1 = inner,
            _ => result.push((byte, inner)),
        }
    }
    result
}

impl<'w, 'a, 's> FileContext<'w, 'a, 's> {
    /// The symbols of this file that bear a name.
    fn own(&self, name: &str) -> impl Iterator<Item = &'s Symbol> + '_ {
        self.named.get(name).into_iter().flatten().copied()
    }

    fn text_of(&self, node: Node) -> &'s str {
        node_text(node, self.text)
    }

    fn field<'t>(&self, node: Node<'t>, name: &str) -> Option<Node<'t>> {
        node.child_by_field_name(name)
    }

    /// Qualified name of the innermost code symbol around a node.
    fn enclosing(&self, node: Node) -> Option<String> {
        let after = self.innermost.partition_point(|(byte, _)| *byte <= node.start_byte());
        let (_, symbol) = self.innermost.get(after.checked_sub(1)?)?;
        symbol.map(|symbol| self.symbols[symbol].qualified())
    }

    fn module_files(&self, raw: &str) -> Vec<String> {
        explicit_candidates(self.path, raw, Some(self.grammar))
            .and_then(|(candidates, _)| self.workspace.first_existing(&candidates))
            .into_iter()
            .collect()
    }

    fn see(&mut self, files: Vec<String>) {
        for file in files {
            if file != self.path && !self.visible.contains(&file) {
                self.visible.push(file);
            }
        }
    }

    fn string_argument(&self, node: Node) -> Option<String> {
        let mut cursor = node.walk();
        let arguments = self.field(node, "arguments").or_else(|| {
            node.named_children(&mut cursor)
                .find(|child| child.kind().contains("argument"))
        })?;
        let mut cursor = arguments.walk();
        let first = arguments.named_children(&mut cursor).next()?;
        let first = if first.kind() == "argument" {
            first.named_child(0)?
        } else {
            first
        };
        first
            .kind()
            .contains("string")
            .then(|| unquote(self.text_of(first)))
    }

    /// Imports, includes and namespace uses declared by a node.
    fn imports(&mut self, node: Node) {
        match (family(self.grammar), node.kind()) {
            ("js", "import_statement") => {
                let Some(source) = self.field(node, "source") else {
                    return;
                };
                let files = self.module_files(&unquote(self.text_of(source)));
                let mut cursor = node.walk();
                let Some(clause) = node
                    .named_children(&mut cursor)
                    .find(|child| child.kind() == "import_clause")
                else {
                    return;
                };
                let mut cursor = clause.walk();
                for part in clause.named_children(&mut cursor) {
                    match part.kind() {
                        "identifier" => {
                            self.bindings
                                .insert(self.text_of(part).into(), Binding::Module(files.clone()));
                        }
                        "namespace_import" => {
                            if let Some(name) = part.named_child(0) {
                                self.bindings.insert(
                                    self.text_of(name).into(),
                                    Binding::Module(files.clone()),
                                );
                            }
                        }
                        "named_imports" => {
                            let mut inner = part.walk();
                            for specifier in part
                                .named_children(&mut inner)
                                .filter(|child| child.kind() == "import_specifier")
                            {
                                let Some(name) = self.field(specifier, "name") else {
                                    continue;
                                };
                                let local = self.field(specifier, "alias").unwrap_or(name);
                                self.bindings.insert(
                                    self.text_of(local).into(),
                                    Binding::Symbol {
                                        files: files.clone(),
                                        name: self.text_of(name).into(),
                                    },
                                );
                            }
                        }
                        _ => {}
                    }
                }
            }
            ("js", "variable_declarator") => {
                let Some(value) = self
                    .field(node, "value")
                    .filter(|value| value.kind() == "call_expression")
                else {
                    return;
                };
                if !self
                    .field(value, "function")
                    .is_some_and(|function| self.text_of(function) == "require")
                {
                    return;
                }
                let Some(raw) = self.string_argument(value) else {
                    return;
                };
                let files = self.module_files(&raw);
                let Some(name) = self.field(node, "name") else {
                    return;
                };
                match name.kind() {
                    "identifier" => {
                        self.bindings
                            .insert(self.text_of(name).into(), Binding::Module(files));
                    }
                    "object_pattern" => {
                        let mut cursor = name.walk();
                        for property in name.named_children(&mut cursor) {
                            let (imported, local) = match property.kind() {
                                "shorthand_property_identifier_pattern" => (property, property),
                                "pair_pattern" => match (
                                    self.field(property, "key"),
                                    self.field(property, "value"),
                                ) {
                                    (Some(key), Some(value)) => (key, value),
                                    _ => continue,
                                },
                                _ => continue,
                            };
                            self.bindings.insert(
                                self.text_of(local).into(),
                                Binding::Symbol {
                                    files: files.clone(),
                                    name: self.text_of(imported).into(),
                                },
                            );
                        }
                    }
                    _ => {}
                }
            }
            ("python", "import_statement") => {
                let mut cursor = node.walk();
                for child in node.named_children(&mut cursor) {
                    let (module, alias) = match child.kind() {
                        "dotted_name" => (child, None),
                        "aliased_import" => {
                            match (self.field(child, "name"), self.field(child, "alias")) {
                                (Some(name), alias) => (name, alias),
                                _ => continue,
                            }
                        }
                        _ => continue,
                    };
                    let dotted = self.text_of(module).to_owned();
                    let parts: Vec<&str> = dotted.split('.').collect();
                    match alias {
                        Some(alias) => {
                            let files = self.python_module(0, &parts);
                            self.bindings
                                .insert(self.text_of(alias).into(), Binding::Module(files));
                        }
                        None => {
                            for end in 1..=parts.len() {
                                let files = self.python_module(0, &parts[..end]);
                                self.bindings
                                    .entry(parts[..end].join("."))
                                    .or_insert(Binding::Module(files));
                            }
                        }
                    }
                }
            }
            ("python", "import_from_statement") => {
                let Some(module) = self.field(node, "module_name") else {
                    return;
                };
                let module_text = self.text_of(module).to_owned();
                let dots = module_text.len() - module_text.trim_start_matches('.').len();
                let parts: Vec<&str> = module_text[dots..]
                    .split('.')
                    .filter(|part| !part.is_empty())
                    .collect();
                let files = self.python_module(dots, &parts);
                let mut cursor = node.walk();
                let names: Vec<Node> = node.children_by_field_name("name", &mut cursor).collect();
                for name in names {
                    let (imported, local) = match name.kind() {
                        "aliased_import" => {
                            match (self.field(name, "name"), self.field(name, "alias")) {
                                (Some(imported), Some(alias)) => (imported, alias),
                                _ => continue,
                            }
                        }
                        _ => (name, name),
                    };
                    let imported = self.text_of(imported).to_owned();
                    let mut submodule = parts.clone();
                    submodule.extend(imported.split('.'));
                    let module_files = self.python_module(dots, &submodule);
                    let binding = if !module_files.is_empty() {
                        Binding::Module(module_files)
                    } else {
                        Binding::Symbol {
                            files: files.clone(),
                            name: imported,
                        }
                    };
                    self.bindings.insert(self.text_of(local).into(), binding);
                }
            }
            ("rust", "mod_item") if self.field(node, "body").is_none() => {
                let Some(name) = self.field(node, "name") else {
                    return;
                };
                let name = self.text_of(name).to_owned();
                let files = self
                    .workspace
                    .first_existing(&rust_module_candidates(self.path, &name))
                    .into_iter()
                    .collect();
                self.bindings.insert(name, Binding::Module(files));
            }
            ("rust", "use_declaration") => {
                if let Some(argument) = self.field(node, "argument") {
                    self.rust_use(argument);
                }
            }
            ("go", "import_spec") => {
                let Some(path) = self.field(node, "path") else {
                    return;
                };
                let raw = unquote(self.text_of(path));
                let local = match self.field(node, "name") {
                    Some(name) => self.text_of(name).to_owned(),
                    None => raw.rsplit('/').next().unwrap_or(&raw).to_owned(),
                };
                if local == "_" || local == "." {
                    return;
                }
                let files = self.go_package(&raw);
                self.bindings.insert(local, Binding::Module(files));
            }
            ("c", "preproc_include") => {
                let Some(path) = self.field(node, "path") else {
                    return;
                };
                let files = self.module_files(&unquote(self.text_of(path)));
                self.see(files);
            }
            ("c", "using_declaration") => {
                let text = self.text_of(node);
                if let Some(rest) = text.trim().strip_prefix("using namespace") {
                    self.namespaces
                        .push(rest.trim().trim_end_matches(';').trim().replace("::", "."));
                }
            }
            ("c-sharp", "using_directive") => {
                let mut cursor = node.walk();
                let name = node
                    .named_children(&mut cursor)
                    .find(|child| matches!(child.kind(), "qualified_name" | "identifier" | "name"));
                if let Some(name) = name {
                    self.namespaces.push(self.text_of(name).to_owned());
                }
            }
            ("java", "import_declaration") => {
                let mut cursor = node.walk();
                let children: Vec<Node> = node.named_children(&mut cursor).collect();
                let Some(name) = children
                    .iter()
                    .find(|child| matches!(child.kind(), "scoped_identifier" | "identifier"))
                else {
                    return;
                };
                let dotted = self.text_of(*name).to_owned();
                let suffix = dotted.replace('.', "/");
                if children.iter().any(|child| child.kind() == "asterisk") {
                    let files: Vec<String> = self
                        .workspace
                        .directories
                        .iter()
                        .filter(|(dir, _)| {
                            dir.as_str() == suffix || dir.ends_with(&format!("/{suffix}"))
                        })
                        .flat_map(|(_, files)| {
                            files.iter().filter(|file| file.ends_with(".java")).cloned()
                        })
                        .collect();
                    self.see(files);
                } else {
                    let files = ["java", "kt", "scala", "groovy"]
                        .iter()
                        .map(|extension| self.workspace.ending_with(&format!("{suffix}.{extension}")))
                        .find(|files| !files.is_empty())
                        .unwrap_or_default();
                    let simple = dotted.rsplit('.').next().unwrap_or(&dotted).to_owned();
                    self.bindings.insert(
                        simple.clone(),
                        Binding::Symbol {
                            files,
                            name: simple,
                        },
                    );
                }
            }
            (
                "php",
                "include_expression"
                | "include_once_expression"
                | "require_expression"
                | "require_once_expression",
            ) => {
                let Some(argument) = node.named_child(0) else {
                    return;
                };
                let raw = match argument.kind() {
                    "binary_expression" => {
                        let left = self.field(argument, "left").map(|left| self.text_of(left));
                        let right = self
                            .field(argument, "right")
                            .filter(|right| right.kind().contains("string"));
                        match (left, right) {
                            (Some("__DIR__"), Some(right)) => {
                                let value = unquote(self.text_of(right));
                                format!("./{}", value.trim_start_matches('/'))
                            }
                            _ => return,
                        }
                    }
                    kind if kind.contains("string") => unquote(self.text_of(argument)),
                    _ => return,
                };
                let files = self.module_files(&raw);
                self.see(files);
            }
            ("php", "namespace_use_clause") => {
                let mut cursor = node.walk();
                let children: Vec<Node> = node.named_children(&mut cursor).collect();
                let Some(name) = children
                    .iter()
                    .find(|child| matches!(child.kind(), "qualified_name" | "name"))
                else {
                    return;
                };
                let full = self.text_of(*name).trim_start_matches('\\').to_owned();
                let (parent, simple) = match full.rsplit_once('\\') {
                    Some((parent, simple)) => (Some(parent.to_owned()), simple.to_owned()),
                    None => (None, full.clone()),
                };
                let local = self
                    .field(node, "alias")
                    .map(|alias| self.text_of(alias).to_owned())
                    .unwrap_or_else(|| simple.clone());
                self.bindings.insert(
                    local,
                    Binding::Qualified {
                        parent,
                        name: simple,
                    },
                );
            }
            ("ruby", "call") => {
                if self.field(node, "receiver").is_some() {
                    return;
                }
                let Some(method) = self
                    .field(node, "method")
                    .map(|method| self.text_of(method))
                else {
                    return;
                };
                if !matches!(method, "require" | "require_relative" | "load") {
                    return;
                }
                let Some(raw) = self.string_argument(node) else {
                    return;
                };
                let with_rb = |path: String| {
                    if path.ends_with(".rb") {
                        vec![path]
                    } else {
                        vec![path.clone(), format!("{path}.rb")]
                    }
                };
                let local = join(&[self.dir.as_str(), raw.as_str()]);
                let candidates: Vec<String> = match method {
                    "require_relative" => with_rb(local),
                    "require" => [
                        with_rb(raw.clone()),
                        with_rb(join(&["lib", raw.as_str()])),
                        with_rb(local),
                    ]
                    .concat(),
                    _ => [vec![raw.clone()], vec![local]].concat(),
                };
                let files = self
                    .workspace
                    .first_existing(&candidates)
                    .into_iter()
                    .collect();
                self.see(files);
            }
            _ => {}
        }
    }

    fn python_module(&self, dots: usize, parts: &[&str]) -> Vec<String> {
        let mut bases = Vec::new();
        if dots > 0 {
            let mut segments = vec![self.dir.clone()];
            segments.extend(std::iter::repeat_n("..".to_owned(), dots - 1));
            bases.push(join(&segments));
        } else {
            bases.push(self.dir.clone());
            bases.push(String::new());
        }
        let mut candidates = Vec::new();
        for base in bases {
            let mut segments = vec![base.clone()];
            segments.extend(parts.iter().map(|part| part.to_string()));
            let stem = join(&segments);
            if parts.is_empty() {
                candidates.push(join(&[base.as_str(), "__init__.py"]));
            } else {
                candidates.push(format!("{stem}.py"));
                candidates.push(format!("{stem}.pyi"));
                candidates.push(join(&[stem.as_str(), "__init__.py"]));
            }
        }
        let candidates: Vec<String> = candidates
            .into_iter()
            .filter_map(|candidate| super::text::in_repo(&candidate))
            .collect();
        self.workspace
            .first_existing(&candidates)
            .into_iter()
            .collect()
    }

    fn go_package(&self, raw: &str) -> Vec<String> {
        let segments: Vec<&str> = raw.split('/').collect();
        for start in 0..segments.len() {
            let dir = segments[start..].join("/");
            if let Some(files) = self.workspace.directories.get(&dir) {
                let go: Vec<String> = files
                    .iter()
                    .filter(|file| file.ends_with(".go") && !file.ends_with("_test.go"))
                    .cloned()
                    .collect();
                if !go.is_empty() {
                    return go;
                }
            }
        }
        Vec::new()
    }

    fn rust_use(&mut self, argument: Node) {
        let path_of = |context: &Self, node: Node| -> Vec<String> {
            context
                .text_of(node)
                .split("::")
                .map(|segment| segment.trim().to_owned())
                .filter(|segment| !segment.is_empty() && segment != "crate" && segment != "self")
                .collect()
        };
        let mut stack = vec![(argument, Vec::new())];
        while let Some((node, prefix)) = stack.pop() {
            if prefix.len() > MAX_DEPTH {
                continue;
            }
            match node.kind() {
                "scoped_identifier" | "identifier" => {
                    let mut path: Vec<String> = prefix;
                    path.extend(path_of(self, node));
                    if path.len() > 1 {
                        let name = path.last().cloned().unwrap_or_default();
                        self.bindings.insert(name, Binding::Path(path));
                    }
                }
                "use_as_clause" => {
                    let (Some(path), Some(alias)) =
                        (self.field(node, "path"), self.field(node, "alias"))
                    else {
                        continue;
                    };
                    let mut full = prefix;
                    full.extend(path_of(self, path));
                    self.bindings
                        .insert(self.text_of(alias).into(), Binding::Path(full));
                }
                "scoped_use_list" => {
                    let mut base = prefix;
                    if let Some(path) = self.field(node, "path") {
                        base.extend(path_of(self, path));
                    }
                    if let Some(list) = self.field(node, "list") {
                        let mut cursor = list.walk();
                        let items: Vec<Node> = list.named_children(&mut cursor).collect();
                        stack.extend(items.into_iter().rev().map(|item| (item, base.clone())));
                    }
                }
                _ => {}
            }
        }
    }

    // ---- Call sites ------------------------------------------------------------------------

    fn segments(&self, node: Node) -> Vec<String> {
        let text = self.text_of(node);
        let text = text.split('<').next().unwrap_or(text);
        text.split(['.', ':', '\\'])
            .map(|segment| {
                segment
                    .trim()
                    .trim_start_matches(['*', '&', '$'])
                    .to_owned()
            })
            .filter(|segment| !segment.is_empty() && segment != "crate" && segment != "self")
            .collect()
    }

    fn receiver(&self, node: Node) -> Receiver {
        match node.kind() {
            "this" | "self" | "this_expression" => Receiver::This,
            "identifier"
            | "constant"
            | "field_identifier"
            | "type_identifier"
            | "name"
            | "namespace_identifier" => Receiver::Path(vec![self.text_of(node).to_owned()]),
            "variable_name" => {
                let name = self.text_of(node).trim_start_matches('$');
                if name == "this" {
                    Receiver::This
                } else {
                    Receiver::Path(vec![name.to_owned()])
                }
            }
            "member_expression"
            | "attribute"
            | "scoped_identifier"
            | "qualified_identifier"
            | "member_access_expression"
            | "scope_resolution"
            | "field_access"
            | "selector_expression"
            | "qualified_name" => {
                let simple = {
                    let mut stack = vec![node];
                    let mut ok = true;
                    while let Some(current) = stack.pop() {
                        let mut cursor = current.walk();
                        for child in current.named_children(&mut cursor) {
                            match child.kind() {
                                "identifier"
                                | "property_identifier"
                                | "constant"
                                | "field_identifier"
                                | "type_identifier"
                                | "namespace_identifier"
                                | "name" => {}
                                "member_expression"
                                | "attribute"
                                | "scoped_identifier"
                                | "qualified_identifier"
                                | "member_access_expression"
                                | "scope_resolution"
                                | "field_access"
                                | "selector_expression"
                                | "qualified_name"
                                | "namespace_name" => stack.push(child),
                                _ => ok = false,
                            }
                        }
                    }
                    ok
                };
                if simple {
                    Receiver::Path(self.segments(node))
                } else {
                    Receiver::Other
                }
            }
            "new_expression" => match self.field(node, "constructor") {
                Some(constructor) => Receiver::New(self.segments(constructor)),
                None => Receiver::Other,
            },
            "object_creation_expression" => {
                let mut cursor = node.walk();
                let kind = self.field(node, "type").or_else(|| {
                    node.named_children(&mut cursor)
                        .find(|child| matches!(child.kind(), "name" | "qualified_name"))
                });
                match kind {
                    Some(kind) => Receiver::New(self.segments(kind)),
                    None => Receiver::Other,
                }
            }
            "call" if family(self.grammar) == "ruby" => match self.ruby_new(node) {
                Some(kind) => Receiver::New(kind),
                None => Receiver::Other,
            },
            _ => Receiver::Other,
        }
    }

    /// Ruby `Foo.new`: the class `Foo`.
    fn ruby_new(&self, node: Node) -> Option<Vec<String>> {
        let method = self.field(node, "method")?;
        if self.text_of(method) != "new" {
            return None;
        }
        let receiver = self.field(node, "receiver")?;
        matches!(receiver.kind(), "constant" | "scope_resolution").then(|| self.segments(receiver))
    }

    /// Object creation used as the receiver of a method call is consumed by that call.
    fn consumed(
        &self,
        node: Node,
        member_kind: &str,
        object_field: &str,
        call_kind: &str,
        call_field: &str,
    ) -> bool {
        let Some(parent) = self.parents.of(node) else {
            return false;
        };
        if parent.kind() != member_kind
            || self
                .field(parent, object_field)
                .is_none_or(|object| object.id() != node.id())
        {
            return false;
        }
        if call_kind.is_empty() {
            return true;
        }
        let Some(grandparent) = self.parents.of(parent) else {
            return false;
        };
        grandparent.kind() == call_kind
            && (call_field.is_empty()
                || self
                    .field(grandparent, call_field)
                    .is_some_and(|function| function.id() == parent.id()))
    }

    fn site<'t>(&self, node: Node<'t>) -> Option<Site<'t>> {
        let line = |name: Node| name.start_position().row + 1;
        let callee = match (family(self.grammar), node.kind()) {
            ("js", "call_expression") => {
                let function = self.field(node, "function")?;
                match function.kind() {
                    "identifier" => (Callee::Name(self.text_of(function).into()), function),
                    "member_expression" => {
                        let property = self.field(function, "property")?;
                        (
                            Callee::Member(
                                self.receiver(self.field(function, "object")?),
                                self.text_of(property).into(),
                            ),
                            property,
                        )
                    }
                    _ => return None,
                }
            }
            ("js", "new_expression") => {
                if self.consumed(
                    node,
                    "member_expression",
                    "object",
                    "call_expression",
                    "function",
                ) {
                    return None;
                }
                let constructor = self.field(node, "constructor")?;
                (Callee::New(self.segments(constructor)), constructor)
            }
            ("python", "call") => {
                let function = self.field(node, "function")?;
                match function.kind() {
                    "identifier" => (Callee::Name(self.text_of(function).into()), function),
                    "attribute" => {
                        let attribute = self.field(function, "attribute")?;
                        (
                            Callee::Member(
                                self.receiver(self.field(function, "object")?),
                                self.text_of(attribute).into(),
                            ),
                            attribute,
                        )
                    }
                    _ => return None,
                }
            }
            ("rust", "call_expression") => {
                let mut function = self.field(node, "function")?;
                if function.kind() == "generic_function" {
                    function = self.field(function, "function")?;
                }
                match function.kind() {
                    "identifier" => (Callee::Name(self.text_of(function).into()), function),
                    "scoped_identifier" => {
                        let name = self.field(function, "name")?;
                        let path = self
                            .field(function, "path")
                            .map(|path| self.segments(path))
                            .unwrap_or_default();
                        let receiver = if path.is_empty() {
                            Receiver::Other
                        } else {
                            Receiver::Path(path)
                        };
                        (Callee::Member(receiver, self.text_of(name).into()), name)
                    }
                    "field_expression" => {
                        let field = self.field(function, "field")?;
                        (
                            Callee::Member(
                                self.receiver(self.field(function, "value")?),
                                self.text_of(field).into(),
                            ),
                            field,
                        )
                    }
                    _ => return None,
                }
            }
            ("rust", "macro_invocation") => {
                let name = self
                    .field(node, "macro")
                    .filter(|name| name.kind() == "identifier")?;
                (Callee::Name(self.text_of(name).into()), name)
            }
            ("go", "call_expression") => {
                let function = self.field(node, "function")?;
                match function.kind() {
                    "identifier" => (Callee::Name(self.text_of(function).into()), function),
                    "selector_expression" => {
                        let field = self.field(function, "field")?;
                        (
                            Callee::Member(
                                self.receiver(self.field(function, "operand")?),
                                self.text_of(field).into(),
                            ),
                            field,
                        )
                    }
                    _ => return None,
                }
            }
            ("c", "call_expression") => {
                let mut function = self.field(node, "function")?;
                if function.kind() == "template_function" {
                    function = self.field(function, "name")?;
                }
                match function.kind() {
                    "identifier" => (Callee::Name(self.text_of(function).into()), function),
                    "field_expression" => {
                        let field = self.field(function, "field")?;
                        (
                            Callee::Member(
                                self.receiver(self.field(function, "argument")?),
                                self.text_of(field).into(),
                            ),
                            field,
                        )
                    }
                    "qualified_identifier" => {
                        let mut segments = self.segments(function);
                        let name = segments.pop()?;
                        (Callee::Member(Receiver::Path(segments), name), function)
                    }
                    _ => return None,
                }
            }
            ("c-sharp", "invocation_expression") => {
                let mut function = self.field(node, "function")?;
                if function.kind() == "generic_name" {
                    function = function.named_child(0)?;
                }
                match function.kind() {
                    "identifier" => (Callee::Name(self.text_of(function).into()), function),
                    "member_access_expression" => {
                        let name = self.field(function, "name")?;
                        let name_text = self
                            .text_of(name)
                            .split('<')
                            .next()
                            .unwrap_or("")
                            .trim()
                            .to_owned();
                        (
                            Callee::Member(
                                self.receiver(self.field(function, "expression")?),
                                name_text,
                            ),
                            name,
                        )
                    }
                    _ => return None,
                }
            }
            ("c-sharp", "object_creation_expression") => {
                if self.consumed(
                    node,
                    "member_access_expression",
                    "expression",
                    "invocation_expression",
                    "function",
                ) {
                    return None;
                }
                let kind = self.field(node, "type")?;
                (Callee::New(self.segments(kind)), kind)
            }
            ("java", "method_invocation") => {
                let name = self.field(node, "name")?;
                match self.field(node, "object") {
                    None => (Callee::Name(self.text_of(name).into()), name),
                    Some(object) => (
                        Callee::Member(self.receiver(object), self.text_of(name).into()),
                        name,
                    ),
                }
            }
            ("java", "object_creation_expression") => {
                let parent = self.parents.of(node);
                if parent.is_some_and(|parent| {
                    parent.kind() == "method_invocation"
                        && self
                            .field(parent, "object")
                            .is_some_and(|object| object.id() == node.id())
                }) {
                    return None;
                }
                let kind = self.field(node, "type")?;
                (Callee::New(self.segments(kind)), kind)
            }
            ("php", "function_call_expression") => {
                let function = self.field(node, "function")?;
                if !matches!(function.kind(), "name" | "qualified_name") {
                    return None;
                }
                let name = self
                    .text_of(function)
                    .rsplit('\\')
                    .next()
                    .unwrap_or("")
                    .to_owned();
                (Callee::Name(name), function)
            }
            ("php", "member_call_expression" | "nullsafe_member_call_expression") => {
                let name = self.field(node, "name")?;
                (
                    Callee::Member(
                        self.receiver(self.field(node, "object")?),
                        self.text_of(name).into(),
                    ),
                    name,
                )
            }
            ("php", "scoped_call_expression") => {
                let name = self.field(node, "name")?;
                let scope = self.field(node, "scope")?;
                let receiver = match self.text_of(scope) {
                    "self" | "static" => Receiver::This,
                    _ => Receiver::Path(self.segments(scope)),
                };
                (Callee::Member(receiver, self.text_of(name).into()), name)
            }
            ("php", "object_creation_expression") => {
                if self.consumed(node, "member_call_expression", "object", "", "") {
                    return None;
                }
                let mut cursor = node.walk();
                let kind = node
                    .named_children(&mut cursor)
                    .find(|child| matches!(child.kind(), "name" | "qualified_name"))?;
                (Callee::New(self.segments(kind)), kind)
            }
            ("ruby", "call") => {
                let method = self.field(node, "method")?;
                if let Some(kind) = self.ruby_new(node) {
                    let parent_uses = self.parents.of(node).is_some_and(|parent| {
                        parent.kind() == "call"
                            && self
                                .field(parent, "receiver")
                                .is_some_and(|receiver| receiver.id() == node.id())
                    });
                    if parent_uses {
                        return None;
                    }
                    (Callee::New(kind), method)
                } else {
                    match self.field(node, "receiver") {
                        None => (Callee::Name(self.text_of(method).into()), method),
                        Some(receiver) => (
                            Callee::Member(self.receiver(receiver), self.text_of(method).into()),
                            method,
                        ),
                    }
                }
            }
            _ => return None,
        };
        Some(Site {
            callee: callee.0,
            line: line(callee.1),
            node,
        })
    }

    // ---- Resolution ------------------------------------------------------------------------

    fn target(&self, file: &str, symbol: &Symbol) -> (String, &'static str) {
        let level = if file == self.path { "local" } else { "import" };
        (format!("{file}#{}", symbol.qualified()), level)
    }

    fn resolve(&self, site: &Site, from: Option<&str>) -> Option<(String, &'static str)> {
        match &site.callee {
            Callee::Name(name) => {
                if let Some(found) = self.resolve_name(
                    name,
                    from,
                    CALLABLE_KINDS.iter().chain(TYPE_KINDS).copied().collect(),
                ) {
                    return Some(found);
                }
                self.workspace
                    .known_any
                    .contains(name.as_str())
                    .then(|| (format!("#{name}"), "name"))
            }
            Callee::New(path) => {
                if let Some((file, symbol)) = self.resolve_type(path, from) {
                    return Some(self.target(&file, &symbol));
                }
                let name = path.last()?;
                self.workspace
                    .known_any
                    .contains(name.as_str())
                    .then(|| (format!("#{name}"), "name"))
            }
            Callee::Member(receiver, name) => self.resolve_member(receiver, name, site.node, from),
        }
    }

    fn resolve_member(
        &self,
        receiver: &Receiver,
        name: &str,
        node: Node,
        from: Option<&str>,
    ) -> Option<(String, &'static str)> {
        let fallback = || {
            self.workspace
                .known_member
                .contains(name)
                .then(|| (format!("#{name}"), "name"))
        };
        match receiver {
            Receiver::Other => None,
            Receiver::This => {
                let chain = from?;
                let owner = chain.rsplit_once('.').map(|(owner, _)| owner)?;
                let symbol = self.own(name).find(|symbol| symbol.parent.as_deref() == Some(owner))?;
                Some(self.target(self.path, symbol))
            }
            Receiver::New(kind) => match self.resolve_type(kind, from) {
                Some((file, owner)) => self.method(&file, &owner, name).or_else(fallback),
                None => fallback(),
            },
            Receiver::Path(path) => {
                if let Some((files, prefix, bound)) = self.resolve_module(path, from) {
                    let qualified = if prefix.is_empty() {
                        name.to_owned()
                    } else {
                        format!("{}.{name}", prefix.join("."))
                    };
                    for file in &files {
                        if let Some(symbol) = self
                            .workspace
                            .symbols(file)
                            .iter()
                            .find(|symbol| symbol.qualified() == qualified)
                        {
                            return Some(self.target(file, symbol));
                        }
                    }
                    if bound {
                        return None;
                    }
                }
                if let Some((file, owner)) = self.resolve_type(path, from) {
                    if let Some(found) = self.method(&file, &owner, name) {
                        return Some(found);
                    }
                }
                if path.len() != 1 {
                    return None;
                }
                if let Some(kind) = self.declared_type(&path[0], node) {
                    if let Some((file, owner)) = self.resolve_type(&kind, from) {
                        if let Some(found) = self.method(&file, &owner, name) {
                            return Some(found);
                        }
                    }
                }
                fallback()
            }
        }
    }

    fn method(&self, file: &str, owner: &Symbol, name: &str) -> Option<(String, &'static str)> {
        let parent = owner.qualified();
        let matches = |symbol: &&Symbol| {
            symbol.parent.as_deref() == Some(parent.as_str()) && symbol.name == name
        };
        if let Some(symbol) = self.workspace.symbols(file).iter().find(matches) {
            return Some(self.target(file, symbol));
        }
        let (path, symbol) = self
            .workspace
            .named(name, group(self.grammar))
            .find(|(_, symbol)| matches(symbol))?;
        Some(self.target(path, symbol))
    }

    /// Files and qualified prefix designated by a module path; `bound` when the first segment is
    /// an import (an unresolved import stops the resolution: it names an outside package).
    fn resolve_module(
        &self,
        path: &[String],
        from: Option<&str>,
    ) -> Option<(Vec<String>, Vec<String>, bool)> {
        let _ = from;
        for end in (1..=path.len()).rev() {
            if let Some(Binding::Module(files)) = self.bindings.get(&path[..end].join(".")) {
                return Some((files.clone(), path[end..].to_vec(), true));
            }
        }
        let first = path.first()?;
        let local = self.own(first).any(|symbol| {
            symbol.parent.is_none() && matches!(symbol.kind.as_str(), "module" | "namespace")
        });
        local.then(|| (vec![self.path.to_owned()], path.to_vec(), false))
    }

    /// A type (class, struct, module…) designated by a path.
    fn resolve_type(&self, path: &[String], from: Option<&str>) -> Option<(String, Symbol)> {
        if path.is_empty() {
            return None;
        }
        if path.len() == 1 {
            let (to, _) = self.resolve_name(&path[0], from, TYPE_KINDS.to_vec())?;
            let (file, qualified) = to.split_once('#')?;
            let symbol = self
                .workspace
                .symbols(file)
                .iter()
                .find(|symbol| symbol.qualified() == qualified)?
                .clone();
            return Some((file.to_owned(), symbol));
        }
        let qualified = path.join(".");
        if let Some(Binding::Module(files)) = self.bindings.get(&path[0]) {
            for file in files {
                let rest = path[1..].join(".");
                if let Some(symbol) = self.workspace.symbols(file).iter().find(|symbol| {
                    TYPE_KINDS.contains(&symbol.kind.as_str()) && symbol.qualified() == rest
                }) {
                    return Some((file.clone(), symbol.clone()));
                }
            }
        }
        let types: Vec<(&str, &Symbol)> = self
            .workspace
            .types_named(&qualified, group(self.grammar))
            .collect();
        let near = std::iter::once(self.path)
            .chain(self.visible.iter().map(String::as_str))
            .find_map(|file| types.iter().find(|(path, _)| *path == file));
        let (file, symbol) = near.or(types.first())?;
        Some(((*file).to_owned(), (*symbol).clone()))
    }

    /// A name visible from a call site: local definition, import, included file, namespace in use.
    fn resolve_name(
        &self,
        name: &str,
        from: Option<&str>,
        kinds: Vec<&str>,
    ) -> Option<(String, &'static str)> {
        let accepts =
            |symbol: &Symbol| symbol.name == name && kinds.contains(&symbol.kind.as_str());
        // 1. Same file: file scope, or a scope enclosing the call site.
        let chain = from.unwrap_or("");
        let local = self
            .own(name)
            .filter(|symbol| accepts(symbol))
            .filter(|symbol| match &symbol.parent {
                None => true,
                Some(parent) => chain == parent || chain.starts_with(&format!("{parent}.")),
            })
            .max_by_key(|symbol| symbol.parent.as_ref().map_or(0, String::len));
        if let Some(symbol) = local {
            return Some(self.target(self.path, symbol));
        }
        // 2. Imports.
        match self.bindings.get(name) {
            Some(Binding::Qualified {
                parent,
                name: imported,
            }) => {
                let (path, symbol) = self
                    .workspace
                    .named(imported, group(self.grammar))
                    .find(|(_, symbol)| symbol.parent == *parent)?;
                return Some(self.target(path, symbol));
            }
            Some(Binding::Symbol {
                files,
                name: imported,
            }) => {
                for file in files {
                    let symbols = self.workspace.symbols(file);
                    let found = symbols
                        .iter()
                        .find(|symbol| &symbol.name == imported && symbol.parent.is_none())
                        .or_else(|| symbols.iter().find(|symbol| &symbol.name == imported));
                    if let Some(symbol) = found {
                        return Some(self.target(file, symbol));
                    }
                }
                return files
                    .first()
                    .map(|file| (format!("{file}#{imported}"), "import"));
            }
            Some(Binding::Module(files)) => {
                for file in files {
                    if let Some(symbol) = self
                        .workspace
                        .symbols(file)
                        .iter()
                        .find(|symbol| symbol.parent.is_none() && accepts(symbol))
                    {
                        return Some(self.target(file, symbol));
                    }
                }
                return None;
            }
            Some(Binding::Path(path)) => {
                let (module, last) = path.split_at(path.len() - 1);
                if let Some((files, prefix, _)) = self.resolve_module(module, from) {
                    let qualified = if prefix.is_empty() {
                        last[0].clone()
                    } else {
                        format!("{}.{}", prefix.join("."), last[0])
                    };
                    for file in &files {
                        if let Some(symbol) = self
                            .workspace
                            .symbols(file)
                            .iter()
                            .find(|symbol| symbol.qualified() == qualified)
                        {
                            return Some(self.target(file, symbol));
                        }
                    }
                }
                return None;
            }
            None => {}
        }
        // 3. Included or required files, same package.
        for file in &self.visible {
            if let Some(symbol) = self
                .workspace
                .symbols(file)
                .iter()
                .find(|symbol| symbol.parent.is_none() && accepts(symbol))
            {
                return Some(self.target(file, symbol));
            }
        }
        // 4. Namespaces in use, and the namespaces enclosing the call site.
        let mut namespaces = self.namespaces.clone();
        let mut prefix = String::new();
        for segment in chain.split('.').filter(|segment| !segment.is_empty()) {
            if !prefix.is_empty() {
                prefix.push('.');
            }
            prefix.push_str(segment);
            namespaces.push(prefix.clone());
        }
        if namespaces.is_empty() {
            return None;
        }
        let found: Vec<(&str, &Symbol)> = self
            .workspace
            .named(name, group(self.grammar))
            .filter(|(_, symbol)| {
                accepts(symbol)
                    && symbol
                        .parent
                        .as_ref()
                        .is_some_and(|parent| namespaces.contains(parent))
            })
            .collect();
        let (file, symbol) = found
            .iter()
            .find(|(file, _)| *file == self.path)
            .or(found.first())?;
        Some(self.target(file, symbol))
    }

    /// Explicit type of a variable or parameter declared in the function around a call.
    fn declared_type(&self, name: &str, node: Node) -> Option<Vec<String>> {
        let mut scope = self.parents.of(node);
        while let Some(current) = scope {
            let kind = current.kind();
            if kind.contains("function")
                || kind.contains("method")
                || kind.contains("constructor")
                || self.parents.of(current).is_none()
            {
                break;
            }
            scope = self.parents.of(current);
        }
        let scope = scope?;
        let mut stack = vec![scope];
        while let Some(current) = stack.pop() {
            if current.start_byte() > node.start_byte() {
                continue;
            }
            if let Some(kind) = self.declaration_type(current, name) {
                return Some(kind);
            }
            let mut cursor = current.walk();
            stack.extend(current.named_children(&mut cursor));
        }
        None
    }

    fn declaration_type(&self, node: Node, name: &str) -> Option<Vec<String>> {
        let declares = |declarator: Option<Node>| {
            let mut current = declarator;
            while let Some(value) = current {
                if matches!(
                    value.kind(),
                    "identifier" | "field_identifier" | "variable_name"
                ) {
                    return self.text_of(value).trim_start_matches('$') == name;
                }
                current = value
                    .child_by_field_name("declarator")
                    .or_else(|| value.child_by_field_name("name"))
                    .or_else(|| value.child_by_field_name("pattern"));
            }
            false
        };
        let kind = match node.kind() {
            "declaration"
            | "parameter_declaration"
            | "field_declaration"
            | "local_variable_declaration"
            | "formal_parameter"
            | "variable_declaration"
            | "var_spec"
            | "let_declaration"
            | "parameter"
            | "required_parameter"
            | "optional_parameter"
            | "simple_parameter" => node.child_by_field_name("type")?,
            "variable_declarator" => node.child_by_field_name("type")?,
            _ => return None,
        };
        let mut cursor = node.walk();
        let declared = node
            .children_by_field_name("declarator", &mut cursor)
            .any(|declarator| declares(Some(declarator)))
            || declares(node.child_by_field_name("name"))
            || declares(node.child_by_field_name("pattern"))
            || {
                let mut inner = node.walk();
                let found = node
                    .named_children(&mut inner)
                    .filter(|child| child.kind() == "variable_declarator")
                    .any(|declarator| {
                        declares(
                            declarator
                                .child_by_field_name("name")
                                .or_else(|| declarator.named_child(0)),
                        )
                    });
                found
            };
        if !declared {
            return None;
        }
        let kind = if kind.kind() == "type_annotation" {
            kind.named_child(0)?
        } else {
            kind
        };
        let segments = self.segments(kind);
        (!segments.is_empty()
            && segments
                .iter()
                .all(|segment| segment != "var" && segment != "auto"))
        .then_some(segments)
    }
}
