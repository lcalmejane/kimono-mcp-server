//! Rules of each language. Patterns ignore case and see one line without its margins and comments (`mod.rs`).

use super::{Call, Comments, Definition, End, Exports, FileModule, Inclusion, Language, Layout, Scope};
use regex::{Regex, RegexBuilder};
use std::collections::HashMap;
use std::sync::OnceLock;

/// Grammar ids of `rules/links.json` served by this module.
pub const IDS: &[&str] = &[
    "abap", "bms", "cobol", "dds", "easytrieve", "hlasm", "ibmi-cl", "ims", "informix-4gl", "jcl", "natural", "pli",
    "plsql", "powerbuilder", "progress-abl", "rexx", "rpg", "sas", "vb6", "xbase",
];

const COPYBOOKS: &[&str] = &["cpy", "cbl", "cob", "cobol", "cblle"];
const MAPS: &[&str] = &["bms"];
const TABLES: &[&str] = &["pf", "lf", "dspf", "prtf", "icff"];

fn regex(pattern: &str) -> Regex {
    RegexBuilder::new(pattern).case_insensitive(true).build().expect("legacy language pattern")
}

macro_rules! cached {
    ($(#[$doc:meta])* $name:ident, $pattern:expr) => {
        $(#[$doc])*
        pub fn $name() -> &'static Regex {
            static CELL: OnceLock<Regex> = OnceLock::new();
            CELL.get_or_init(|| regex($pattern))
        }
    };
}
cached!(/// First words that show where COBOL code starts on a line.
    cobol_landmark, r"\b(?:IDENTIFICATION|ID|ENVIRONMENT|DATA|PROCEDURE) +DIVISION\b|\bPROGRAM-ID\b|\b01 +[A-Z]|\b[\w-]+ +SECTION *\.");
cached!(/// Natural source exported with its line numbers.
    numbered, r"^\d{4}(?:\s|$)");
cached!(basic_line, r"^\s*\d+\s+\S");
cached!(visual_basic, r"(?m)^\s*(?:VERSION \d\.\d+ CLASS\b|Attribute VB_)");
cached!(progress_class, r"(?m)^\s*(?:(?:ABSTRACT|FINAL)\s+)*CLASS\s+[\w.]+(?:\s[^:\n]*)?:\s*$|^\s*(?:INTERFACE|ENUM)\s+[\w.]+(?:\s[^:\n]*)?:\s*$|^\s*END\s+(?:CLASS|INTERFACE|ENUM)\s*\.");
cached!(control_section, r"(?m)^(?:[A-Z$#@][\w$#@]*)?\s+(?:(?:CSECT|DSECT|RSECT|AMODE|RMODE)\b|START\s+\d|USING\s+\*)");
cached!(command_program, r"(?m)^\s*(?:\w+:\s*)?PGM(?:\s+PARM\s*\(.*)?\s*$");

pub fn refine(grammar: &'static str, path: &str, content: &str) -> &'static str {
    let extension = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    let first = || content.lines().find(|line| !line.trim().is_empty()).unwrap_or("");
    match extension.as_str() {
        "bas" if !basic_line().is_match(first()) => "vb6",
        "cls" if visual_basic().is_match(content) => "vb6",
        "cls" if progress_class().is_match(content) => "progress-abl",
        "asm" if control_section().is_match(content) => "hlasm",
        "cl" if command_program().is_match(content) => "ibmi-cl",
        "prc" if first().starts_with("//") => "jcl",
        _ => grammar,
    }
}

/// Language of this module that shares the extension of `path` with a grammar.
pub fn sharing(path: &str) -> Option<&'static Language> {
    language(match path.rsplit('.').next()?.to_ascii_lowercase().as_str() {
        "bas" | "cls" => "vb6",
        "asm" => "hlasm",
        "cl" => "ibmi-cl",
        _ => return None,
    })
}

/// Definition of `kind` at `level`.
fn def(kind: &'static str, level: u8, pattern: &str) -> Definition {
    Definition { pattern: regex(pattern), next: None, except: None, kind, level, in_region: false, first_is_program: false }
}
fn end(level: u8, pattern: &str) -> End {
    End { pattern: regex(pattern), level, before: false }
}
fn end_before(level: u8, pattern: &str) -> End {
    End { before: true, ..end(level, pattern) }
}
fn call(scope: Scope, pattern: &str) -> Call {
    Call { pattern: regex(pattern), scope, except: None }
}
fn include(extensions: &'static [&'static str], pattern: &str) -> Inclusion {
    Inclusion { pattern: regex(pattern), kind: "include", extensions }
}
fn import(extensions: &'static [&'static str], pattern: &str) -> Inclusion {
    Inclusion { pattern: regex(pattern), kind: "import", extensions }
}

/// `name(` in an expression; only the names a file defines are kept.
fn applied() -> Call {
    call(Scope::Procedure, r"(?:^|[^%\w$#@.])([A-Z_$#@][\w$#@]*)\s*\(")
}
/// `EXEC CICS LINK | XCTL PROGRAM('NAME')`.
fn cics() -> Call {
    call(Scope::Program, r#"\bPROGRAM\s*\(\s*['"]([\w$#@]+)['"]"#)
}
fn cics_map() -> Inclusion {
    import(MAPS, r#"\bMAPSET\s*\(\s*['"]([\w$#@]+)['"]"#)
}

const C_COMMENTS: Comments = Comments { start: &[], inline: &["//"], block: Some(("/*", "*/")), leading: None };
const BLOCK_ONLY: Comments = Comments { start: &[], inline: &[], block: Some(("/*", "*/")), leading: None };

fn plain(layout: Layout, comments: Comments, exports: Exports) -> Language {
    Language {
        layout, comments, file_module: FileModule::No, exports, region: None,
        definitions: Vec::new(), ends: Vec::new(), calls: Vec::new(), inclusions: Vec::new(),
    }
}

fn cobol() -> Language {
    Language {
        region: Some((regex(r"\bPROCEDURE\s+DIVISION\b"), regex(r"\b(?:IDENTIFICATION|ID|ENVIRONMENT|DATA)\s+DIVISION\b"))),
        definitions: vec![
            def("module", 0, r#"\b(?:PROGRAM|FUNCTION|CLASS)-ID\s*\.?\s+['"]?([\w$#@-]+)"#),
            def("section", 1, r"^ {0,3}([A-Z0-9][\w-]*)\s+SECTION\b"),
            def("struct", 2, r"^\s*01\s+([A-Z][\w-]*)"),
            Definition {
                in_region: true,
                except: Some(regex(r"^(?:END-.*|EXIT|GOBACK|CONTINUE|DECLARATIVES|EJECT|SKIP[123]|ELSE)$")),
                ..def("function", 2, r"^ {0,3}([A-Z0-9][\w-]*)\s*\.(?:\s|$)")
            },
        ],
        ends: vec![end(0, r"^\s*END\s+(?:PROGRAM|FUNCTION|CLASS)\b")],
        calls: vec![
            call(Scope::Program, r#"\bCALL\s+['"]([\w$#@-]+)['"]"#),
            call(Scope::Local, r"\bPERFORM\s+([A-Z0-9][\w-]*)"),
            call(Scope::Local, r"\b(?:THRU|THROUGH)\s+([A-Z0-9][\w-]*)"),
            call(Scope::Local, r"\bGO\s+(?:TO\s+)?([A-Z0-9][\w-]*)"),
            cics(),
        ],
        inclusions: vec![
            include(COPYBOOKS, r#"(?:^|\s)COPY\s+['"]?([\w$#@./-]*[\w$#@])"#),
            include(COPYBOOKS, r"\bEXEC\s+SQL\s+INCLUDE\s+([\w$#@-]+)"),
            include(COPYBOOKS, r"^\s*\+\+INCLUDE\s+([\w$#@-]+)"),
            cics_map(),
        ],
        ..plain(Layout::Cobol, Comments { inline: &["*>"], ..Comments::default() }, Exports::Programs)
    }
}

fn rpg() -> Language {
    const SOURCES: &[&str] = &["rpgleinc", "rpgle", "sqlrpgle", "rpg"];
    Language {
        file_module: FileModule::Always,
        definitions: vec![
            def("function", 1, r"^P\|\s*([\w$#@]+)(?:\.\.\.)?\s+B\b"),
            def("function", 1, r"^\s*DCL-PROC\s+([\w$#@]+)"),
            def("function", 2, r"^C\|.*?([\w$#@]+)\s+BEGSR\b"),
            def("function", 2, r"^\s*BEGSR\s+([\w$#@]+)"),
            def("struct", 3, r"^D\|\s*([\w$#@]+)\s+[ESU ]*DS\b"),
            def("struct", 3, r"^\s*DCL-DS\s+([\w$#@]+)"),
        ],
        ends: vec![
            end(1, r"^P\|.*\sE\s*$"), end(1, r"^\s*END-PROC\b"), end(2, r"^(?:C\|.*\s|\s*)ENDSR\b"),
            end(3, r"\bEND-DS\b|^\s*DCL-DS\b.*\bLIKE(?:DS|REC)\b"), end_before(3, r"^(?:[HFICOP]\||\s*/FREE\b|\s*DCL-(?:S|C|F|PR|PI)\b)"),
        ],
        calls: vec![
            call(Scope::Local, r"(?:^C\|.*|^\s*|;\s*)\bEXSR\s+([\w$#@]+)"),
            call(Scope::Program, r"\bCALLB?(?:\([^)]*\))?\s+'(?:[\w$#@*]+/)?([\w$#@]+)'"),
            call(Scope::Program, r"\bEXTPGM\s*\(\s*'(?:[\w$#@*]+/)?([\w$#@]+)'"),
            call(Scope::Procedure, r"\bCALLP(?:\([^)]*\))?\s+([\w$#@]+)"),
            applied(),
        ],
        inclusions: vec![
            include(SOURCES, r"^\s*/(?:COPY|INCLUDE)\s+(\S+)"),
            include(SOURCES, r"\bEXEC\s+SQL\s+INCLUDE\s+([\w$#@]+)"),
            import(TABLES, r"^F\|([\w$#@]+)\s+[IOUC]"),
            import(TABLES, r"^\s*DCL-F\s+([\w$#@]+)"),
        ],
        ..plain(Layout::Rpg, Comments { inline: &["//"], ..Comments::default() }, Exports::Procedures)
    }
}

fn ibmi_cl() -> Language {
    Language {
        file_module: FileModule::Always,
        definitions: vec![def("function", 1, r"\bSUBR\s+SUBR\s*\(\s*([\w$#@]+)")],
        ends: vec![end(1, r"\bENDSUBR\b")],
        calls: vec![
            call(Scope::Local, r"\bCALLSUBR\s+(?:SUBR\s*\(\s*)?([\w$#@]+)"),
            call(Scope::Program, r"\bCALL\s+(?:PGM\s*\(\s*)?(?:[\w$#@*]+/)?([A-Z$#@][\w$#@]*)"),
            call(Scope::Procedure, r"\bCALLPRC\s+(?:PRC\s*\(\s*)?'?([\w$#@]+)"),
        ],
        inclusions: vec![
            include(&["clle", "clp", "cl"], r"\bINCLUDE\s+(?:SRCMBR\s*\(\s*)?([\w$#@]+)"),
            import(TABLES, r"\bDCLF\s+(?:FILE\s*\(\s*)?(?:[\w$#@*]+/)?([\w$#@]+)"),
        ],
        ..plain(Layout::Free, BLOCK_ONLY, Exports::Programs)
    }
}

fn dds() -> Language {
    Language {
        definitions: vec![def("struct", 0, r"^.{5}[A ].{10}R\s([\w$#@]+)")],
        inclusions: vec![import(TABLES, r"\b(?:PFILE|JFILE|REF)\s*\(\s*(?:[\w$#@*]+/)?([\w$#@]+)")],
        ..plain(Layout::Free, Comments::default(), Exports::Programs)
    }
}

fn pli() -> Language {
    const SOURCES: &[&str] = &["inc", "pli", "pl1", "cpy"];
    Language {
        definitions: vec![
            Definition { first_is_program: true, ..def("function", 1, r"^\s*([A-Z$#@][\w$#@]*)\s*:\s*(?:PROC|PROCEDURE)\b") },
            def("module", 0, r"^\s*([A-Z$#@][\w$#@]*)\s*:\s*PACKAGE\b"),
            def("function", 1, r"^\s*([A-Z$#@][\w$#@]*)\s*:\s*ENTRY\b"),
            def("struct", 2, r"^\s*(?:DCL|DECLARE)\s+0?1\s+([A-Z$#@][\w$#@]*)"),
        ],
        ends: vec![end(2, r";\s*$"), end(0, r"\bEND\s+([A-Z$#@][\w$#@]*)\s*;")],
        calls: vec![
            call(Scope::Program, r"\b(?:CALL|FETCH)\s+([A-Z$#@][\w$#@]*)"),
            call(Scope::Local, r"(?:^|[^%\w$#@.])([A-Z_$#@][\w$#@]*)\s*\("),
            cics(),
        ],
        inclusions: vec![
            include(SOURCES, r"%\s*INCLUDE\s+([\w$#@./-]+(?:\s*\(\s*[\w$#@]+\s*\))?|'[^']+')"),
            include(SOURCES, r"\bEXEC\s+SQL\s+INCLUDE\s+([\w$#@]+)"),
            cics_map(),
        ],
        ..plain(Layout::Card, BLOCK_ONLY, Exports::Programs)
    }
}

fn natural() -> Language {
    const DATA_AREAS: &[&str] = &["nsl", "nsa", "nsg"];
    Language {
        file_module: FileModule::Always,
        definitions: vec![
            def("function", 1, r"\bDEFINE\s+SUBROUTINE\s+([A-Z#+&@$][\w#+&@$/-]*)"),
            def("function", 1, r"\bDEFINE\s+FUNCTION\s+([A-Z#+&@$][\w#+&@$/-]*)"),
            def("struct", 2, r"^\s*0?1\s+([A-Z#+&@$][\w#+&@$/-]*)\s+(?:\(.*\)\s+)?VIEW\b"),
        ],
        ends: vec![end(1, r"^\s*END-(?:SUBROUTINE|FUNCTION)\b"), end(2, r"^\s*END-DEFINE\b")],
        calls: vec![
            call(Scope::Procedure, r"\bPERFORM\s+([A-Z#+&@$][\w#+&@$/-]*)"),
            call(Scope::Program, r#"\b(?:CALLNAT|CALL|RUN)\s+['"]([\w$#@+-]+)['"]"#),
            call(Scope::Program, r#"\bFETCH\s+(?:(?:REPEAT|RETURN)\s+)?['"]([\w$#@+-]+)['"]"#),
            call(Scope::Program, r#"\bUSING\s+(?:MAP|FORM)\s+['"]([\w$#@+-]+)['"]"#),
            call(Scope::Procedure, r"([A-Z#+&@$][\w#+&@$/-]*)\s*\(<"),
        ],
        inclusions: vec![
            include(&["nsc"], r"^\s*INCLUDE\s+([\w$#@+-]+)"),
            import(DATA_AREAS, r"\b(?:LOCAL|GLOBAL|PARAMETER)\s+USING\s+([\w$#@+-]+)"),
            import(&["nsd"], r"\bVIEW\s+(?:OF\s+)?([A-Z][\w$#@-]*)"),
        ],
        ..plain(Layout::Natural, Comments { start: &["* ", "**", "*\t"], inline: &["/*"], ..Comments::default() }, Exports::Procedures)
    }
}

fn sas() -> Language {
    Language {
        definitions: vec![
            def("macro", 0, r"^\s*%MACRO\s+(\w+)"),
            def("section", 1, r"^\s*(PROC\s+\w+)"),
            def("section", 1, r"^\s*(DATA\s+[\w.&]+)"),
        ],
        ends: vec![end(0, r"%MEND\b"), end(1, r"(?:^|;)\s*(?:RUN|QUIT)\s*;")],
        calls: vec![call(Scope::Procedure, r"%([A-Z_]\w*)")],
        inclusions: vec![include(&["sas"], r#"%INC(?:LUDE)?\s+['"]([^'"]+)['"]"#)],
        ..plain(Layout::Free, Comments { block: Some(("/*", "*/")), leading: Some(("*", ";")), ..Comments::default() }, Exports::Procedures)
    }
}

fn informix_4gl() -> Language {
    Language {
        definitions: vec![
            def("function", 0, r"^\s*(MAIN)\s*$"),
            def("function", 0, r"^\s*(?:(?:PUBLIC|PRIVATE|STATIC)\s+)?(?:FUNCTION|REPORT|DIALOG)\s+(\w+)\s*\("),
        ],
        ends: vec![end(0, r"^\s*END\s+(?:MAIN|FUNCTION|REPORT|DIALOG)\b")],
        calls: vec![
            call(Scope::Procedure, r"\bCALL\s+(?:\w+\.)?(\w+)"),
            call(Scope::Procedure, r"\b(?:START|FINISH|TERMINATE)\s+REPORT\s+(\w+)"),
            applied(),
        ],
        inclusions: vec![
            include(&["4gl"], r#"^\s*GLOBALS\s+["']([^"']+)["']"#),
            import(&["4gl"], r"^\s*IMPORT\s+FGL\s+(\w+)"),
            import(&["per"], r#"\b(?:FROM|WITH\s+FORM)\s+["']([\w./-]+)["']"#),
        ],
        ..plain(Layout::Free, Comments { inline: &["--", "#"], block: Some(("{", "}")), ..Comments::default() }, Exports::Procedures)
    }
}

fn progress_abl() -> Language {
    const SOURCES: &[&str] = &["i", "p", "w", "cls"];
    const TYPE: &str = r"^\s*(?:(?:ABSTRACT|FINAL|SERIALIZABLE)\s+)*";
    const MEMBER: &str = r"^\s*(?:(?:PUBLIC|PRIVATE|PROTECTED|STATIC|OVERRIDE|FINAL|ABSTRACT)\s+)*";
    Language {
        file_module: FileModule::Always,
        definitions: vec![
            def("class", 0, &format!(r"{TYPE}CLASS\s+([\w.]+)")),
            def("interface", 0, r"^\s*INTERFACE\s+([\w.]+)"),
            def("enum", 0, r"^\s*ENUM\s+([\w.]+)"),
            def("function", 1, r"^\s*PROCEDURE\s+([\w-]+)[^:]*:"),
            def("function", 1, r"^\s*FUNCTION\s+([\w-]+)\s+(?:RETURNS\s+)?[^.]*(?::\s*$|\($|,\s*$|[^.]$)"),
            def("constructor", 1, &format!(r"{MEMBER}CONSTRUCTOR\s+(?:(?:PUBLIC|PRIVATE|PROTECTED|STATIC)\s+)*([\w-]+)\s*\(")),
            def("method", 1, &format!(r"{MEMBER}METHOD\s+(?:[\w.\[\]-]+\s+)*?([\w-]+)\s*\(")),
        ],
        ends: vec![
            end(0, r"^\s*END\s+(?:CLASS|INTERFACE|ENUM)\b"),
            end(1, r"^\s*END\s+(?:PROCEDURE|FUNCTION|METHOD|CONSTRUCTOR)\b"),
        ],
        calls: vec![
            call(Scope::Program, r#"\bRUN\s+(?:VALUE\s*\(\s*)?["']?(?:[\w.-]+/)*([\w-]+)"#),
            call(Scope::Procedure, r#"\bDYNAMIC-FUNCTION\s*\(\s*["']([\w-]+)["']"#),
            Call {
                except: Some(regex(r"^(?:ABSOLUTE|ASC|AVAIL|AVAILABLE|CAN-DO|CAN-FIND|CAST|CHR|DATE|DATETIME|DAY|DEC|DECIMAL|ENTRY|EXTENT|FILL|FIRST-OF|INDEX|INT|INT64|INTEGER|KEYFUNCTION|KEYLABEL|LAST-OF|LEFT-TRIM|LENGTH|LOGICAL|LOOKUP|MAXIMUM|MINIMUM|MONTH|NUM-ENTRIES|R-INDEX|RANDOM|RECID|REPLACE|RIGHT-TRIM|ROUND|ROWID|SEARCH|STRING|SUBSTITUTE|SUBSTR|SUBSTRING|TO-ROWID|TRIM|TRUNCATE|TYPE-OF|VALID-EVENT|VALID-HANDLE|VALID-OBJECT|WEEKDAY|YEAR)$")),
                ..call(Scope::Procedure, r"(?:^|[^\w&:-])([A-Z_][\w-]*)\s*\(")
            },
            call(Scope::Procedure, r":([A-Z_][\w-]*)\s*\("),
        ],
        inclusions: vec![
            include(SOURCES, r"\{\s*([\w./\\-]+\.\w+)"),
            import(&["cls"], r"^\s*USING\s+([\w./]+)\s*(?:FROM\b.*)?\.\s*$"),
        ],
        ..plain(Layout::Free, C_COMMENTS, Exports::Procedures)
    }
}

fn jcl() -> Language {
    const MEMBERS: &[&str] = &["jcl", "jclinc", "prc", "proc"];
    Language {
        file_module: FileModule::WhenNone,
        definitions: vec![
            def("module", 0, r"^//([A-Z$#@][\w$#@]*)\s+JOB\b"),
            def("module", 1, r"^//([A-Z$#@][\w$#@]*)\s+PROC\b"),
            def("section", 2, r"^//([A-Z$#@][\w$#@.]*)\s+EXEC\b"),
        ],
        ends: vec![end(1, r"^//\S*\s+PEND\b")],
        calls: vec![
            call(Scope::Program, r"^//\S*\s+EXEC\s+(?:.*,)?PGM=([A-Z$#@][\w$#@]*)"),
            call(Scope::Program, r"^//\S*\s+EXEC\s+(?:PROC=)?([A-Z$#@][\w$#@]*)(?:[\s,]|$)"),
            // DB2 and IMS batch: the program is a parameter of the system one.
            call(Scope::Program, r"^[^/].*?\bPROG(?:RAM)?\s*\(\s*([A-Z$#@][\w$#@]*)\s*\)"),
            call(Scope::Program, r"\bPARM=\(?'?(?:DLI|BMP|DBB),([A-Z$#@][\w$#@]*)"),
        ],
        inclusions: vec![include(MEMBERS, r"^//\S*\s+INCLUDE\s+MEMBER=([A-Z$#@][\w$#@]*)")],
        ..plain(Layout::Card, Comments { start: &["//*"], ..Comments::default() }, Exports::Programs)
    }
}

fn rexx() -> Language {
    Language {
        file_module: FileModule::Always,
        definitions: vec![def("function", 1, r"^\s*([A-Z_!?@#$][\w!?@#$.]*)\s*:(?:\s|$)")],
        calls: vec![
            call(Scope::Program, r"\bCALL\s+([A-Z_!?@#$][\w!?@#$.]*)"),
            call(Scope::Program, r"\bPGM\(([A-Z$#@][\w$#@]*)\)"),
            call(Scope::Procedure, r"(?:^|[^\w!?@#$.])([A-Z_!?@#$][\w!?@#$]*)\("),
        ],
        ..plain(Layout::Card, BLOCK_ONLY, Exports::Programs)
    }
}

fn hlasm() -> Language {
    Language {
        definitions: vec![
            def("module", 0, r"^([A-Z$#@][\w$#@]*)\s+(?:CSECT|RSECT|START)\b"),
            def("struct", 1, r"^([A-Z$#@][\w$#@]*)\s+DSECT\b"),
            Definition { next: Some(regex(r"^(?:&[\w$#@]+)?\s+([A-Z$#@][\w$#@]*)")), ..def("macro", 0, r"^\s+MACRO\s*$") },
            def("function", 1, r"^([A-Z$#@][\w$#@]*)\s+(?:DS\s+0[HFD]|EQU\s+\*)\s*(?:\s|$)"),
        ],
        ends: vec![end(0, r"^\s+MEND\b")],
        calls: vec![
            call(Scope::Program, r"^\S*\s+CALL\s+([A-Z$#@][\w$#@]*)"),
            call(Scope::Program, r"\b(?:LINK|LINKX|XCTL|LOAD|ATTACH)\s+(?:.*,)?EP=([A-Z$#@][\w$#@]*)"),
            call(Scope::Program, r"=?\bV\(([A-Z$#@][\w$#@]*)\)"),
            call(Scope::Local, r"^\S*\s+(?:BAL|BAS|JAS|BRAS|BRASL|JASL)\s+\w+,([A-Z$#@][\w$#@]*)"),
            call(Scope::Procedure, r"^\S*\s+([A-Z$#@][\w$#@]*)(?:\s|$)"),
            cics(),
        ],
        inclusions: vec![include(&["mac", "cpy", "asm", "hlasm", "mlc"], r"^\S*\s+COPY\s+([A-Z$#@][\w$#@]*)")],
        ..plain(Layout::Card, Comments { start: &["*", ".*"], ..Comments::default() }, Exports::Procedures)
    }
}

fn bms() -> Language {
    Language {
        definitions: vec![
            def("module", 0, r"^([A-Z$#@][\w$#@]*)\s+(?:DFHMSD|FMT|MSG)\b"),
            def("struct", 1, r"^([A-Z$#@][\w$#@]*)\s+DFHMDI\b"),
        ],
        ..plain(Layout::Card, Comments { start: &["*"], ..Comments::default() }, Exports::Programs)
    }
}

fn ims() -> Language {
    Language {
        file_module: FileModule::WhenNone,
        definitions: vec![
            def("module", 0, r"^\S*\s+DBD\s+(?:.*,)?NAME=\(?([A-Z$#@][\w$#@]*)"),
            def("struct", 1, r"^\S*\s+(?:SEGM|SENSEG)\s+(?:.*,)?NAME=\(?([A-Z$#@][\w$#@]*)"),
        ],
        inclusions: vec![import(&["dbd"], r"\bDBDNAME=([A-Z$#@][\w$#@]*)")],
        ..plain(Layout::Card, Comments { start: &["*"], ..Comments::default() }, Exports::Programs)
    }
}

fn easytrieve() -> Language {
    Language {
        file_module: FileModule::Always,
        definitions: vec![
            def("struct", 1, r"^\s*FILE\s+([\w$#@-]+)"),
            def("section", 1, r"^\s*(?:JOB|SORT)\b.*\bNAME\s+([\w$#@-]+)"),
            def("section", 1, r"^\s*REPORT\s+([\w$#@-]+)"),
            def("function", 1, r"^\s*([A-Z][\w$#@-]*)\s*\.\s*PROC\b"),
        ],
        ends: vec![end(1, r"^\s*END-PROC\b")],
        calls: vec![
            call(Scope::Local, r"\b(?:PERFORM|PRINT|START|FINISH)\s+\(?\s*([A-Z][\w$#@-]*)"),
            call(Scope::Program, r"\bCALL\s+([A-Z$#@][\w$#@]*)"),
        ],
        inclusions: vec![include(&["ezt", "mac"], r"^\s*%([A-Z$#@][\w$#@]*)")],
        ..plain(Layout::Card, Comments { start: &["*"], ..Comments::default() }, Exports::Programs)
    }
}

fn abap() -> Language {
    Language {
        definitions: vec![
            def("module", 0, r"^\s*(?:REPORT|PROGRAM|FUNCTION-POOL|TYPE-POOL)\s+([\w/]+)\s*(?:\.|$|MESSAGE-ID\b|LINE-SIZE\b|LINE-COUNT\b|NO\b|USING\b|DEFINING\b)"),
            def("class", 1, r"^\s*CLASS\s+([\w/]+)\s+IMPLEMENTATION\b"),
            def("class", 1, r"^\s*CLASS\s+([\w/]+)\s+DEFINITION\b\s*(?:\.|$|PUBLIC|FINAL|ABSTRACT|INHERITING|CREATE|FOR)"),
            def("interface", 1, r"^\s*INTERFACE\s+([\w/]+)\s*(?:\.|$|PUBLIC\b)"),
            def("method", 2, r"^\s*METHOD\s+([\w/~]+)\s*(?:\.|$|BY\b)"),
            def("function", 2, r"^\s*(?:FORM|FUNCTION)\s+([\w/]+)\s*(?:\.|$|USING\b|CHANGING\b|TABLES\b|RAISING\b)"),
            def("function", 2, r"^\s*MODULE\s+(\w+)\s+(?:INPUT|OUTPUT)\b"),
        ],
        ends: vec![end(1, r"^\s*END(?:CLASS|INTERFACE)\b"), end(2, r"^\s*END(?:METHOD|FORM|FUNCTION|MODULE)\b")],
        calls: vec![
            call(Scope::Procedure, r"\bPERFORM\s+([\w/]+)"),
            call(Scope::Program, r"\bCALL\s+FUNCTION\s+'([\w/]+)'"),
            call(Scope::Program, r"\bSUBMIT\s+([\w/]+)"),
            call(Scope::Procedure, r"(?:=>|->)([\w/~]+)\s*\("),
            call(Scope::Procedure, r"\b([\w/]+)=>"),
        ],
        inclusions: vec![include(&["abap"], r"^\s*INCLUDE\s+([\w/]+)\s*(?:IF\s+FOUND\s*)?\.")],
        ..plain(Layout::Free, Comments { start: &["*"], inline: &["\""], ..Comments::default() }, Exports::Procedures)
    }
}

fn plsql() -> Language {
    const CREATE: &str = r"^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:NON)?EDITIONABLE\s+)?";
    const NAME: &str = r#"(?:"?[\w$#]+"?\.)?"?([\w$#]+)"#;
    Language {
        definitions: vec![
            def("module", 0, &format!(r"{CREATE}PACKAGE\s+(?:BODY\s+)?{NAME}")),
            def("class", 0, &format!(r"{CREATE}TYPE\s+(?:BODY\s+)?{NAME}")),
            def("function", 0, &format!(r"{CREATE}(?:PROCEDURE|FUNCTION|TRIGGER)\s+{NAME}")),
            def("function", 1, r"^\s*(?:(?:MEMBER|STATIC|CONSTRUCTOR)\s+)?(?:PROCEDURE|FUNCTION)\s+([\w$#]+)"),
        ],
        ends: vec![end(0, r"^\s*END\s+([\w$#]+)\s*;")],
        calls: vec![
            call(Scope::Procedure, r"(?:^|[^\w$#])([A-Z][\w$#]*)\s*\("),
            call(Scope::Procedure, r"^\s*(?:EXEC(?:UTE)?\s+|CALL\s+)?(?:[A-Z][\w$#]*\.)?([A-Z][\w$#]*)\s*;"),
        ],
        inclusions: vec![include(&["sql", "pks", "pkb", "pls", "prc", "fnc", "trg"], r"^\s*@@?([\w./-]+)")],
        ..plain(Layout::Free, Comments { inline: &["--"], block: Some(("/*", "*/")), ..Comments::default() }, Exports::Procedures)
    }
}

fn powerbuilder() -> Language {
    const ACCESS: &str = r"^\s*(?:(?:GLOBAL|PUBLIC|PRIVATE|PROTECTED)\s+)?";
    Language {
        // The types of the `forward` block are declared again after it.
        region: Some((regex(r"^\s*END\s+FORWARD\b"), regex(r"^\s*FORWARD\s*$"))),
        definitions: vec![
            Definition { in_region: true, ..def("class", 0, r"^\s*GLOBAL\s+TYPE\s+(\w+)\s+FROM\b") },
            def("class", 1, r"^\s*TYPE\s+(\w+)\s+FROM\s+\w+\s+WITHIN\b"),
            def("method", 1, &format!(r"{ACCESS}FUNCTION\s+\w+\s+(\w+)\s*\([^)]*\)[^;]*;")),
            def("method", 1, &format!(r"{ACCESS}SUBROUTINE\s+(\w+)\s*\([^)]*\)[^;]*;")),
            def("method", 1, r"^\s*EVENT\s+(?:TYPE\s+\w+\s+)?(\w+)\s*(?:\([^)]*\))?\s*;"),
            def("method", 1, r"^\s*ON\s+([\w.]+)\s*$"),
        ],
        ends: vec![end(1, r"^\s*END\s+(?:FUNCTION|SUBROUTINE|EVENT|ON)\b")],
        calls: vec![
            call(Scope::Procedure, r"(?:^|[^\w])([A-Z_]\w*)\s*\("),
            call(Scope::Procedure, r"\b(?:TRIGGER|POST)\s+(?:EVENT\s+)?(\w+)\s*\("),
        ],
        ..plain(Layout::Free, Comments { leading: Some(("forward prototypes", "end prototypes")), ..C_COMMENTS }, Exports::Procedures)
    }
}

fn vb6() -> Language {
    const ACCESS: &str = r"^\s*(?:(?:PUBLIC|PRIVATE|FRIEND|STATIC|GLOBAL|DEFAULT)\s+)*";
    Language {
        definitions: vec![
            def("module", 0, r#"^\s*ATTRIBUTE\s+VB_NAME\s*=\s*"(\w+)""#),
            def("class", 0, r"^\s*CLASS\s+(\w+)\s*$"),
            def("function", 1, &format!(r"{ACCESS}(?:SUB|FUNCTION)\s+(\w+)")),
            def("method", 1, &format!(r"{ACCESS}PROPERTY\s+(?:GET|LET|SET)\s+(\w+)")),
            def("struct", 1, &format!(r"{ACCESS}TYPE\s+(\w+)\s*$")),
            def("enum", 1, &format!(r"{ACCESS}ENUM\s+(\w+)\s*$")),
        ],
        ends: vec![end(0, r"^\s*END\s+CLASS\b"), end(1, r"^\s*END\s+(?:SUB|FUNCTION|PROPERTY|TYPE|ENUM)\b")],
        calls: vec![
            call(Scope::Procedure, r"\bCALL\s+(?:\w+\.)?(\w+)"),
            call(Scope::Procedure, r"^\s*(?:\w+\.)?([A-Z]\w*)(?:\s+[^=\s]|\s*$)"),
            call(Scope::Procedure, r"(?:^|\W)([A-Z]\w*)\s*\("),
        ],
        ..plain(Layout::Free, Comments { inline: &["'"], ..Comments::default() }, Exports::Procedures)
    }
}

fn xbase() -> Language {
    Language {
        file_module: FileModule::Always,
        definitions: vec![
            def("class", 1, r"^\s*(?:DEFINE\s+CLASS|CREATE\s+CLASS|CLASS)\s+(\w+)"),
            def("function", 2, r"^\s*(?:(?:STATIC|INIT|EXIT|PROTECTED|HIDDEN)\s+)?(?:FUNCTION|FUNC|PROCEDURE|PROC)\s+(\w+)"),
            def("method", 2, r"^\s*METHOD\s+(?:PROCEDURE\s+)?(\w+)\s*(?:\(.*\))?\s+CLASS\b"),
        ],
        ends: vec![end(1, r"^\s*(?:ENDDEFINE|ENDCLASS)\b"), end(2, r"^\s*(?:ENDFUNC|ENDPROC)\b")],
        calls: vec![call(Scope::Procedure, r"^\s*DO\s+(?:\w+/)*([A-Z_]\w*)"), applied()],
        inclusions: vec![
            include(&["ch", "h", "prg"], r#"^\s*#\s*INCLUDE\s+["']?([\w./\\-]+)"#),
            import(&["prg"], r"\bSET\s+PROCEDURE\s+TO\s+([\w./\\-]+)"),
        ],
        ..plain(Layout::Free, Comments { start: &["*"], inline: &["&&", "//"], block: Some(("/*", "*/")), leading: None }, Exports::Procedures)
    }
}

pub fn language(id: &str) -> Option<&'static Language> {
    static LANGUAGES: OnceLock<HashMap<&'static str, OnceLock<Language>>> = OnceLock::new();
    let cells = LANGUAGES.get_or_init(|| IDS.iter().map(|id| (*id, OnceLock::new())).collect());
    Some(cells.get(id)?.get_or_init(|| match id {
        "abap" => abap(),
        "bms" => bms(),
        "cobol" => cobol(),
        "dds" => dds(),
        "easytrieve" => easytrieve(),
        "hlasm" => hlasm(),
        "ibmi-cl" => ibmi_cl(),
        "ims" => ims(),
        "informix-4gl" => informix_4gl(),
        "jcl" => jcl(),
        "natural" => natural(),
        "pli" => pli(),
        "plsql" => plsql(),
        "powerbuilder" => powerbuilder(),
        "progress-abl" => progress_abl(),
        "rexx" => rexx(),
        "rpg" => rpg(),
        "sas" => sas(),
        "vb6" => vb6(),
        "xbase" => xbase(),
        other => unreachable!("legacy language {other} without rules"),
    }))
}
