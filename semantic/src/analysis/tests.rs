//! `analyze` against the K1 fixtures (`tests/fixtures/code-graph/<language>/expected/analysis`).

use super::*;
use std::path::{Path, PathBuf};

fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk(root, &path, out);
        } else {
            out.push(
                path.strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/"),
            );
        }
    }
}

fn fixtures() -> Option<PathBuf> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/code-graph");
    root.is_dir().then_some(root)
}

/// Analyses of every document of a fixture repository, by path.
fn analyse_fixture(dir: &Path) -> BTreeMap<String, serde_json::Value> {
    let repo = dir.join("repo");
    let mut files = Vec::new();
    walk(&repo, &repo, &mut files);
    files.sort();
    let contents: Vec<(String, String)> = files
        .iter()
        .filter_map(|file| Some((file.clone(), std::fs::read_to_string(repo.join(file)).ok()?)))
        .collect();
    let documents: Vec<Document> = contents
        .iter()
        .map(|(path, content)| Document { path, content })
        .collect();
    analyze(&documents, Some(&files), &[])
        .into_iter()
        .map(|analysis| {
            (
                analysis.path.clone(),
                serde_json::to_value(&analysis).unwrap(),
            )
        })
        .collect()
}

#[test]
fn analyze_matches_the_code_graph_fixtures() {
    let Some(root) = fixtures() else {
        eprintln!("code-graph fixtures not available (Docker build context): skipped");
        return;
    };
    let mut languages: Vec<PathBuf> = std::fs::read_dir(&root)
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    languages.sort();
    assert!(languages.len() >= 15, "expected the 15 K1 fixtures");
    let mut failures = Vec::new();
    for dir in languages {
        let language = dir.file_name().unwrap().to_string_lossy().to_string();
        let produced = analyse_fixture(&dir);
        let expected_dir = dir.join("expected/analysis");
        let mut expected_files = Vec::new();
        walk(&expected_dir, &expected_dir, &mut expected_files);
        expected_files.sort();
        let mut seen = std::collections::BTreeSet::new();
        for file in expected_files {
            let path = file.strip_suffix(".json").unwrap().to_owned();
            seen.insert(path.clone());
            let expected: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(expected_dir.join(&file)).unwrap())
                    .unwrap();
            let expected = &expected["analysis"];
            match produced.get(&path) {
                None => failures.push(format!("{language}/{path}: no analysis produced")),
                Some(actual) if actual != expected => failures.push(format!(
                    "{language}/{path}:\n  expected {}\n  actual   {}",
                    serde_json::to_string(expected).unwrap(),
                    serde_json::to_string(actual).unwrap()
                )),
                Some(_) => {}
            }
        }
        for path in produced.keys().filter(|path| !seen.contains(*path)) {
            failures.push(format!(
                "{language}/{path}: analysis produced without expected file"
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "{} fixture mismatches:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn every_extension_grammar_loads_like_the_chunker() {
    for (extension, grammar) in &rules().extensions {
        if legacy::is_legacy(grammar) {
            continue; // line rules, no grammar to load
        }
        let by_id =
            language_for_grammar(grammar).unwrap_or_else(|| panic!("no language for {grammar}"));
        let by_extension = crate::official_language(extension)
            .or_else(|| crate::grammars::language_for(extension))
            .unwrap_or_else(|| panic!("no language for .{extension}"));
        assert_eq!(
            by_id.name(),
            by_extension.name(),
            ".{extension} ({grammar})"
        );
        assert_eq!(
            by_id.node_kind_count(),
            by_extension.node_kind_count(),
            ".{extension} ({grammar})"
        );
    }
}

#[test]
fn analyses_serialize_to_the_contract_shape() {
    let documents = [
        Document {
            path: "a.ts",
            content: "import { b } from \"./b\";\nexport function a() { return b(); }\n",
        },
        Document {
            path: "b.ts",
            content: "export function b() { return 1; }\n",
        },
    ];
    let analyses = analyze(&documents, None, &[]);
    let value = serde_json::to_value(&analyses[0]).unwrap();
    assert_eq!(value["language"], "typescript.typescript");
    assert_eq!(value["symbols"][0]["signature"], "export function a()");
    assert!(value["symbols"][0].get("span").is_none());
    let references = value["references"].as_array().unwrap();
    assert_eq!(references[0]["to"][0], "b");
    assert_eq!(references[0]["to"][1], "b.ts");
    assert_eq!(references[0]["kind"], "import");
    assert!(references[0].get("weak").is_none());
    assert_eq!(references[1]["to"][0], "b.ts#b");
    assert_eq!(references[1]["confidence"], "import");
    assert_eq!(references[1]["from"], "a");
}
