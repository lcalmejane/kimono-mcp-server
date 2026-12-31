//! Text helpers reproducing the JavaScript semantics of tatami-views `src/core/links.ts`
//! (Node `path.posix`, `decodeURIComponent`, `String.prototype.trim`, UTF-16 lengths and
//! `localeCompare`), so that `analyze` gives byte-identical references.

use std::cmp::Ordering;

/// JavaScript `String.prototype.length` (UTF-16 code units).
pub fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// JavaScript white space and line terminators (`\s`, `trim`).
pub fn is_js_space(value: char) -> bool {
    value.is_whitespace() || value == '\u{feff}'
}

pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `\w` of a JavaScript regular expression without the `u` flag.
pub fn is_word(value: char) -> bool {
    value.is_ascii_alphanumeric() || value == '_'
}

/// Node `path.posix.normalize`.
pub fn normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    let mut result = parts.join("/");
    if result.is_empty() && !absolute {
        result.push('.');
    }
    if !result.is_empty() && trailing {
        result.push('/');
    }
    if absolute {
        format!("/{result}")
    } else {
        result
    }
}

/// Node `path.posix.join`.
pub fn join<S: AsRef<str>>(parts: &[S]) -> String {
    let joined = parts
        .iter()
        .map(AsRef::as_ref)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("/");
    if joined.is_empty() {
        ".".into()
    } else {
        normalize(&joined)
    }
}

/// Node `path.posix.dirname`.
pub fn dirname(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let bytes = path.as_bytes();
    let root = bytes[0] == b'/';
    let mut end = None;
    let mut matched_slash = true;
    for index in (1..bytes.len()).rev() {
        if bytes[index] == b'/' {
            if !matched_slash {
                end = Some(index);
                break;
            }
        } else {
            matched_slash = false;
        }
    }
    match end {
        None if root => "/".into(),
        None => ".".into(),
        Some(1) if root => "//".into(),
        Some(end) => path[..end].into(),
    }
}

/// Node `path.posix.basename` (no extension argument).
pub fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or("")
}

/// Node `path.posix.extname`.
pub fn extname(path: &str) -> &str {
    let base = basename(path);
    match base.rfind('.') {
        Some(index) if index > 0 && !base[..index].chars().all(|value| value == '.') => {
            &base[index..]
        }
        _ => "",
    }
}

/// `^[a-z][a-z0-9+.-]*:` (case-insensitive).
pub fn has_scheme(raw: &str) -> bool {
    let mut chars = raw.chars();
    if !chars
        .next()
        .is_some_and(|value| value.is_ascii_alphabetic())
    {
        return false;
    }
    for value in chars {
        if value == ':' {
            return true;
        }
        if !(value.is_ascii_alphanumeric() || matches!(value, '+' | '.' | '-')) {
            return false;
        }
    }
    false
}

/// `decodeURIComponent`, or the input when it is malformed.
pub fn decode_safe(value: &str) -> String {
    if !value.contains('%') {
        return value.into();
    }
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = |byte: u8| (byte as char).to_digit(16);
            match (
                bytes.get(index + 1).copied().and_then(hex),
                bytes.get(index + 2).copied().and_then(hex),
            ) {
                (Some(high), Some(low)) => {
                    out.push((high * 16 + low) as u8);
                    index += 3;
                    continue;
                }
                _ => return value.into(),
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| value.into())
}

/// Text before the first `?` or `#`.
pub fn before_query(raw: &str) -> &str {
    raw.split(['?', '#']).next().unwrap_or("")
}

/// `inRepo`: repository-relative path, or `None` outside the repository.
pub fn in_repo(path: &str) -> Option<String> {
    let normalized = normalize(path);
    let normalized = normalized.strip_suffix('/').unwrap_or(&normalized);
    if normalized == ".."
        || normalized.starts_with("../")
        || normalized == "."
        || normalized.is_empty()
    {
        None
    } else {
        Some(normalized.into())
    }
}

/// `resolveTarget(from, raw)`.
pub fn resolve_target(from: &str, raw: &str) -> Option<String> {
    if raw.is_empty() || has_scheme(raw) || raw.starts_with("//") || raw.starts_with('#') {
        return None;
    }
    let clean = decode_safe(before_query(raw));
    if clean.is_empty() {
        return None;
    }
    let joined = match clean.strip_prefix('/') {
        Some(rest) => normalize(rest),
        None => join(&[dirname(from), clean]),
    };
    in_repo(joined.strip_suffix('/').unwrap_or(&joined))
}

/// `\.[a-z][a-z0-9]{0,7}$` (case-insensitive).
pub fn has_extension(clean: &str) -> bool {
    match clean.rfind('.') {
        Some(index) => {
            let tail = &clean[index + 1..];
            let mut chars = tail.chars();
            chars
                .next()
                .is_some_and(|value| value.is_ascii_alphabetic())
                && tail.len() <= 8
                && chars.all(|value| value.is_ascii_alphanumeric())
        }
        None => false,
    }
}

/// `looksLikePath`.
pub fn looks_like_path(raw: &str, max_length: usize) -> bool {
    if raw.is_empty()
        || js_len(raw) > max_length
        || raw.chars().any(is_js_space)
        || has_scheme(raw)
        || raw.starts_with("//")
        || raw.starts_with('#')
    {
        return false;
    }
    // ^[\w@~./%+-]+([?#].*)?$
    let allowed =
        |value: char| is_word(value) || matches!(value, '@' | '~' | '.' | '/' | '%' | '+' | '-');
    let prefix = raw.find(|value: char| !allowed(value)).unwrap_or(raw.len());
    if prefix == 0 {
        return false;
    }
    if prefix < raw.len() {
        let rest = &raw[prefix..];
        if !(rest.starts_with('?') || rest.starts_with('#'))
            || rest[1..].contains(['\n', '\r', '\u{2028}', '\u{2029}'])
        {
            return false;
        }
    }
    let clean = before_query(raw);
    clean.contains('/') || has_extension(clean)
}

/// `unquote`: raw strings, prefixed or plain quoted strings, `<system.h>`.
pub fn unquote(text: &str) -> String {
    let trimmed = js_trim(text);
    // ^r#*"([\s\S]*)"#*$
    if let Some(rest) = trimmed.strip_prefix('r') {
        let rest = rest.trim_start_matches('#');
        if let Some(inner) = rest.strip_prefix('"') {
            let closed = inner.trim_end_matches('#');
            if let Some(content) = closed.strip_suffix('"') {
                return content.into();
            }
        }
    }
    // ^[a-zA-Z]{0,2}(["'`])([\s\S]*)\1$
    let chars: Vec<char> = trimmed.chars().collect();
    for prefix in (0..=2usize).rev() {
        if chars.len() < prefix + 2 || !chars[..prefix].iter().all(char::is_ascii_alphabetic) {
            continue;
        }
        let quote = chars[prefix];
        if matches!(quote, '"' | '\'' | '`') && chars[chars.len() - 1] == quote {
            let content: String = chars[prefix + 1..chars.len() - 1].iter().collect();
            // .replace(/^""|""$/g, "")
            let mut start = 0;
            let mut end = content.len();
            if content.starts_with("\"\"") {
                start = 2;
            }
            if end >= start + 2 && content[start..].ends_with("\"\"") {
                end -= 2;
            }
            return content[start..end].into();
        }
    }
    if trimmed.len() >= 3
        && trimmed.starts_with('<')
        && trimmed.ends_with('>')
        && !trimmed[1..trimmed.len() - 1].contains(['<', '>'])
    {
        return trimmed[1..trimmed.len() - 1].into();
    }
    trimmed.into()
}

/// `unwrap`: trim, then one leading `<` and one trailing `>`.
pub fn unwrap_angle(text: &str) -> String {
    let trimmed = js_trim(text);
    let trimmed = trimmed.strip_prefix('<').unwrap_or(trimmed);
    trimmed.strip_suffix('>').unwrap_or(trimmed).into()
}

/// Line breaks of a text, read once.
pub struct Lines(Vec<usize>);

impl Lines {
    pub fn new(text: &str) -> Self {
        Self(text.bytes().enumerate().filter(|(_, byte)| *byte == b'\n').map(|(at, _)| at).collect())
    }

    /// Line index (0-based) of a byte offset: `text.slice(0, index).split("\n").length - 1`.
    pub fn at(&self, index: usize) -> usize {
        self.0.partition_point(|&at| at < index)
    }
}

/// Collation key of one character, close to the ICU root collation used by `localeCompare`:
/// white space, punctuation and symbols (CLDR order), digits, then letters without case.
fn primary(value: char) -> (u8, u32) {
    const PUNCTUATION: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    if is_js_space(value) {
        return (0, value as u32);
    }
    if let Some(index) = PUNCTUATION.find(value) {
        return (1, index as u32);
    }
    if value.is_ascii_digit() {
        return (3, value as u32);
    }
    if value.is_alphabetic() {
        return (4, value.to_lowercase().next().unwrap_or(value) as u32);
    }
    (2, value as u32)
}

/// `a.localeCompare(b)` for repository paths and identifiers.
pub fn locale_compare(left: &str, right: &str) -> Ordering {
    let keys = |text: &str| text.chars().map(primary).collect::<Vec<_>>();
    keys(left)
        .cmp(&keys(right))
        .then_with(|| {
            // Tertiary level: lower case before upper case.
            let case = |text: &str| {
                text.chars()
                    .map(|value| value.is_uppercase())
                    .collect::<Vec<_>>()
            };
            case(left).cmp(&case(right))
        })
        .then_with(|| left.cmp(right))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn posix_paths_follow_node() {
        assert_eq!(normalize("a/./b/../c/"), "a/c/");
        assert_eq!(normalize("../a"), "../a");
        assert_eq!(normalize("a/.."), ".");
        assert_eq!(join(&[".", "x.rs"]), "x.rs");
        assert_eq!(join(&["", "a", "b"]), "a/b");
        assert_eq!(join::<&str>(&[]), ".");
        assert_eq!(dirname("a/b/c.ts"), "a/b");
        assert_eq!(dirname("c.ts"), ".");
        assert_eq!(dirname(""), ".");
        assert_eq!(basename("a/b.rs"), "b.rs");
        assert_eq!(extname("a/b.test.ts"), ".ts");
        assert_eq!(extname(".hidden"), "");
        assert_eq!(
            resolve_target("src/index.ts", "./util"),
            Some("src/util".into())
        );
        assert_eq!(resolve_target("src/index.ts", "../../x"), None);
        assert_eq!(
            resolve_target("src/index.ts", "/docs/a.md#top"),
            Some("docs/a.md".into())
        );
        assert_eq!(resolve_target("", "docs/"), Some("docs".into()));
        assert_eq!(resolve_target("a.md", "https://x.org"), None);
        assert_eq!(resolve_target("a.md", "b%20c.md"), Some("b c.md".into()));
        assert_eq!(resolve_target("a.md", "b%zz.md"), Some("b%zz.md".into()));
    }

    #[test]
    fn strings_follow_links_ts() {
        assert_eq!(unquote("r#\"a/b\"#"), "a/b");
        assert_eq!(unquote("b'x.txt'"), "x.txt");
        assert_eq!(unquote("\"\"\"doc.md\"\"\""), "doc.md");
        assert_eq!(unquote("<stdio.h>"), "stdio.h");
        assert_eq!(unquote("plain"), "plain");
        assert_eq!(unwrap_angle(" <a.md> "), "a.md");
        assert!(looks_like_path("assets/logo.png", 300));
        assert!(looks_like_path("hello/world", 300));
        assert!(!looks_like_path("hello", 300));
        assert!(!looks_like_path("a b.md", 300));
        assert!(!looks_like_path("mailto:x@y.z", 300));
        assert!(looks_like_path("a.md?x=1 2", 300) == false);
        assert!(has_scheme("C:"));
    }

    #[test]
    fn collation_puts_punctuation_before_letters() {
        assert_eq!(locale_compare("#name", "src/a.ts"), Ordering::Less);
        assert_eq!(locale_compare("a_b", "a-b"), Ordering::Less);
        assert_eq!(locale_compare("a/b", "a.b"), Ordering::Greater);
        assert_eq!(locale_compare("Abc", "abd"), Ordering::Less);
        assert_eq!(locale_compare("abc", "Abc"), Ordering::Less);
        assert_eq!(locale_compare("a1", "ab"), Ordering::Less);
    }
}
