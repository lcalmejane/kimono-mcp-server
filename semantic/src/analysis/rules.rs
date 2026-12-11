//! `rules/links.json` (code-graph-links/1), embedded at compile time.
//!
//! The Docker build copies only `semantic/src`, so the contract file is mirrored as
//! `src/analysis/links.json`; a test fails when the mirror drifts from `rules/links.json`.
//! The data tables (extensions, attributes, limits, token lists, node types) are read from the
//! JSON. The few regular expressions are implemented by hand (no `regex` dependency); a test pins
//! their source text so that any change to the contract is noticed.

use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub const LINKS_JSON: &str = include_str!("links.json");

pub struct Limits {
    pub max_syntax_bytes: usize,
    pub max_references: usize,
    pub max_injection_depth: usize,
    pub max_string_length: usize,
    pub max_path_length: usize,
    pub explicit_context_levels: usize,
    pub loader_call_levels: usize,
}

pub struct Rules {
    pub extensions: HashMap<String, String>,
    pub limits: Limits,
    pub hidden_allowed: Vec<String>,
    pub link_attributes: HashSet<String>,
    /// Alternation of `strings.explicitContext`, in source order (leftmost alternative wins).
    pub context_tokens: Vec<String>,
    pub loader_names: Vec<String>,
    pub call_types: HashSet<String>,
    pub string_types: Vec<String>,
    pub string_excluded: Vec<String>,
    pub include_tokens: HashSet<String>,
    pub link_tokens: HashSet<String>,
    pub script_extensions: Vec<String>,
    pub style_extensions: Vec<String>,
}

/// Middle alternation of `<prefix>(a|b|c)<suffix>`.
fn alternation(pattern: &str, prefix: &str, suffix: &str) -> Vec<String> {
    let inner = pattern
        .strip_prefix(prefix)
        .and_then(|rest| rest.strip_suffix(suffix))
        .unwrap_or_else(|| panic!("rules/links.json: unexpected pattern shape {pattern}"));
    inner.split('|').map(str::to_owned).collect()
}

fn text<'a>(value: &'a Value, pointer: &str) -> &'a str {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("rules/links.json: missing {pointer}"))
}

fn strings(value: &Value, pointer: &str) -> Vec<String> {
    value
        .pointer(pointer)
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("rules/links.json: missing {pointer}"))
        .iter()
        .filter_map(|item| item.as_str().map(str::to_owned))
        .collect()
}

fn limit(value: &Value, name: &str) -> usize {
    value
        .pointer(&format!("/limits/{name}"))
        .and_then(Value::as_u64)
        .unwrap_or_else(|| panic!("rules/links.json: missing limit {name}")) as usize
}

fn extensions_list(value: &Value, name: &str) -> Vec<String> {
    let list = value
        .pointer("/resolution/moduleVariants")
        .and_then(|variants| variants.get(name))
        .and_then(Value::as_array);
    match list {
        Some(items) => items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect(),
        None => panic!("rules/links.json: missing resolution.moduleVariants.{name}"),
    }
}

impl Rules {
    fn load() -> Self {
        let value: Value =
            serde_json::from_str(LINKS_JSON).expect("rules/links.json is valid JSON");
        let extensions = value["extensions"]
            .as_object()
            .expect("rules/links.json extensions")
            .iter()
            .filter_map(|(extension, grammar)| {
                Some((extension.clone(), grammar.as_str()?.to_owned()))
            })
            .collect();
        let string = value["handlers"]
            .as_array()
            .and_then(|handlers| handlers.iter().find(|handler| handler["id"] == "string"))
            .expect("rules/links.json string handler");
        Self {
            extensions,
            limits: Limits {
                max_syntax_bytes: limit(&value, "maxSyntaxBytes"),
                max_references: limit(&value, "maxReferencesPerFile"),
                max_injection_depth: limit(&value, "maxInjectionDepth"),
                max_string_length: limit(&value, "maxStringLength"),
                max_path_length: limit(&value, "maxPathLength"),
                explicit_context_levels: limit(&value, "explicitContextLevels"),
                loader_call_levels: limit(&value, "loaderCallLevels"),
            },
            hidden_allowed: strings(&value, "/hidden/allowedSegments"),
            link_attributes: strings(&value, "/attributes/linkAttributes")
                .into_iter()
                .collect(),
            context_tokens: alternation(
                text(&value, "/strings/explicitContext/pattern"),
                "(^|_)(",
                ")(_|$)",
            ),
            loader_names: alternation(
                text(&value, "/strings/loaderCall/pattern"),
                "(^|[.:])(",
                ")$",
            ),
            call_types: alternation(text(&value, "/strings/callTypes/pattern"), "^(", ")$")
                .into_iter()
                .collect(),
            string_types: alternation(text(string, "/nodeTypePattern/pattern"), "(^|_)(", ")$"),
            string_excluded: alternation(text(string, "/nodeTypePattern/exclude"), "(_|^)(", ")$"),
            include_tokens: strings(&value, "/referenceKinds/strings/contextTokens/include")
                .into_iter()
                .collect(),
            link_tokens: strings(&value, "/referenceKinds/strings/contextTokens/link")
                .into_iter()
                .collect(),
            script_extensions: extensions_list(&value, "scriptExtensions"),
            style_extensions: extensions_list(&value, "styleExtensions"),
        }
    }

    /// Grammar id of a path, by its lower-cased extension (`documents.rule`).
    pub fn grammar_for(&self, path: &str) -> Option<&str> {
        let name = path.rsplit('/').next().unwrap_or(path);
        let dot = name.rfind('.')?;
        if dot == 0 {
            return None;
        }
        self.extensions
            .get(&name[dot + 1..].to_lowercase())
            .map(String::as_str)
    }

    /// `hidden.rule`: a segment starting with `.` other than the allowed ones.
    pub fn is_hidden(&self, path: &str) -> bool {
        path.split('/').any(|segment| {
            segment.starts_with('.')
                && !self.hidden_allowed.iter().any(|allowed| allowed == segment)
        })
    }

    /// `(^|_)(token)(_|$)` on a node type: the token of the leftmost match.
    pub fn explicit_token(&self, node_type: &str) -> Option<&str> {
        let bytes = node_type.as_bytes();
        for start in 0..bytes.len() {
            if start > 0 && bytes[start - 1] != b'_' {
                continue;
            }
            for token in &self.context_tokens {
                let end = start + token.len();
                if node_type[start..].starts_with(token.as_str())
                    && (end == bytes.len() || bytes[end] == b'_')
                {
                    return Some(token);
                }
            }
        }
        None
    }

    /// `loaderCall`: `(^|[.:])(name)$` on a callee text.
    pub fn is_loader(&self, callee: &str) -> bool {
        self.loader_names.iter().any(|name| {
            callee.strip_suffix(name.as_str()).is_some_and(|before| {
                before.is_empty() || before.ends_with('.') || before.ends_with(':')
            })
        })
    }

    /// `isStringNode`.
    pub fn is_string_node(&self, node_type: &str) -> bool {
        let suffix = |words: &[String]| {
            words.iter().any(|word| {
                node_type
                    .strip_suffix(word.as_str())
                    .is_some_and(|before| before.is_empty() || before.ends_with('_'))
            })
        };
        suffix(&self.string_types) && !suffix(&self.string_excluded)
    }

    /// Kind of an explicit-context token (`referenceKinds.strings.contextTokens`).
    pub fn token_kind(&self, token: &str) -> &'static str {
        if self.include_tokens.contains(token) {
            "include"
        } else if self.link_tokens.contains(token) {
            "link"
        } else {
            "import"
        }
    }
}

pub fn rules() -> &'static Rules {
    static RULES: OnceLock<Rules> = OnceLock::new();
    RULES.get_or_init(Rules::load)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_rules_match_the_contract() {
        let contract = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../rules/links.json");
        // Absent from the Docker build context, which copies `semantic/src` only.
        if let Ok(source) = std::fs::read_to_string(&contract) {
            assert_eq!(
                source, LINKS_JSON,
                "semantic/src/analysis/links.json must mirror rules/links.json"
            );
        }
    }

    #[test]
    fn hand_written_patterns_match_the_contract() {
        let value: Value = serde_json::from_str(LINKS_JSON).unwrap();
        let pinned = [
            ("/mentions/pattern", "(?:^|[\\s`'\"(<[])((?:\\.{1,2}\\/|\\/)?[\\w@~.-]+(?:\\/[\\w@~.-]+)*\\.[a-z][a-z0-9]{0,7})(?=$|[\\s`'\")>\\],;:#?])"),
            ("/text/scheme/pattern", "^[a-z][a-z0-9+.-]*:"),
            ("/text/looksLikePath/allowed", "^[\\w@~./%+-]+([?#].*)?$"),
            ("/text/looksLikePath/extension", "\\.[a-z][a-z0-9]{0,7}$"),
            ("/strings/interpolation/pattern", "substitution|interpolation"),
            ("/traversal/postWalk/0/pattern", "url\\(\\s*['\"]?([^'\")\\s]+)['\"]?\\s*\\)"),
            ("/traversal/fallback/patterns/0/pattern", "!?\\[[^\\]]*\\]\\(\\s*<?([^)\\s>]+)>?(?:\\s+\"[^\"]*\")?\\s*\\)"),
            ("/traversal/fallback/patterns/1/pattern", "\\b(?:href|src)\\s*=\\s*[\"']([^\"']+)[\"']"),
            ("/attributes/cases/1/pattern", "url\\s*=\\s*([^;\\s]+)"),
            ("/attributes/cases/2/pattern", "url\\(\\s*['\"]?([^'\")]+)['\"]?\\s*\\)"),
        ];
        for (pointer, expected) in pinned {
            assert_eq!(
                text(&value, pointer),
                expected,
                "{pointer} changed: update analysis/references.rs"
            );
        }
        let rules = rules();
        assert_eq!(rules.grammar_for("src/a.TS"), Some("typescript.typescript"));
        assert_eq!(rules.grammar_for(".gitignore"), None);
        assert!(rules.is_hidden(".cache/setup") && !rules.is_hidden(".aikido/index.md"));
        assert_eq!(
            rules.explicit_token("import_from_statement"),
            Some("import")
        );
        assert_eq!(rules.explicit_token("imports_list"), Some("imports"));
        assert_eq!(
            rules.explicit_token("preproc_include"),
            Some("preproc_include")
        );
        assert_eq!(rules.explicit_token("source_file"), Some("source"));
        assert_eq!(rules.explicit_token("string"), None);
        assert!(
            rules.is_loader("require")
                && rules.is_loader("Kernel.require")
                && !rules.is_loader("myrequire")
        );
        assert!(
            rules.is_string_node("string") && rules.is_string_node("interpreted_string_literal")
        );
        assert!(!rules.is_string_node("string_content") && !rules.is_string_node("substring"));
    }
}
