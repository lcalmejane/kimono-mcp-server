//! Definitions of a file (`code-graph/1#/$defs/symbol`), from its tree-sitter tree.
//!
//! Function and method bodies are not entered: local bindings and nested helpers are not symbols.

use super::references::node_text;
use super::text::Lines;
use super::tree::{Parents, MAX_DEPTH};
use super::{Range, Symbol};
use tree_sitter::{Node, Tree};

const SIGNATURE_LIMIT: usize = 200;

/// Children skipped when looking for the first line of a definition.
const DECORATIONS: &[&str] = &[
    "decorator",
    "annotation",
    "marker_annotation",
    "attribute_list",
    "attribute_item",
    "comment",
    "line_comment",
    "block_comment",
];

/// Children that hold the body of a callable (end of its signature).
const BODIES: &[&str] = &[
    "block",
    "statement_block",
    "compound_statement",
    "body_statement",
    "arrow_expression_clause",
    "function_body",
    "constructor_body",
];

struct Def<'t> {
    name: String,
    kind: &'static str,
    node: Node<'t>,
    /// Qualifier segments between the enclosing scope and the name (`Engine::run`, Go receivers).
    qualifier: Vec<String>,
    container: bool,
    signature: bool,
    /// Start byte of an outer wrapper (`export`), when it opens the definition.
    outer: Option<Node<'t>>,
}

struct Extractor<'s> {
    grammar: &'s str,
    text: &'s str,
    lines: Lines,
    parents: Parents<'s>,
    /// Open calls of `visit`.
    depth: usize,
    out: Vec<Symbol>,
}

pub fn extract(grammar: &str, tree: &Tree, text: &str) -> Vec<Symbol> {
    let root = tree.root_node();
    let mut extractor = Extractor {
        grammar,
        text,
        lines: Lines::new(text),
        parents: Parents::new(root),
        depth: 0,
        out: Vec::new(),
    };
    match grammar {
        "html" | "css" | "gomod-orchard" | "embedded-template" => {}
        "md" => extractor.headings(root),
        "json" | "json5-orchard" | "yaml" | "toml-ng" | "ini" | "properties" => {
            extractor.data(root)
        }
        _ => extractor.children(root, &[], None),
    }
    extractor.out
}

fn family(grammar: &str) -> &str {
    match grammar {
        "typescript.typescript" | "typescript.tsx" | "javascript" => "js",
        "c" | "cpp" | "cuda" | "arduino" => "c",
        "php.php" => "php",
        other => other,
    }
}

impl<'s> Extractor<'s> {
    fn text_of(&self, node: Node) -> &'s str {
        node_text(node, self.text)
    }

    fn field_text(&self, node: Node, field: &str) -> Option<String> {
        node.child_by_field_name(field)
            .map(|child| self.text_of(child).to_owned())
    }

    fn children(&mut self, node: Node, scope: &[String], container_kind: Option<&str>) {
        let mut cursor = node.walk();
        let children: Vec<Node> = node.named_children(&mut cursor).collect();
        if family(self.grammar) == "php" {
            return self.php_children(&children, scope, container_kind);
        }
        for child in children {
            self.visit(child, scope, container_kind, None);
        }
    }

    fn visit<'t>(
        &mut self,
        node: Node<'t>,
        scope: &[String],
        container_kind: Option<&str>,
        outer: Option<Node<'t>>,
    ) {
        if self.depth == MAX_DEPTH {
            return;
        }
        self.depth += 1;
        let defs = self.classify(node, container_kind, outer);
        match defs {
            Classified::Defs(defs) => {
                for def in defs {
                    let mut chain: Vec<String> = scope.to_vec();
                    chain.extend(def.qualifier.iter().cloned());
                    self.push(&def, &chain);
                    if def.container {
                        chain.push(def.name.clone());
                        self.children(def.node, &chain, Some(def.kind));
                    }
                }
            }
            Classified::Scope(inner, name) => {
                let mut chain = scope.to_vec();
                chain.extend(name);
                self.children(inner, &chain, Some("impl"));
            }
            Classified::Wrapper(inner) => {
                for child in inner {
                    self.visit(child, scope, container_kind, outer.or(Some(node)));
                }
            }
            Classified::Descend => self.children(node, scope, container_kind),
            Classified::Skip => {}
        }
        self.depth -= 1;
    }

    fn push(&mut self, def: &Def, chain: &[String]) {
        let start_node = def.outer.unwrap_or(def.node);
        let start_byte = first_start(start_node);
        let start = self.lines.at(start_byte) + 1;
        let end = last_line(def.node).max(start);
        let signature = def
            .signature
            .then(|| self.signature(def.node, start_byte))
            .flatten();
        self.out.push(Symbol {
            name: def.name.clone(),
            kind: def.kind.into(),
            range: Range { start, end },
            parent: (!chain.is_empty()).then(|| chain.join(".")),
            signature,
            span: (start_byte, def.node.end_byte()),
        });
    }

    fn signature(&self, node: Node, start: usize) -> Option<String> {
        let mut cursor = node.walk();
        let body = node
            .child_by_field_name("body")
            .filter(|body| {
                BODIES.contains(&body.kind())
                    || body.kind().ends_with("block")
                    || body.kind().ends_with("body")
            })
            .or_else(|| {
                node.children(&mut cursor)
                    .find(|child| BODIES.contains(&child.kind()))
            })
            .or_else(|| {
                node.child_by_field_name("value")
                    .filter(|_| node.kind() == "preproc_function_def")
            });
        let end = match body {
            Some(body) => body.start_byte(),
            None => node.end_byte(),
        };
        let mut header = self.text[start..end.max(start)].trim_end();
        for suffix in [";", "{", "=>", ":", "="] {
            if let Some(rest) = header.strip_suffix(suffix) {
                header = rest.trim_end();
                break;
            }
        }
        let collapsed = header.split_whitespace().collect::<Vec<_>>().join(" ");
        if collapsed.is_empty() {
            return None;
        }
        Some(collapsed.chars().take(SIGNATURE_LIMIT).collect())
    }

    fn def<'t>(&self, node: Node<'t>, name: impl Into<String>, kind: &'static str) -> Def<'t> {
        Def {
            name: name.into(),
            kind,
            node,
            qualifier: Vec::new(),
            container: matches!(
                kind,
                "class" | "struct" | "interface" | "trait" | "enum" | "module" | "namespace"
            ),
            signature: matches!(kind, "function" | "method" | "constructor"),
            outer: None,
        }
    }

    fn classify<'t>(
        &self,
        node: Node<'t>,
        container_kind: Option<&str>,
        outer: Option<Node<'t>>,
    ) -> Classified<'t> {
        let mut result = match family(self.grammar) {
            "js" => self.js(node, container_kind),
            "python" => self.python(node, container_kind),
            "rust" => self.rust(node, container_kind),
            "go" => self.go(node),
            "c" => self.c(node, container_kind),
            "c-sharp" => self.csharp(node),
            "java" => self.java(node),
            "php" => self.php(node, container_kind),
            "ruby" => self.ruby(node, container_kind),
            _ => self.generic(node, container_kind),
        };
        if let (Classified::Defs(defs), Some(outer)) = (&mut result, outer) {
            for def in defs {
                def.outer = Some(outer);
            }
        }
        result
    }

    fn one<'t>(&self, node: Node<'t>, kind: &'static str) -> Classified<'t> {
        match self.field_text(node, "name") {
            Some(name) if !name.is_empty() => Classified::Defs(vec![self.def(node, name, kind)]),
            _ => Classified::Descend,
        }
    }

    // JavaScript, TypeScript, TSX.
    fn js<'t>(&self, node: Node<'t>, container_kind: Option<&str>) -> Classified<'t> {
        match node.kind() {
            "function_declaration" | "generator_function_declaration" | "function_signature" => {
                self.one(node, "function")
            }
            "class_declaration" | "abstract_class_declaration" => self.one(node, "class"),
            "interface_declaration" => self.one(node, "interface"),
            "type_alias_declaration" => self.one(node, "type_alias"),
            "enum_declaration" => self.one(node, "enum"),
            "internal_module" | "module" => self.one(node, "namespace"),
            "method_definition" | "method_signature" | "abstract_method_signature" => {
                let name = self.field_text(node, "name").unwrap_or_default();
                let kind = if name == "constructor" {
                    "constructor"
                } else {
                    "method"
                };
                self.one(node, kind)
            }
            "public_field_definition" | "field_definition" | "property_signature" => {
                let name = node
                    .child_by_field_name("name")
                    .or_else(|| node.child_by_field_name("property"));
                match name {
                    Some(name) => {
                        Classified::Defs(vec![self.def(node, self.text_of(name), "property")])
                    }
                    None => Classified::Skip,
                }
            }
            "property_identifier" if container_kind == Some("enum") => {
                Classified::Defs(vec![self.def(node, self.text_of(node), "enum_member")])
            }
            "enum_assignment" => self.one(node, "enum_member"),
            "export_statement" => {
                let mut cursor = node.walk();
                let inner: Vec<Node> = match node.child_by_field_name("declaration") {
                    Some(declaration) => vec![declaration],
                    None => node
                        .named_children(&mut cursor)
                        .filter(|child| child.kind() != "comment")
                        .collect(),
                };
                Classified::Wrapper(inner)
            }
            "lexical_declaration" | "variable_declaration" => {
                if !matches!(
                    self.parents.of(node).map(|parent| parent.kind()),
                    Some("program" | "export_statement" | "statement_block")
                ) {
                    return Classified::Skip;
                }
                let constant = self.text_of(node).trim_start().starts_with("const");
                let mut cursor = node.walk();
                let declarators: Vec<Node> = node
                    .named_children(&mut cursor)
                    .filter(|child| child.kind() == "variable_declarator")
                    .collect();
                let single = declarators.len() == 1;
                let defs = declarators
                    .into_iter()
                    .filter_map(|declarator| {
                        let name = declarator
                            .child_by_field_name("name")
                            .filter(|name| name.kind() == "identifier")?;
                        let function =
                            declarator
                                .child_by_field_name("value")
                                .is_some_and(|value| {
                                    matches!(
                                        value.kind(),
                                        "arrow_function"
                                            | "function_expression"
                                            | "function"
                                            | "generator_function"
                                    )
                                });
                        let kind = if function {
                            "function"
                        } else if constant {
                            "constant"
                        } else {
                            "variable"
                        };
                        let mut def = self.def(
                            if single { node } else { declarator },
                            self.text_of(name),
                            kind,
                        );
                        if function {
                            def.signature = true;
                        }
                        Some(def)
                    })
                    .collect();
                Classified::Defs(defs)
            }
            "class_body" | "interface_body" | "object_type" | "enum_body" | "statement_block"
            | "program" => Classified::Descend,
            "expression_statement" | "ambient_declaration" => Classified::Descend,
            _ => Classified::Skip,
        }
    }

    // Python.
    fn python<'t>(&self, node: Node<'t>, container_kind: Option<&str>) -> Classified<'t> {
        let in_class = container_kind == Some("class");
        match node.kind() {
            "function_definition" => {
                let name = self.field_text(node, "name").unwrap_or_default();
                let kind = if !in_class {
                    "function"
                } else if name == "__init__" {
                    "constructor"
                } else {
                    "method"
                };
                self.one(node, kind)
            }
            "class_definition" => self.one(node, "class"),
            "decorated_definition" => match node.child_by_field_name("definition") {
                Some(definition) => Classified::Wrapper(vec![definition]),
                None => Classified::Skip,
            },
            "block" => Classified::Descend,
            "expression_statement" => {
                let Some(assignment) = node
                    .named_child(0)
                    .filter(|child| child.kind() == "assignment")
                else {
                    return Classified::Skip;
                };
                let Some(left) = assignment
                    .child_by_field_name("left")
                    .filter(|left| left.kind() == "identifier")
                else {
                    return Classified::Skip;
                };
                let name = self.text_of(left);
                let upper = name.chars().any(|value| value.is_ascii_uppercase())
                    && name.chars().all(|value| {
                        value.is_ascii_uppercase() || value.is_ascii_digit() || value == '_'
                    });
                let kind = match (upper, in_class) {
                    (true, _) => "constant",
                    (false, true) => "field",
                    (false, false) => "variable",
                };
                Classified::Defs(vec![self.def(node, name, kind)])
            }
            "if_statement" | "try_statement" => Classified::Skip,
            _ => Classified::Skip,
        }
    }

    // Rust.
    fn rust<'t>(&self, node: Node<'t>, container_kind: Option<&str>) -> Classified<'t> {
        match node.kind() {
            "function_item" => {
                let kind = if matches!(container_kind, Some("impl" | "trait")) {
                    "method"
                } else {
                    "function"
                };
                self.one(node, kind)
            }
            "function_signature_item" => self.one(node, "method"),
            "struct_item" | "union_item" => self.one(node, "struct"),
            "enum_item" => self.one(node, "enum"),
            "enum_variant" => self.one(node, "enum_member"),
            "field_declaration" => self.one(node, "field"),
            "trait_item" => self.one(node, "trait"),
            "mod_item" if node.child_by_field_name("body").is_some() => self.one(node, "module"),
            "const_item" | "static_item" => self.one(node, "constant"),
            "type_item" => self.one(node, "type_alias"),
            "macro_definition" => {
                let mut def = match self.field_text(node, "name") {
                    Some(name) => self.def(node, name, "macro"),
                    None => return Classified::Skip,
                };
                def.signature = false;
                Classified::Defs(vec![def])
            }
            "impl_item" => {
                let name = node
                    .child_by_field_name("type")
                    .map(|kind| self.type_name(kind));
                match node.child_by_field_name("body") {
                    Some(body) => Classified::Scope(body, name.into_iter().collect()),
                    None => Classified::Skip,
                }
            }
            "declaration_list" | "field_declaration_list" | "enum_variant_list" => {
                Classified::Descend
            }
            _ => Classified::Skip,
        }
    }

    /// Base name of a type (`Foo<T>` → `Foo`, `a::Foo` → `Foo`, `*Foo` → `Foo`).
    fn type_name(&self, mut node: Node) -> String {
        while matches!(
            node.kind(),
            "generic_type"
                | "pointer_type"
                | "reference_type"
                | "scoped_type_identifier"
                | "qualified_type"
        ) {
            let inner = node
                .child_by_field_name("type")
                .or_else(|| node.child_by_field_name("name"))
                .or_else(|| node.named_child(node.named_child_count().saturating_sub(1) as u32));
            match inner {
                Some(inner) if inner.id() != node.id() => node = inner,
                _ => return self.text_of(node).to_owned(),
            }
        }
        self.text_of(node).trim_start_matches(['*', '&']).to_owned()
    }

    // Go.
    fn go<'t>(&self, node: Node<'t>) -> Classified<'t> {
        match node.kind() {
            "function_declaration" => self.one(node, "function"),
            "method_declaration" => {
                let Some(name) = self.field_text(node, "name") else {
                    return Classified::Skip;
                };
                let receiver = node.child_by_field_name("receiver").and_then(|receiver| {
                    let mut cursor = receiver.walk();
                    let parameter = receiver
                        .named_children(&mut cursor)
                        .find(|child| child.kind() == "parameter_declaration")?;
                    parameter
                        .child_by_field_name("type")
                        .map(|kind| self.type_name(kind))
                });
                let mut def = self.def(node, name, "method");
                def.qualifier = receiver.into_iter().collect();
                Classified::Defs(vec![def])
            }
            "type_declaration" => {
                let mut cursor = node.walk();
                let specs: Vec<Node> = node.named_children(&mut cursor).collect();
                let single = specs.len() == 1;
                let defs = specs
                    .into_iter()
                    .filter_map(|spec| {
                        let name = self.field_text(spec, "name")?;
                        let kind = match (
                            spec.kind(),
                            spec.child_by_field_name("type").map(|kind| kind.kind()),
                        ) {
                            ("type_spec", Some("struct_type")) => "struct",
                            ("type_spec", Some("interface_type")) => "interface",
                            _ => "type_alias",
                        };
                        let mut def = self.def(if single { node } else { spec }, name, kind);
                        if def.container {
                            def.node = spec.child_by_field_name("type").unwrap_or(spec);
                            def.outer = Some(if single { node } else { spec });
                        }
                        Some(def)
                    })
                    .collect();
                Classified::Defs(defs)
            }
            "field_declaration_list" | "struct_type" | "interface_type" => Classified::Descend,
            "field_declaration" => {
                let mut cursor = node.walk();
                let names: Vec<Node> = node.children_by_field_name("name", &mut cursor).collect();
                Classified::Defs(
                    names
                        .into_iter()
                        .map(|name| self.def(node, self.text_of(name), "field"))
                        .collect(),
                )
            }
            "method_elem" | "method_spec" => self.one(node, "method"),
            "const_declaration" | "var_declaration" => {
                if self
                    .parents
                    .of(node)
                    .is_none_or(|parent| parent.kind() != "source_file")
                {
                    return Classified::Skip;
                }
                let kind = if node.kind() == "const_declaration" {
                    "constant"
                } else {
                    "variable"
                };
                let mut specs = Vec::new();
                collect_kind(node, &["const_spec", "var_spec"], &mut specs);
                let mut defs = Vec::new();
                for spec in specs {
                    let mut cursor = spec.walk();
                    for name in spec.children_by_field_name("name", &mut cursor) {
                        defs.push(self.def(spec, self.text_of(name), kind));
                    }
                }
                Classified::Defs(defs)
            }
            _ => Classified::Skip,
        }
    }

    // C, C++.
    fn c<'t>(&self, node: Node<'t>, container_kind: Option<&str>) -> Classified<'t> {
        let in_class = matches!(container_kind, Some("class" | "struct"));
        match node.kind() {
            "function_definition" => {
                let Some(declarator) = function_declarator(node) else {
                    return Classified::Skip;
                };
                let Some((name, qualifier)) = self.declarator_name(declarator) else {
                    return Classified::Skip;
                };
                let class_name = qualifier.last().cloned();
                let kind = if class_name.as_deref() == Some(name.as_str())
                    || (in_class
                        && container_kind.is_some()
                        && self.enclosing_class_name(node).as_deref() == Some(&name))
                {
                    "constructor"
                } else if in_class || !qualifier.is_empty() {
                    "method"
                } else {
                    "function"
                };
                let mut def = self.def(node, name, kind);
                def.qualifier = qualifier;
                Classified::Defs(vec![def])
            }
            "declaration" | "field_declaration" => {
                let file_scope = matches!(
                    self.parents.of(node).map(|parent| parent.kind()),
                    Some(
                        "translation_unit"
                            | "declaration_list"
                            | "preproc_ifdef"
                            | "preproc_if"
                            | "preproc_else"
                            | "preproc_elif"
                            | "linkage_specification"
                            | "field_declaration_list"
                            | "template_declaration"
                    )
                );
                if !file_scope {
                    return Classified::Skip;
                }
                let mut defs = Vec::new();
                // `struct point { … } p;`: the specifier is a definition of its own.
                let specifier = node.child_by_field_name("type").filter(|kind| {
                    matches!(
                        kind.kind(),
                        "struct_specifier"
                            | "class_specifier"
                            | "union_specifier"
                            | "enum_specifier"
                    ) && kind.child_by_field_name("body").is_some()
                });
                let mut cursor = node.walk();
                let declarators: Vec<Node> = node
                    .children_by_field_name("declarator", &mut cursor)
                    .collect();
                let constant = self.c_const(node);
                for declarator in &declarators {
                    if let Some(function) = find_function_declarator(*declarator) {
                        if let Some((name, qualifier)) = self.declarator_name(function) {
                            let kind = if in_class {
                                if self.enclosing_class_name(node).as_deref() == Some(&name) {
                                    "constructor"
                                } else {
                                    "method"
                                }
                            } else {
                                "function"
                            };
                            let mut def = self.def(node, name, kind);
                            def.qualifier = qualifier;
                            defs.push(def);
                        }
                        continue;
                    }
                    let Some(name) = self.variable_name(*declarator) else {
                        continue;
                    };
                    let pointer = is_mutable_pointer(*declarator);
                    let kind = if in_class {
                        if constant && !pointer {
                            "constant"
                        } else {
                            "field"
                        }
                    } else if constant && !pointer {
                        "constant"
                    } else {
                        "variable"
                    };
                    defs.push(self.def(
                        if declarators.len() == 1 {
                            node
                        } else {
                            *declarator
                        },
                        name,
                        kind,
                    ));
                }
                match specifier {
                    Some(specifier) if defs.is_empty() => Classified::Wrapper(vec![specifier]),
                    Some(specifier) => {
                        if let Classified::Defs(mut inner) = self.c(specifier, container_kind) {
                            inner.extend(defs);
                            return Classified::Defs(inner);
                        }
                        Classified::Defs(defs)
                    }
                    None => Classified::Defs(defs),
                }
            }
            "class_specifier" | "struct_specifier" | "union_specifier"
                if node.child_by_field_name("body").is_some() =>
            {
                let kind = if node.kind() == "class_specifier" {
                    "class"
                } else {
                    "struct"
                };
                match node.child_by_field_name("name") {
                    Some(name) => Classified::Defs(vec![self.def(node, self.text_of(name), kind)]),
                    None => Classified::Skip,
                }
            }
            "enum_specifier" if node.child_by_field_name("body").is_some() => {
                self.one(node, "enum")
            }
            "enumerator" => self.one(node, "enum_member"),
            "namespace_definition" => match node.child_by_field_name("name") {
                Some(name) => {
                    Classified::Defs(vec![self.def(node, self.text_of(name), "namespace")])
                }
                None => match node.child_by_field_name("body") {
                    Some(body) => Classified::Scope(body, Vec::new()),
                    None => Classified::Skip,
                },
            },
            "preproc_def" => {
                let mut def = match self.field_text(node, "name") {
                    Some(name) => self.def(node, name, "macro"),
                    None => return Classified::Skip,
                };
                def.signature = false;
                Classified::Defs(vec![def])
            }
            "preproc_function_def" => {
                let mut def = match self.field_text(node, "name") {
                    Some(name) => self.def(node, name, "macro"),
                    None => return Classified::Skip,
                };
                def.signature = true;
                Classified::Defs(vec![def])
            }
            "type_definition" => {
                let mut cursor = node.walk();
                let names: Vec<String> = node
                    .children_by_field_name("declarator", &mut cursor)
                    .filter_map(|declarator| self.variable_name(declarator))
                    .collect();
                Classified::Defs(
                    names
                        .into_iter()
                        .map(|name| self.def(node, name, "type_alias"))
                        .collect(),
                )
            }
            "alias_declaration" => self.one(node, "type_alias"),
            "translation_unit"
            | "declaration_list"
            | "field_declaration_list"
            | "enumerator_list"
            | "preproc_ifdef"
            | "preproc_if"
            | "preproc_else"
            | "preproc_elif"
            | "linkage_specification"
            | "template_declaration"
            | "access_specifier" => Classified::Descend,
            _ => Classified::Skip,
        }
    }

    fn enclosing_class_name(&self, node: Node) -> Option<String> {
        let mut current = self.parents.of(node);
        while let Some(ancestor) = current {
            if matches!(ancestor.kind(), "class_specifier" | "struct_specifier") {
                return self.field_text(ancestor, "name");
            }
            current = self.parents.of(ancestor);
        }
        None
    }

    fn c_const(&self, node: Node) -> bool {
        let mut cursor = node.walk();
        let qualified = node.children(&mut cursor).any(|child| {
            matches!(child.kind(), "type_qualifier" | "constexpr")
                && matches!(self.text_of(child), "const" | "constexpr")
        });
        qualified
    }

    /// Name and qualifier segments of a function declarator.
    fn declarator_name(&self, function: Node) -> Option<(String, Vec<String>)> {
        let declarator = function.child_by_field_name("declarator")?;
        match declarator.kind() {
            "qualified_identifier" => {
                let mut qualifier = Vec::new();
                let mut current = declarator;
                while current.kind() == "qualified_identifier" {
                    if let Some(scope) = current.child_by_field_name("scope") {
                        qualifier.push(self.text_of(scope).to_owned());
                    }
                    current = current.child_by_field_name("name")?;
                }
                Some((self.text_of(current).to_owned(), qualifier))
            }
            _ => Some((self.text_of(declarator).to_owned(), Vec::new())),
        }
    }

    fn variable_name(&self, mut declarator: Node) -> Option<String> {
        while !matches!(
            declarator.kind(),
            "identifier" | "field_identifier" | "type_identifier" | "primitive_type"
        ) {
            declarator = declarator.child_by_field_name("declarator")?;
        }
        Some(self.text_of(declarator).to_owned())
    }

    // C#.
    fn csharp<'t>(&self, node: Node<'t>) -> Classified<'t> {
        match node.kind() {
            "namespace_declaration" | "file_scoped_namespace_declaration" => {
                self.one(node, "namespace")
            }
            "class_declaration" | "record_declaration" => self.one(node, "class"),
            "struct_declaration" | "record_struct_declaration" => self.one(node, "struct"),
            "interface_declaration" => self.one(node, "interface"),
            "enum_declaration" => self.one(node, "enum"),
            "enum_member_declaration" => self.one(node, "enum_member"),
            "method_declaration" => self.one(node, "method"),
            "constructor_declaration" => self.one(node, "constructor"),
            "property_declaration" => self.one(node, "property"),
            "field_declaration" => {
                let mut cursor = node.walk();
                let constant = node.children(&mut cursor).any(|child| {
                    child.kind() == "modifier"
                        && matches!(self.text_of(child), "const" | "readonly")
                });
                let mut declarators = Vec::new();
                collect_kind(node, &["variable_declarator"], &mut declarators);
                let defs = declarators
                    .into_iter()
                    .filter_map(|declarator| {
                        let name = declarator
                            .child_by_field_name("name")
                            .or_else(|| declarator.named_child(0))
                            .map(|name| self.text_of(name).to_owned())?;
                        Some(self.def(node, name, if constant { "constant" } else { "field" }))
                    })
                    .collect();
                Classified::Defs(defs)
            }
            "compilation_unit" | "declaration_list" | "enum_member_declaration_list" => {
                Classified::Descend
            }
            _ => Classified::Skip,
        }
    }

    // Java.
    fn java<'t>(&self, node: Node<'t>) -> Classified<'t> {
        match node.kind() {
            "class_declaration" | "record_declaration" => self.one(node, "class"),
            "interface_declaration" | "annotation_type_declaration" => self.one(node, "interface"),
            "enum_declaration" => self.one(node, "enum"),
            "enum_constant" => self.one(node, "enum_member"),
            "method_declaration" => self.one(node, "method"),
            "constructor_declaration" | "compact_constructor_declaration" => {
                self.one(node, "constructor")
            }
            "field_declaration" | "constant_declaration" => {
                let constant = node.kind() == "constant_declaration" || {
                    let mut cursor = node.walk();
                    let found = node.children(&mut cursor).any(|child| {
                        child.kind() == "modifiers" && {
                            let mut inner = child.walk();
                            let found = child
                                .children(&mut inner)
                                .any(|modifier| modifier.kind() == "final");
                            found
                        }
                    });
                    found
                };
                let mut cursor = node.walk();
                let declarators: Vec<Node> = node
                    .children_by_field_name("declarator", &mut cursor)
                    .collect();
                let defs = declarators
                    .into_iter()
                    .filter_map(|declarator| {
                        let name = self.field_text(declarator, "name")?;
                        Some(self.def(node, name, if constant { "constant" } else { "field" }))
                    })
                    .collect();
                Classified::Defs(defs)
            }
            "program"
            | "class_body"
            | "interface_body"
            | "enum_body"
            | "enum_body_declarations"
            | "record_body"
            | "annotation_type_body" => Classified::Descend,
            _ => Classified::Skip,
        }
    }

    // PHP: `namespace X;` scopes the following statements.
    fn php_children(&mut self, children: &[Node], scope: &[String], container_kind: Option<&str>) {
        let mut current: Vec<String> = scope.to_vec();
        for (index, child) in children.iter().enumerate() {
            if child.kind() == "namespace_definition" && child.child_by_field_name("body").is_none()
            {
                let Some(name) = self.field_text(*child, "name") else {
                    continue;
                };
                let last = children[index + 1..]
                    .iter()
                    .take_while(|sibling| sibling.kind() != "namespace_definition")
                    .filter(|sibling| sibling.kind() != "comment")
                    .last()
                    .copied()
                    .unwrap_or(*child);
                let start_byte = first_start(*child);
                self.out.push(Symbol {
                    name: name.clone(),
                    kind: "namespace".into(),
                    range: Range {
                        start: self.lines.at(start_byte) + 1,
                        end: last_line(last),
                    },
                    parent: (!scope.is_empty()).then(|| scope.join(".")),
                    signature: None,
                    span: (start_byte, last.end_byte()),
                });
                current = scope.to_vec();
                current.push(name);
                continue;
            }
            self.visit(*child, &current, container_kind, None);
        }
    }

    fn php<'t>(&self, node: Node<'t>, container_kind: Option<&str>) -> Classified<'t> {
        match node.kind() {
            "namespace_definition" => self.one(node, "namespace"),
            "class_declaration" => self.one(node, "class"),
            "interface_declaration" => self.one(node, "interface"),
            "trait_declaration" => self.one(node, "trait"),
            "enum_declaration" => self.one(node, "enum"),
            "enum_case" => self.one(node, "enum_member"),
            "function_definition" => self.one(node, "function"),
            "method_declaration" => {
                let name = self.field_text(node, "name").unwrap_or_default();
                self.one(
                    node,
                    if name == "__construct" {
                        "constructor"
                    } else {
                        "method"
                    },
                )
            }
            "property_declaration" => {
                let mut elements = Vec::new();
                collect_kind(node, &["property_element"], &mut elements);
                let defs = elements
                    .into_iter()
                    .filter_map(|element| {
                        let mut names = Vec::new();
                        collect_kind(element, &["variable_name"], &mut names);
                        let name = self
                            .text_of(*names.first()?)
                            .trim_start_matches('$')
                            .to_owned();
                        Some(self.def(node, name, "property"))
                    })
                    .collect();
                Classified::Defs(defs)
            }
            "const_declaration" => {
                let mut elements = Vec::new();
                collect_kind(node, &["const_element"], &mut elements);
                let defs = elements
                    .into_iter()
                    .filter_map(|element| {
                        let mut cursor = element.walk();
                        let name = element
                            .named_children(&mut cursor)
                            .find(|child| child.kind() == "name")?;
                        Some(self.def(node, self.text_of(name), "constant"))
                    })
                    .collect();
                Classified::Defs(defs)
            }
            "expression_statement"
                if container_kind.is_none() || container_kind == Some("namespace") =>
            {
                let Some(assignment) = node
                    .named_child(0)
                    .filter(|child| child.kind() == "assignment_expression")
                else {
                    return Classified::Skip;
                };
                let Some(left) = assignment
                    .child_by_field_name("left")
                    .filter(|left| left.kind() == "variable_name")
                else {
                    return Classified::Skip;
                };
                let name = self.text_of(left).trim_start_matches('$').to_owned();
                Classified::Defs(vec![self.def(node, name, "variable")])
            }
            "program" | "compound_statement" | "declaration_list" | "enum_declaration_list" => {
                Classified::Descend
            }
            _ => Classified::Skip,
        }
    }

    // Ruby.
    fn ruby<'t>(&self, node: Node<'t>, container_kind: Option<&str>) -> Classified<'t> {
        let in_type = matches!(container_kind, Some("class" | "module"));
        match node.kind() {
            "class" | "module" => {
                let Some(name) = node.child_by_field_name("name") else {
                    return Classified::Skip;
                };
                let (name, qualifier) = self.ruby_constant(name);
                let mut def = self.def(
                    node,
                    name,
                    if node.kind() == "class" {
                        "class"
                    } else {
                        "module"
                    },
                );
                def.qualifier = qualifier;
                Classified::Defs(vec![def])
            }
            "method" => self.one(node, if in_type { "method" } else { "function" }),
            "singleton_method" => self.one(node, "method"),
            "assignment" => {
                let Some(left) = node.child_by_field_name("left") else {
                    return Classified::Skip;
                };
                match left.kind() {
                    "constant" => {
                        Classified::Defs(vec![self.def(node, self.text_of(left), "constant")])
                    }
                    "identifier" if container_kind.is_none() => {
                        Classified::Defs(vec![self.def(node, self.text_of(left), "variable")])
                    }
                    _ => Classified::Skip,
                }
            }
            "program" | "body_statement" => Classified::Descend,
            _ => Classified::Skip,
        }
    }

    fn ruby_constant(&self, node: Node) -> (String, Vec<String>) {
        if node.kind() == "scope_resolution" {
            let name = self.field_text(node, "name").unwrap_or_default();
            let qualifier = node
                .child_by_field_name("scope")
                .map(|scope| self.text_of(scope).split("::").map(str::to_owned).collect())
                .unwrap_or_default();
            return (name, qualifier);
        }
        (self.text_of(node).to_owned(), Vec::new())
    }

    /// Other grammars: definition node types with a `name` field.
    fn generic<'t>(&self, node: Node<'t>, container_kind: Option<&str>) -> Classified<'t> {
        let kind = node.kind();
        let mapped = if kind.contains("class") {
            "class"
        } else if kind.contains("struct") {
            "struct"
        } else if kind.contains("interface") || kind.contains("protocol") {
            "interface"
        } else if kind.contains("trait") {
            "trait"
        } else if kind.contains("enum") {
            "enum"
        } else if kind.contains("namespace") {
            "namespace"
        } else if kind.contains("module") {
            "module"
        } else if kind.contains("macro") {
            "macro"
        } else if kind.contains("method") {
            "method"
        } else if kind.contains("function") || kind.contains("func") || kind.contains("procedure") {
            if container_kind
                .is_some_and(|container| container != "namespace" && container != "module")
            {
                "method"
            } else {
                "function"
            }
        } else if kind.starts_with("type_") || kind.ends_with("_type_declaration") {
            "type_alias"
        } else {
            ""
        };
        let definition = kind.ends_with("definition")
            || kind.ends_with("declaration")
            || kind.ends_with("_item")
            || kind.ends_with("_statement")
            || super::super::grammars::is_generic_definition(kind);
        if mapped.is_empty() || !definition || kind.contains("call") || kind.contains("expression")
        {
            return if node.named_child_count() > 0 && !is_callable_kind(mapped) {
                Classified::Descend
            } else {
                Classified::Skip
            };
        }
        match node.child_by_field_name("name") {
            Some(name) => {
                let text = self.text_of(name).trim();
                if text.is_empty() || text.contains('\n') || text.len() > 200 {
                    return Classified::Skip;
                }
                let mut def = self.def(node, text, mapped);
                if mapped == "macro" {
                    def.signature = false;
                }
                Classified::Defs(vec![def])
            }
            None => Classified::Descend,
        }
    }

    // Markdown headings: the section runs to the next heading of the same or a higher level.
    fn headings(&mut self, root: Node) {
        let mut found: Vec<(usize, usize, String, usize)> = Vec::new();
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            match node.kind() {
                "atx_heading" => {
                    let mut cursor = node.walk();
                    let level = node
                        .children(&mut cursor)
                        .find_map(|child| {
                            child
                                .kind()
                                .strip_prefix("atx_h")
                                .and_then(|rest| rest.strip_suffix("_marker"))
                        })
                        .and_then(|level| level.parse().ok())
                        .unwrap_or(1);
                    let content = node
                        .child_by_field_name("heading_content")
                        .map(|content| self.text_of(content))
                        .unwrap_or("");
                    let name = content.trim().trim_end_matches('#').trim().to_owned();
                    found.push((
                        node.start_position().row + 1,
                        level,
                        name,
                        node.start_byte(),
                    ));
                    continue;
                }
                "setext_heading" => {
                    let mut cursor = node.walk();
                    let level = if node
                        .children(&mut cursor)
                        .any(|child| child.kind() == "setext_h2_underline")
                    {
                        2
                    } else {
                        1
                    };
                    let content = node
                        .child_by_field_name("heading_content")
                        .map(|content| self.text_of(content))
                        .unwrap_or("");
                    let name = content.split_whitespace().collect::<Vec<_>>().join(" ");
                    found.push((
                        node.start_position().row + 1,
                        level,
                        name,
                        node.start_byte(),
                    ));
                    continue;
                }
                _ => {}
            }
            let mut cursor = node.walk();
            let children: Vec<Node> = node.named_children(&mut cursor).collect();
            stack.extend(children.into_iter().rev());
        }
        found.sort_by_key(|heading| heading.0);
        let lines: Vec<&str> = self.text.split('\n').collect();
        let line_count = if self.text.ends_with('\n') {
            lines.len() - 1
        } else {
            lines.len()
        };
        let mut parents: Vec<(usize, String)> = Vec::new();
        for (index, (start, level, name, byte)) in found.iter().enumerate() {
            if name.is_empty() {
                continue;
            }
            let next = found[index + 1..]
                .iter()
                .find(|other| other.1 <= *level)
                .map_or(line_count + 1, |other| other.0);
            let mut end = next.saturating_sub(1).max(*start);
            while end > *start
                && lines
                    .get(end - 1)
                    .is_some_and(|line| line.trim().is_empty())
            {
                end -= 1;
            }
            while parents.last().is_some_and(|parent| parent.0 >= *level) {
                parents.pop();
            }
            let parent = (!parents.is_empty()).then(|| {
                parents
                    .iter()
                    .map(|parent| parent.1.as_str())
                    .collect::<Vec<_>>()
                    .join(".")
            });
            let end_byte = lines
                .iter()
                .take(end)
                .map(|line| line.len() + 1)
                .sum::<usize>()
                .min(self.text.len());
            self.out.push(Symbol {
                name: name.clone(),
                kind: "heading".into(),
                range: Range { start: *start, end },
                parent,
                signature: None,
                span: (*byte, end_byte),
            });
            parents.push((*level, name.clone()));
        }
    }

    // Data files: top-level keys; INI and TOML sections with their keys.
    fn data(&mut self, root: Node) {
        match self.grammar {
            "json" | "json5-orchard" => {
                let mut cursor = root.walk();
                let objects: Vec<Node> = root
                    .named_children(&mut cursor)
                    .filter(|child| child.kind() == "object")
                    .collect();
                for object in objects {
                    let mut cursor = object.walk();
                    let pairs: Vec<Node> = object
                        .named_children(&mut cursor)
                        .filter(|child| child.kind() == "pair")
                        .collect();
                    for pair in pairs {
                        if let Some(key) = pair.child_by_field_name("key") {
                            let name = super::text::unquote(self.text_of(key));
                            self.key(pair, name, "key", &[]);
                        }
                    }
                }
            }
            "yaml" => {
                let mut mappings = Vec::new();
                let mut stack = vec![root];
                while let Some(node) = stack.pop() {
                    match node.kind() {
                        "block_mapping" | "flow_mapping" => {
                            mappings.push(node);
                            continue;
                        }
                        "stream" | "document" | "block_node" | "flow_node" => {
                            let mut cursor = node.walk();
                            let children: Vec<Node> = node.named_children(&mut cursor).collect();
                            stack.extend(children.into_iter().rev());
                        }
                        _ => {}
                    }
                }
                for mapping in mappings {
                    let mut cursor = mapping.walk();
                    let pairs: Vec<Node> = mapping
                        .named_children(&mut cursor)
                        .filter(|child| matches!(child.kind(), "block_mapping_pair" | "flow_pair"))
                        .collect();
                    for pair in pairs {
                        if let Some(key) = pair.child_by_field_name("key") {
                            let name = super::text::unquote(self.text_of(key));
                            self.key(pair, name, "key", &[]);
                        }
                    }
                }
            }
            "toml-ng" => {
                let mut cursor = root.walk();
                let children: Vec<Node> = root.named_children(&mut cursor).collect();
                for child in children {
                    match child.kind() {
                        "pair" => {
                            if let Some(key) = child.named_child(0) {
                                self.key(
                                    child,
                                    super::text::unquote(self.text_of(key)),
                                    "key",
                                    &[],
                                );
                            }
                        }
                        "table" | "table_array_element" => {
                            let mut inner = child.walk();
                            let named: Vec<Node> = child.named_children(&mut inner).collect();
                            let Some(name) = named
                                .first()
                                .map(|key| super::text::unquote(self.text_of(*key)))
                            else {
                                continue;
                            };
                            self.key(child, name.clone(), "section", &[]);
                            for pair in named.iter().filter(|node| node.kind() == "pair") {
                                if let Some(key) = pair.named_child(0) {
                                    self.key(
                                        *pair,
                                        super::text::unquote(self.text_of(key)),
                                        "key",
                                        std::slice::from_ref(&name),
                                    );
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "ini" => {
                let mut stack = vec![(root, None::<String>)];
                while let Some((node, section)) = stack.pop() {
                    let mut cursor = node.walk();
                    let children: Vec<Node> = node.named_children(&mut cursor).collect();
                    for child in children.into_iter().rev() {
                        match child.kind() {
                            "section" => {
                                let mut inner = child.walk();
                                let name = child
                                    .named_children(&mut inner)
                                    .find(|part| part.kind() == "section_name")
                                    .map(|part| {
                                        self.text_of(part)
                                            .trim()
                                            .trim_start_matches('[')
                                            .trim_end_matches(']')
                                            .trim()
                                            .to_owned()
                                    });
                                if let Some(name) = name {
                                    stack.push((child, Some(name)));
                                }
                            }
                            "setting" => {
                                let mut inner = child.walk();
                                let name = child
                                    .named_children(&mut inner)
                                    .find(|part| part.kind() == "setting_name")
                                    .map(|part| self.text_of(part).trim().to_owned());
                                if let Some(name) = name {
                                    let parent: Vec<String> = section.iter().cloned().collect();
                                    self.key(child, name, "key", &parent);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                // Sections themselves, with the section header as their first line.
                let mut cursor = root.walk();
                let sections: Vec<Node> = root
                    .named_children(&mut cursor)
                    .filter(|child| child.kind() == "section")
                    .collect();
                for section in sections {
                    let mut inner = section.walk();
                    let found = section
                        .named_children(&mut inner)
                        .find(|part| part.kind() == "section_name");
                    if let Some(name) = found {
                        let name = self
                            .text_of(name)
                            .trim()
                            .trim_start_matches('[')
                            .trim_end_matches(']')
                            .trim()
                            .to_owned();
                        self.key(section, name, "section", &[]);
                    }
                }
            }
            "properties" => {
                let mut cursor = root.walk();
                let properties: Vec<Node> = root
                    .named_children(&mut cursor)
                    .filter(|child| child.kind() == "property")
                    .collect();
                for property in properties {
                    let mut inner = property.walk();
                    let found = property
                        .named_children(&mut inner)
                        .find(|part| part.kind() == "key");
                    if let Some(key) = found {
                        self.key(property, self.text_of(key).trim().to_owned(), "key", &[]);
                    }
                }
            }
            _ => {}
        }
    }

    fn key(&mut self, node: Node, name: String, kind: &str, parent: &[String]) {
        if name.is_empty() {
            return;
        }
        let start = node.start_position().row + 1;
        self.out.push(Symbol {
            name,
            kind: kind.into(),
            range: Range {
                start,
                end: last_line(node).max(start),
            },
            parent: (!parent.is_empty()).then(|| parent.join(".")),
            signature: None,
            span: (node.start_byte(), node.end_byte()),
        });
    }
}

enum Classified<'t> {
    Defs(Vec<Def<'t>>),
    /// Not a symbol, but its children take a scope (`impl Type { … }`).
    Scope(Node<'t>, Vec<String>),
    /// Transparent wrapper whose definitions start at the wrapper (`export`).
    Wrapper(Vec<Node<'t>>),
    Descend,
    Skip,
}

fn is_callable_kind(kind: &str) -> bool {
    matches!(kind, "function" | "method")
}

/// First byte of a definition, decorators, annotations and doc comments excluded.
fn first_start(node: Node) -> usize {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if DECORATIONS.contains(&child.kind()) {
            continue;
        }
        if child.kind() == "modifiers" {
            let mut inner = child.walk();
            let first = child
                .children(&mut inner)
                .find(|modifier| !DECORATIONS.contains(&modifier.kind()));
            match first {
                Some(modifier) => return modifier.start_byte(),
                None => continue,
            }
        }
        return child.start_byte();
    }
    node.start_byte()
}

/// Last line (1-based) of a node, a trailing newline not counting as a line.
fn last_line(node: Node) -> usize {
    let end = node.end_position();
    if end.column == 0 && end.row > node.start_position().row {
        end.row
    } else {
        end.row + 1
    }
}

fn collect_kind<'t>(node: Node<'t>, kinds: &[&str], out: &mut Vec<Node<'t>>) {
    let mut cursor = node.walk();
    let mut stack: Vec<Node> = node.named_children(&mut cursor).collect();
    stack.reverse();
    while let Some(child) = stack.pop() {
        if kinds.contains(&child.kind()) {
            out.push(child);
        } else {
            let first = stack.len();
            stack.extend(child.named_children(&mut cursor));
            stack[first..].reverse();
        }
    }
}

fn function_declarator(node: Node) -> Option<Node> {
    find_function_declarator(node.child_by_field_name("declarator")?)
}

/// The function declarator inside pointer/reference declarators, if any.
fn find_function_declarator(node: Node) -> Option<Node> {
    let mut current = node;
    loop {
        if current.kind() == "function_declarator" {
            return Some(current);
        }
        current = current.child_by_field_name("declarator").or_else(|| {
            if matches!(
                current.kind(),
                "reference_declarator" | "pointer_declarator"
            ) {
                let count = current.named_child_count();
                current.named_child(count.saturating_sub(1) as u32)
            } else {
                None
            }
        })?;
        if !matches!(
            current.kind(),
            "function_declarator"
                | "pointer_declarator"
                | "reference_declarator"
                | "parenthesized_declarator"
        ) {
            return None;
        }
    }
}

/// `char *p` (pointer to const data) is not a constant; `char *const p` is.
fn is_mutable_pointer(declarator: Node) -> bool {
    let mut current = Some(declarator);
    while let Some(node) = current {
        if node.kind() == "pointer_declarator" {
            let mut cursor = node.walk();
            let own_const = node
                .children(&mut cursor)
                .any(|child| child.kind() == "type_qualifier");
            return !own_const;
        }
        current = node.child_by_field_name("declarator");
    }
    false
}
