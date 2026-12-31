//! What a call or an inclusion written with a bare name means among the files of the workspace.

use super::super::text::{dirname, extname, in_repo, join};
use super::super::{sort_references, Reference, Symbol};
use super::{languages, object_name, reach, stem, Exports, FileModule, Inclusion, Language, Reading, Site};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

/// Beyond this many files of the same name, a name says nothing: it stays unresolved, as in the other languages. One link per
/// candidate would grow with the square of the project.
const MAX_HOMONYMS: usize = 8;

#[derive(Clone, Copy, PartialEq)]
enum Role {
    /// The `module` of a file.
    Program,
    /// A cataloged procedure under its member name.
    Member,
    /// The same under the label of its `PROC` statement.
    Label,
    Procedure,
    /// A C or assembler function.
    Linked,
}

#[derive(Clone, Copy)]
struct Callable<'a> {
    path: &'a str,
    symbol: &'a Symbol,
    role: Role,
    language: &'static str,
}

impl Callable<'_> {
    fn target(&self) -> String {
        format!("{}#{}", self.path, self.symbol.qualified())
    }

    /// Whether `holder` (package, class, program, file without any of these) holds the procedure.
    fn held_by(&self, holder: &str) -> bool {
        match &self.symbol.parent {
            Some(parent) if parent.is_ascii() && holder.is_ascii() => {
                let Some(start) = parent.len().checked_sub(holder.len()) else { return false };
                parent[start..].eq_ignore_ascii_case(holder) && (start == 0 || parent[..start].ends_with('.'))
            }
            Some(parent) => {
                let parent = parent.to_lowercase();
                parent == holder || parent.strip_suffix(holder).is_some_and(|before| before.ends_with('.'))
            }
            None => object_name(self.path).to_lowercase() == holder,
        }
    }
}

/// What the files of a workspace offer to a call or an inclusion written with a bare name.
pub struct Catalogue<'a> {
    /// By upper-case name.
    callables: HashMap<String, Vec<Callable<'a>>>,
    /// Upper-case file name without extension → paths.
    files: HashMap<String, Vec<&'a str>>,
    paths: &'a HashSet<String>,
    tables: &'a HashMap<String, Vec<Symbol>>,
}

/// The file whose names are resolved.
struct Caller<'c> {
    path: &'c str,
    grammar: &'static str,
    language: &'static Language,
    symbols: &'c [Symbol],
    /// Positions of `symbols` by upper-case name.
    own: HashMap<String, Vec<usize>>,
    objects: &'c HashMap<String, Option<String>>,
    /// Files it includes for sure.
    included: Vec<String>,
}

enum Answer {
    /// Targets with their confidence.
    Links(Vec<(String, &'static str)>),
    /// Nothing outside the file or the language is meant.
    Known,
    /// Too many candidates to tell.
    Ambiguous,
    Unknown,
}

fn is_job(symbol: &Symbol) -> bool {
    symbol.signature.as_deref().and_then(|card| card.split_whitespace().nth(1))
        .is_some_and(|word| word.eq_ignore_ascii_case("JOB"))
}

fn extension(path: &str) -> String {
    extname(path).trim_start_matches('.').to_ascii_lowercase()
}

fn within(name: &str, holder: &str) -> bool {
    name.strip_prefix(holder).is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
}

/// RPG and CL are bound together.
fn same_family(left: &str, right: &str) -> bool {
    let family = |id| if id == "ibmi-cl" { "rpg" } else { id };
    family(left) == family(right)
}

/// How many of `folders` (lower case) the path of a file goes through.
fn shared_folders(path: &str, folders: &[String]) -> usize {
    let dir = dirname(path).to_lowercase();
    folders.iter().filter(|folder| dir.split('/').any(|name| name == folder.as_str())).count()
}

/// One link per target: sure when there is a single one.
fn links<'a, 'b: 'a>(targets: impl IntoIterator<Item = &'a Callable<'b>>, sure: bool) -> Answer {
    let mut names = BTreeSet::new();
    for target in targets {
        names.insert(target.target());
        if names.len() > MAX_HOMONYMS {
            return Answer::Ambiguous;
        }
    }
    let targets = names;
    if targets.is_empty() {
        return Answer::Unknown;
    }
    let confidence = if sure && targets.len() == 1 { "import" } else { "name" };
    Answer::Links(targets.into_iter().map(|target| (target, confidence)).collect())
}

/// A PL/SQL package body stands for its specification.
fn bodies(targets: Vec<Callable>) -> Vec<Callable> {
    let bodies: Vec<_> = targets.iter().copied().filter(|target| extension(target.path) != "pks").collect();
    if bodies.is_empty() { targets } else { bodies }
}

impl<'a> Catalogue<'a> {
    pub fn new(paths: &'a HashSet<String>, tables: &'a HashMap<String, Vec<Symbol>>) -> Self {
        let mut callables: HashMap<String, Vec<Callable>> = HashMap::new();
        let mut ordered: Vec<_> = tables.iter().collect();
        ordered.sort_unstable_by_key(|(path, _)| *path);
        for (path, symbols) in ordered {
            let id = languages::language_of(path, symbols);
            let language = id.and_then(languages::language);
            let mut add = |name: &str, symbol, role| {
                callables.entry(name.to_ascii_uppercase()).or_default()
                    .push(Callable { path, symbol, role, language: id.unwrap_or("") });
            };
            if id == Some("jcl") {
                // The procedures of a job are its own.
                if !symbols.iter().any(is_job) {
                    let mut procedures = symbols.iter().filter(|symbol| symbol.kind == "module" && symbol.parent.is_none());
                    if let Some(first) = procedures.next() {
                        add(object_name(path), first, Role::Member);
                        add(&first.name, first, Role::Label);
                    }
                    procedures.for_each(|symbol| add(&symbol.name, symbol, Role::Label));
                }
                continue;
            }
            for symbol in symbols {
                let role = match language {
                    Some(language) if symbol.kind == "module" && language.no_program.is_some() => Role::Program,
                    Some(language) if matches!(symbol.kind.as_str(), "function" | "method" | "macro" | "class")
                        && language.exports == Exports::Procedures => Role::Procedure,
                    None if symbol.kind == "function" && symbol.parent.is_none() && languages::linked(path)
                        && !symbol.signature.as_deref().is_some_and(|text| text.starts_with("static ")) => Role::Linked,
                    _ => continue,
                };
                add(&symbol.name, symbol, role);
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
        Self { callables, files, paths, tables }
    }

    fn named(&self, name: &str, role: Role) -> Vec<Callable<'a>> {
        self.callables.get(&name.to_ascii_uppercase()).into_iter().flatten()
            .filter(|target| target.role == role).copied().collect()
    }

    fn call(&self, caller: &Caller, site: &Site) -> Answer {
        let rule = &caller.language.calls[site.rule];
        let written = site.directory.is_some() || site.extension.is_some();
        let reach = if written { rule.reach & !(reach::OWN | reach::OTHERS | reach::AS_FUNCTION) } else { rule.reach };
        let itself = site.qualifier.as_ref().is_some_and(|object| languages::itself().is_match(object));
        if let Some(object) = site.qualifier.as_ref().filter(|_| !itself) {
            return self.member(caller, site, &object.to_lowercase(), rule.object);
        }
        if reach & reach::OWN != 0 {
            if let Some(answer) = self.own(caller, site, rule.kind) {
                return answer;
            }
        }
        if rule.except.as_ref().is_some_and(|except| except.is_match(&site.name)) {
            return Answer::Known;
        }
        if reach & (reach::PROGRAMS | reach::CATALOGED) != 0 {
            match self.program(caller, site, reach, rule.extensions) {
                Answer::Unknown => {}
                links => return links,
            }
        }
        if reach & reach::FUNCTIONS != 0 {
            let functions = self.named(&site.name, Role::Procedure).into_iter()
                .filter(|target| target.symbol.signature.as_deref().is_some_and(|text| languages::function_module().is_match(text)))
                .collect::<Vec<_>>();
            if let Some(own) = functions.iter().find(|target| target.path == caller.path) {
                return Answer::Links(vec![(own.target(), "local")]);
            }
            if !functions.is_empty() {
                return links(&functions, true);
            }
        }
        if reach & reach::LINKED != 0 {
            let functions = self.named(&site.name, Role::Linked);
            if !functions.is_empty() {
                return links(&functions, true);
            }
        }
        let mut others = Vec::new();
        if reach & reach::OTHERS != 0 {
            others = self.named(&site.name, Role::Procedure);
            others.retain(|target| rule.kind.map_or(target.symbol.kind != "class", |kind| kind == target.symbol.kind));
        }
        if reach & reach::AS_FUNCTION != 0 {
            others.extend(self.named(&site.name, Role::Program));
        }
        others.retain(|target| target.path != caller.path && same_family(target.language, caller.grammar));
        links(&bodies(others), false)
    }

    /// The procedure of the file, or of a file it includes, that the call sees first.
    fn own(&self, caller: &Caller, site: &Site, kind: Option<&str>) -> Option<Answer> {
        let answers = |symbol: &Symbol| match kind {
            Some(kind) => symbol.kind == kind,
            None => matches!(symbol.kind.as_str(), "function" | "method" | "macro" | "section"),
        };
        let own = caller.own.get(&site.name.to_ascii_uppercase()).into_iter().flatten()
            .map(|index| &caller.symbols[*index])
            .filter(|symbol| answers(symbol))
            .filter_map(|symbol| Some((caller.closeness(symbol, site.from.as_deref())?, symbol)))
            .reduce(|best, next| if next.0 > best.0 { next } else { best });
        if let Some((_, symbol)) = own {
            let target = format!("{}#{}", caller.path, symbol.qualified());
            return Some(if kind == Some("class") { Answer::Known } else { Answer::Links(vec![(target, "local")]) });
        }
        caller.included.iter().find_map(|path| {
            let symbol = self.tables.get(path)?.iter()
                .find(|symbol| symbol.name.eq_ignore_ascii_case(&site.name) && symbol.kind != "method" && answers(symbol))?;
            Some(Answer::Links(vec![(format!("{path}#{}", symbol.qualified()), "import")]))
        })
    }

    fn program(&self, caller: &Caller, site: &Site, reach: u8, extensions: &[&str]) -> Answer {
        let cataloged = reach & reach::CATALOGED != 0;
        let mut around = false;
        for symbol in caller.symbols {
            if symbol.kind != "module" || !symbol.name.eq_ignore_ascii_case(&site.name)
                || (if cataloged { is_job(symbol) } else { caller.language.no_program.is_none() }) {
                continue;
            }
            if !(symbol.range.start..=symbol.range.end).contains(&site.line) {
                return Answer::Links(vec![(format!("{}#{}", caller.path, symbol.qualified()), "local")]);
            }
            around = true;
        }
        let mut labelled = false;
        let mut targets = if cataloged {
            let members = self.named(&site.name, Role::Member);
            labelled = members.is_empty();
            if labelled { self.named(&site.name, Role::Label) } else { members }
        } else {
            self.named(&site.name, Role::Program)
        };
        targets.retain(|target| {
            let extension = extension(target.path);
            target.path != caller.path && if extensions.is_empty() {
                languages::language(target.language).is_none_or(|language| {
                    (target.language == caller.grammar || !language.own_programs)
                        && language.no_program.is_none_or(|none| !none.contains(&extension.as_str()))
                })
            } else {
                extensions.contains(&extension.as_str())
            }
        });
        if targets.is_empty() {
            return Answer::Unknown;
        }
        // A cataloged procedure may carry the label of the one it calls.
        let mut sure = !labelled && (cataloged || !around);
        if let Some(library) = &site.library {
            let library = [library.to_lowercase()];
            if targets.iter().any(|target| shared_folders(target.path, &library) > 0) {
                targets.retain(|target| shared_folders(target.path, &library) > 0);
            }
        }
        if let Some(extension) = &site.extension {
            let same = |target: &Callable| extname(target.path).eq_ignore_ascii_case(extension);
            if targets.iter().any(same) {
                targets.retain(same);
            }
        }
        if let Some(directory) = &site.directory {
            let directory = directory.replace('\\', "/").to_lowercase();
            let directory = directory.trim_start_matches(['.', '/']).trim_end_matches('/');
            let in_it = |target: &Callable| {
                let dir = dirname(target.path).to_lowercase();
                dir == directory || dir.strip_suffix(directory).is_some_and(|before| directory.is_empty() || before.ends_with('/'))
            };
            if targets.iter().any(in_it) {
                targets.retain(in_it);
            } else {
                sure = false;
            }
        }
        links(&targets, sure)
    }

    /// A call through a package, a class or an object.
    fn member(&self, caller: &Caller, site: &Site, holder: &str, object: bool) -> Answer {
        let holder = match caller.objects.get(holder) {
            Some(Some(class)) if object => class,
            _ => holder,
        };
        let mut targets = self.named(&site.name, Role::Procedure);
        targets.retain(|target| same_family(target.language, caller.grammar)
            && matches!(target.symbol.kind.as_str(), "function" | "method"));
        let held = bodies(targets.iter().copied().filter(|target| target.held_by(holder)).collect());
        if let Some(own) = held.iter().find(|target| target.path == caller.path) {
            return Answer::Links(vec![(own.target(), "local")]);
        }
        if !held.is_empty() {
            return links(&held, true);
        }
        if !object {
            targets.retain(|target| target.symbol.parent.is_none());
        } else if targets.iter().any(|target| target.symbol.kind == "method") {
            targets.retain(|target| target.symbol.kind == "method");
        }
        links(&bodies(targets), false)
    }

    /// Whether the file is a program of its own rather than a member to include.
    fn holds_program(&self, path: &str) -> bool {
        let Some(symbols) = self.tables.get(path) else { return false };
        let Some(id) = languages::language_of(path, symbols) else { return false };
        if id == "jcl" {
            return symbols.iter().any(is_job);
        }
        languages::language(id).is_some_and(|language| language.file_module == FileModule::No)
            && symbols.iter().any(|symbol| symbol.kind == "module")
    }

    /// Files of an inclusion, each weak or not; without any, the names it would have next to `path` in one weak link.
    fn inclusion(&self, path: &str, raw: &str, library: Option<&str>, rule: &Inclusion) -> Inclusions {
        let mut raw = raw.trim().trim_matches(['\'', '"']).replace('\\', "/").trim_start_matches('/').to_owned();
        if rule.dotted {
            raw = raw.replace('.', "/");
        }
        let dir = dirname(path);
        let allowed = |target: &str| target != path && !target.contains('#') && (rule.programs || !self.holds_program(target));
        let beside: Vec<String> = [join(&[dir.as_str(), &raw]), raw.clone()].iter().filter_map(|target| in_repo(target)).collect();
        if raw.contains('/') || extname(&raw).len() > 1 {
            if let Some(found) = beside.iter().find(|target| self.paths.contains(*target) && allowed(target)) {
                return Inclusions { name: String::new(), files: vec![(vec![found.clone()], false)] };
            }
        }
        // `LIB/QCPYSRC,MEMBER`, `LIBRARY(MEMBER)`, `dir/member.ext`: the member names the file.
        let mut folders: Vec<String> = raw.split(['/', ',', '(', ')'])
            .map(|part| part.trim().to_lowercase()).filter(|part| !matches!(part.as_str(), "" | "." | "..")).collect();
        folders.pop();
        let member = raw.trim_end_matches(')').rsplit(['/', ',', '(']).next().unwrap_or(&raw).trim();
        let written = Some(extension(member)).filter(|extension| !extension.is_empty());
        let name = if written.is_some() { stem(member) } else { member };
        if name.is_empty() {
            return Inclusions { name: String::new(), files: Vec::new() };
        }
        let as_path = raw.contains('/') && !raw.contains(',');
        folders.extend(library.map(str::to_lowercase));
        let mut itself = false;
        let mut found: Vec<_> = self.files.get(&name.to_ascii_uppercase()).into_iter().flatten()
            .filter_map(|target| {
                let extension = extension(target);
                let same = written.as_ref().is_none_or(|written| *written == extension);
                let rank = rule.extensions.iter().position(|kind| kind.contains(&extension.as_str()))
                    .or_else(|| (written.is_some() && same).then_some(0))?;
                itself |= *target == path;
                allowed(target).then(|| {
                    let shared = shared_folders(target, &folders);
                    let key = (!same, folders.len() - shared, rank, self.holds_program(target), dirname(target) != dir);
                    (key, *target)
                })
            })
            .collect();
        found.sort_unstable();
        if let Some(best) = found.first().map(|(key, _)| *key) {
            found.retain(|(key, _)| *key == best);
            if found.len() > MAX_HOMONYMS {
                return Inclusions { name: name.to_owned(), files: Vec::new() };
            }
            let weak = found.len() > 1 || best.0 || (as_path && best.1 > 0);
            return Inclusions { name: String::new(), files: found.iter().map(|(_, target)| (vec![(*target).to_owned()], weak)).collect() };
        }
        // An IMS database names itself.
        if itself && rule.programs {
            return Inclusions { name: name.to_owned(), files: Vec::new() };
        }
        let mut candidates: Vec<String> = if written.is_some() {
            beside
        } else {
            rule.extensions.iter().copied().flatten()
                .filter_map(|extension| in_repo(&join(&[dir.as_str(), &format!("{name}.{extension}")])))
                .collect()
        };
        candidates.retain(|target| !target.contains('#') && !self.paths.contains(target));
        candidates.dedup();
        let files = if candidates.is_empty() { Vec::new() } else { vec![(candidates, true)] };
        Inclusions { name: name.to_owned(), files }
    }
}

struct Inclusions {
    /// The member no file holds, empty when one does.
    name: String,
    files: Vec<(Vec<String>, bool)>,
}

impl Caller<'_> {
    /// How much of its scope a procedure shares with the caller; `None` when another program or class hides it.
    fn closeness(&self, symbol: &Symbol, from: Option<&str>) -> Option<usize> {
        let Some(parent) = symbol.parent.as_deref() else { return Some(0) };
        let from = from.unwrap_or("");
        let hidden = self.symbols.iter().any(|holder| {
            let holds = match holder.kind.as_str() {
                "class" => true,
                "module" => self.language.exports == Exports::Programs && !from.is_empty(),
                _ => false,
            };
            holds && {
                let holder = holder.qualified();
                within(parent, &holder) && !within(from, &holder)
            }
        });
        (!hidden).then(|| parent.split('.').zip(from.split('.')).take_while(|(left, right)| left == right).count())
    }
}

/// Calls and inclusions of a file, resolved in the workspace, and the names no file of it answers.
pub fn references(
    catalogue: &Catalogue,
    grammar: &'static str,
    path: &str,
    symbols: &[Symbol],
    reading: &Reading,
    limit: usize,
) -> (Vec<Reference>, Vec<String>) {
    let Some(language) = languages::language(grammar) else { return Default::default() };
    let mut unknown: BTreeSet<&str> = BTreeSet::new();
    let mut names: BTreeSet<String> = BTreeSet::new();
    let mut included: BTreeMap<(Vec<String>, &str), (usize, bool)> = BTreeMap::new();
    for (raw, library, line, rule) in &reading.inclusions {
        let rule = &language.inclusions[*rule];
        let found = catalogue.inclusion(path, raw, library.as_deref(), rule);
        if !found.name.is_empty() {
            names.insert(found.name);
        }
        for (to, weak) in found.files {
            included.entry((to, rule.kind)).or_insert((*line, weak));
        }
    }
    let mut own: HashMap<String, Vec<usize>> = HashMap::new();
    for (index, symbol) in symbols.iter().enumerate() {
        own.entry(symbol.name.to_ascii_uppercase()).or_default().push(index);
    }
    let caller = Caller {
        path, grammar, language, symbols, own,
        objects: &reading.objects,
        included: included.iter().filter(|(_, (_, weak))| !weak).map(|((to, _), _)| to[0].clone()).collect(),
    };
    let mut calls: BTreeMap<(String, Option<&str>), (usize, &'static str)> = BTreeMap::new();
    for site in &reading.calls {
        match catalogue.call(&caller, site) {
            Answer::Links(targets) => for (to, confidence) in targets {
                calls.entry((to, site.from.as_deref()))
                    .and_modify(|known| if known.1 == "name" { known.1 = confidence })
                    .or_insert((site.line, confidence));
            },
            Answer::Known => {}
            Answer::Ambiguous | Answer::Unknown => { unknown.insert(&site.name); }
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
        .collect();
    sort_references(&mut references);
    references.truncate(limit);
    references.extend(calls.into_iter().map(|((to, from), (line, confidence))| Reference {
        to: vec![to],
        kind: "call".into(),
        weak: false,
        confidence: confidence.into(),
        line,
        from: from.map(str::to_owned),
    }));
    sort_references(&mut references);
    names.extend(unknown.into_iter().map(str::to_owned));
    (references, names.into_iter().collect())
}
