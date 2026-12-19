/**
 * D0 — deterministic, explainable structural scoring (code-graph plan §5.1), then D1 weighted reciprocal-rank fusion
 * and D3 diversity. Every signal is cheap (path, passage text, the query plan); nothing here calls a model or reads
 * a file. The weights are calibrated once, offline, on `benchmarks/code-graph-cases.json` (lot K5), then stay fixed.
 */
import path from 'node:path';
import { isCodeSource } from './embedding-models.js';
import { identifierTerms, normalize, type QueryExpansion, type QueryPlan } from './query-plan.js';

const round = (value: number) => Math.round(value * 10000) / 10000;

/** What the query asks for: source code, documentation, or either. */
export type QueryTarget = 'code' | 'docs' | 'any';

/** Role of a file in its repository, as far as its path (and, for barrels, its passage) tells. */
export type FileRole = 'source' | 'test' | 'generated' | 'barrel' | 'docs' | 'config' | 'meta';

/** Where a query term occurs in a passage, best first. */
export type TermLocation = 'name' | 'signature' | 'heading' | 'doc' | 'body' | 'prose' | 'comment' | 'string';

/** Ranked lists fused by D1: the text branch, and the semantic branch (one list per embedding profile when several). */
export type ListName = 'text' | 'semantic' | 'semanticCode' | 'semanticDocs';

export interface ScoringWeights {
  rrfK: number;
  lists: Record<QueryTarget, Record<ListName, number>>;
  roles: Record<QueryTarget, Record<FileRole, number>>;
  locations: Record<TermLocation, number>;
  structure: number;
  definer: number;
  ontology: number;
  graph: number;
  fileDecay: number;
}

/**
 * Calibrated weights (K5, 28 code-graph cases FR/EN, frozen corpus a6f69f0). Kept few and round on purpose: with
 * 28 cases, a finer grid would fit the benchmark rather than the code. See docs/retrieval.md, "Ranking".
 */
export const SCORING_WEIGHTS: Readonly<ScoringWeights> = Object.freeze({
  /** RRF constant: the classic 60 (20 and 40 measured no better once D0 multiplies the fused score). */
  rrfK: 60,
  /** List weights of the fusion, by query target. `semanticCode` / `semanticDocs` are the two embedding profiles. */
  lists: {
    code: { text: 1, semantic: 1, semanticCode: 1, semanticDocs: 0.5 },
    any: { text: 1, semantic: 1, semanticCode: 1, semanticDocs: 1 },
    docs: { text: 1, semantic: 1, semanticCode: 0.5, semanticDocs: 1 },
  },
  /** Multiplier of each file role, by query target. A role the query names is never penalized. */
  roles: {
    code: { source: 1, test: 0.7, generated: 0.7, barrel: 0.8, docs: 0.6, config: 0.7, meta: 0.4 },
    any: { source: 1, test: 0.7, generated: 0.75, barrel: 0.85, docs: 0.7, config: 0.8, meta: 0.5 },
    docs: { source: 0.85, test: 0.75, generated: 0.7, barrel: 0.8, docs: 1, config: 0.8, meta: 0.8 },
  },
  /**
   * Weight of a query term by where it occurs: symbol name > signature > docstring > body > comment > string or log.
   * A passage whose terms are only in strings (UI labels, messages) is pushed down, not up.
   */
  locations: { name: 1, signature: 0.7, heading: 0.6, doc: 0.5, body: 0.3, prose: 0.3, comment: 0, string: -0.3 },
  /** Final multiplier: 1 + structure × location score (-0.3..1). */
  structure: 1,
  /** "Who calls / uses X": the passage or file that defines X is multiplied by this (usages are the answer). */
  definer: 0.5,
  /** Ontology: an `is_a` / `see_also` expansion adds this × its weight (0.5 at one hop, 0.25 at two) to the text score. */
  ontology: 0.4,
  /** Graph: 1 + graph × centrality, centrality = log(1 + backlinks) / log(1 + 32), capped at 1. */
  graph: 0.1,
  /** Diversity: the n-th passage of a file already shown is divided by 1 + n × fileDecay. */
  fileDecay: 0.5,
});

const DOC_CUES = new Set(['doc', 'docs', 'documentation', 'readme', 'guide', 'tutorial', 'tutoriel', 'manual', 'manuel',
  'changelog', 'wiki', 'faq', 'adr', 'howto']);
const CODE_CUES = new Set([
  // English
  'function', 'functions', 'method', 'methods', 'class', 'classes', 'implement', 'implements', 'implemented', 'implementation',
  'code', 'source', 'call', 'calls', 'called', 'caller', 'callers', 'module', 'modules', 'import', 'imports', 'depend', 'depends',
  'handler', 'handle', 'handles', 'parse', 'parses', 'struct', 'enum', 'trait', 'variable', 'constant', 'regex', 'returns',
  'throws', 'launch', 'launches', 'spawn', 'spawns', 'check', 'checks', 'validate', 'validates', 'compute', 'computes',
  // French
  'fonction', 'fonctions', 'methode', 'methodes', 'classe', 'implemente', 'implementee', 'implementation',
  'appelle', 'appellent', 'appel', 'appels', 'utilise', 'utilisent', 'dependent', 'lance', 'lancent', 'lancer',
  'verifie', 'verifiee', 'verifier', 'valider', 'valide', 'calcule', 'renvoie', 'retourne',
]);

/** Query target: explicit documentation words win, then identifiers, code words or code-like tokens. */
export function queryTarget(plan: Pick<QueryPlan, 'original' | 'intent'>): QueryTarget {
  const words = normalize(plan.original).split(' ');
  if (words.some(word => DOC_CUES.has(word))) return 'docs';
  if (plan.intent !== 'natural-language') return 'code';
  if (/[a-z][A-Z]|[A-Za-z]_[A-Za-z]|\w\(\)|\w\.(?:[cm]?[jt]sx?|rs|py|go|rb|php|java|cs|cpp|c|h)\b|::|=>/.test(plan.original)) return 'code';
  return words.some(word => CODE_CUES.has(word)) ? 'code' : 'any';
}

/**
 * Identifiers whose usages the query asks for ("who calls X", "which modules depend on x.ts", "qui appelle X"),
 * or none. For such a query the definition is not the answer: usages are.
 */
export function usageTargets(plan: Pick<QueryPlan, 'original'>): string[] {
  const query = plan.original;
  if (!/\b(?:callers?|dependents?|usages?|importers?|calls?|uses?|imports?|depends?\s+on|references?|appellent|appelle|utilisent|utilise|importent|importe|d[ée]pendent\s+de)\b/i.test(query)
    || !/\b(?:who|which|what|where|qui|quels?|quelles?|o[uù])\b|\b(?:callers?|dependents?|usages?|importers?)\b/i.test(query)) return [];
  return [...new Set(query.split(/[\s,;:!?'"()]+/).flatMap(token => {
    const file = /^([\w$-]+)\.(?:[cm]?[jt]sx?|rs|py|go|rb|php|java|cs|cpp|c|h)$/i.exec(token);
    if (file) return [file[1]!];
    return /[a-z][A-Z]|[A-Za-z]_[A-Za-z]/.test(token) ? [token.replace(/[^\w$]/g, '')] : [];
  }))];
}

const PROSE = /\.(?:md|mdx|mdc|markdown|rst|adoc|asciidoc|txt|org)$/i;
const CONFIG = /\.(?:json|jsonc|json5|ya?ml|toml|ini|cfg|conf|xml|plist|properties)$/i;
const META = /^(?:changelog|changes|history|news|releases?|release-notes|third[-_]party[-_]notices?|notices?|licen[cs]e|copying|authors|contributors|codeowners)(?:\.[\w.]+)?$/i;
const LOCK = /^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|go\.sum|composer\.lock|gemfile\.lock|poetry\.lock|uv\.lock|bun\.lockb?)$/i;
const TEST = /(?:^|\/)(?:__tests__|__mocks__|tests?|specs?|testdata|fixtures?|examples?)(?:\/|$)|[._-](?:test|spec)s?\.[^./]+$|(?:^|\/)test_[^/]+\.py$|_test\.go$/i;
const GENERATED = /(?:^|\/)(?:generated|__generated__|dist|build|out|target|vendor)(?:\/|$)|\.(?:generated|gen|min)\.[^./]+$|\.d\.ts$/i;
const BARREL = /^(?:index|mod|__init__)\.(?:[cm]?[jt]sx?|rs|py)$/i;

/** Role of a file. `excerpt` only serves to tell a barrel (re-exports only) from a real index module. */
export function fileRole(file: string, excerpt = ''): FileRole {
  const base = path.posix.basename(file);
  if (META.test(base) || LOCK.test(base)) return 'meta';
  if (TEST.test(file)) return 'test';
  if (GENERATED.test(file)) return 'generated';
  if (PROSE.test(base)) return 'docs';
  if (CONFIG.test(base)) return 'config';
  if (BARREL.test(base) && excerpt.trim()
    && excerpt.split('\n').filter(line => line.trim()).every(line => /^\s*(?:export|import|from|use|pub\s+use|mod|pub\s+mod)\b/.test(line))) {
    return 'barrel';
  }
  return isCodeSource(file) ? 'source' : 'docs';
}

/** Words that, in the query, lift the penalty of a role (the user asked for it). */
const ROLE_WORDS: Partial<Record<FileRole, RegExp>> = {
  test: /^(?:tests?|specs?|fixtures?|examples?|exemples?|mock|mocks)$/,
  meta: /^(?:changelog|changes|history|release|releases|license|licence|notice|notices|lock|lockfile|version|versions)$/,
  generated: /^(?:generated|genere|generes|dist|build)$/,
  config: /^(?:config|configuration|json|yaml|toml|settings|parametres|package)$/,
};

/** Role multiplier for a target; 1 when the query names the role. */
export function roleMultiplier(role: FileRole, target: QueryTarget, plan: Pick<QueryPlan, 'original'>,
  weights: ScoringWeights = SCORING_WEIGHTS): number {
  const words = ROLE_WORDS[role];
  if (words && normalize(plan.original).split(' ').some(word => words.test(word))) return 1;
  return weights.roles[target][role];
}

// ---- term location ----

const DEFINITION = /^\s*(?:(?:export|pub(?:\([\w:]+\))?|async|static|public|private|protected|default|abstract|final|override|inline|unsafe|extern|declare|readonly|virtual|internal|open|suspend|const)\s+)*(?:function\*?|class|interface|type|struct|enum|trait|impl(?:<[^>]*>)?|def|fn|func|module|namespace|object|record|macro_rules!)\s+(?:\([^)]*\)\s*)?([A-Za-z_$][\w$]*)/;
const BOUND = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/;
const METHOD = /^\s+(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*\*?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)?\s*(?::[^={]+)?(?:\{\s*)?$/;
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'await', 'new', 'else', 'do', 'try', 'function', 'typeof']);
const COMMENT = /^\s*(?:\/\/|#(?!\[|!)|--|\*|\/\*|<!--|;)/;
const DOC_COMMENT = /^\s*(?:\/\*\*|\*(?!\/)|\/\/\/|\/\/!|"""|''')/;
// A backslash only starts an escape: were it also an ordinary character, an unclosed string would take exponential time.
const STRING = /(['"`])(?:\\.|(?!\1)[^\\\r\n])*\1/g;
/** Removes string literals of several words: messages, labels, log lines (a one-token literal is a constant, like 'SIGTERM'). */
const withoutMessages = (line: string) => line.replace(STRING, literal => /\s/.test(literal) ? ' ' : literal);

/** Name of the symbol a passage line defines, if any. */
export function definedName(line: string): string | undefined {
  const match = DEFINITION.exec(line) ?? BOUND.exec(line);
  if (match) return match[1];
  const method = METHOD.exec(line);
  return method && !KEYWORDS.has(method[1]!) ? method[1] : undefined;
}

/** What a passage line contains, computed once per line (terms are then looked up, not re-parsed). */
interface LineFacts { words: Set<string>; code: Set<string>; kind: 'heading' | 'prose' | 'definition' | 'doc' | 'comment' | 'code'; name?: Set<string> }

const wordsOf = (text: string, code: boolean) => {
  const words = new Set(normalize(text).split(' '));
  if (code) for (const term of identifierTerms(text)) words.add(term);
  return words;
};

function lineFacts(line: string, code: boolean, docBlock: boolean): LineFacts {
  const words = wordsOf(line, code);
  if (!code) return { words, code: words, kind: /^\s{0,3}#{1,6}\s/.test(line) ? 'heading' : 'prose' };
  const name = definedName(line);
  if (name) return { words, code: words, kind: 'definition', name: new Set([...identifierTerms(name), normalize(name)]) };
  if (DOC_COMMENT.test(line) || (docBlock && COMMENT.test(line))) return { words, code: words, kind: 'doc' };
  if (COMMENT.test(line)) return { words, code: words, kind: 'comment' };
  const bare = withoutMessages(line);
  return { words, code: bare === line ? words : wordsOf(bare, true), kind: 'code' };
}

/** Where a term occurs in one line. A multi-word term (a phrase) is matched on the normalized line text. */
function lineLocation(facts: LineFacts, text: string, term: string): TermLocation | undefined {
  const phrase = term.includes(' ');
  if (phrase ? !text.includes(` ${term} `) : !facts.words.has(term)) return undefined;
  switch (facts.kind) {
    case 'heading': case 'prose': case 'doc': case 'comment': return facts.kind;
    case 'definition': return facts.name!.has(term) ? 'name' : 'signature';
    default: return phrase || facts.code.has(term) ? 'body' : 'string';
  }
}

export interface LocationScore {
  /** Mean, over the query terms found, of the weight of their best location in the passage (0 when none is found). */
  score: number;
  /** Best location found, for the explanation. */
  best?: TermLocation;
  /** Symbol defined by the passage, when its first definition line says so. */
  symbol?: string;
  /** Names defined by the passage (every definition line). */
  defines?: string[];
}

/**
 * Where the query terms occur in a passage. Terms are the plan's terms plus the identifier parts of the query; for
 * code, a line is a definition (name or signature), a doc comment (comment lines next to a definition), a comment,
 * a string or log message, or body. Markdown headings and prose are told apart for documents.
 */
export function locationScore(file: string, excerpt: string, plan: Pick<QueryPlan, 'terms' | 'original'>,
  weights: ScoringWeights = SCORING_WEIGHTS): LocationScore {
  const code = isCodeSource(file);
  const lines = excerpt.split('\n').slice(0, 80);
  const terms = [...new Set([...plan.terms, ...(code ? [...identifierTerms(plan.original)].filter(term => term.length > 2) : [])])];
  const defines: string[] = [];
  const docLines = new Set<number>();
  if (code) {
    lines.forEach((line, index) => {
      const name = definedName(line);
      if (!name) return;
      defines.push(name);
      for (let i = index - 1; i >= 0 && COMMENT.test(lines[i]!); i--) docLines.add(i);
      for (let i = index + 1; i < lines.length && DOC_COMMENT.test(lines[i]!); i++) docLines.add(i);
    });
  }
  const extra = defines.length ? { symbol: defines[0], defines } : {};
  if (!terms.length) return { score: 0, ...extra };
  const table = weights.locations;
  let total = 0, found = 0, best: TermLocation | undefined;
  const facts = lines.map((line, index) => lineFacts(line, code, docLines.has(index)));
  const texts = lines.map(line => ` ${normalize(line)} `);
  for (const term of terms) {
    let location: TermLocation | undefined;
    facts.forEach((fact, index) => {
      const here = lineLocation(fact, texts[index]!, term);
      if (here && (!location || table[here] > table[location])) location = here;
    });
    if (location) {
      total += Math.max(0, table[location]); found++;
      if (!best || table[location] > table[best]) best = location;
    }
  }
  // Normalized by all the query terms, so partial matches weigh less. Terms found only in strings (or comments) add
  // nothing; when they are the passage's only evidence, it takes the (negative) weight of its best location.
  const score = total > 0 ? total / terms.length : best ? Math.min(0, table[best]) : 0;
  return { score: round(score), ...(best ? { best } : {}), ...extra };
}

// ---- ontology and graph ----

/** Ontology score of a passage: the strongest `is_a` / `see_also` expansion it contains, times its weight. */
export function ontologyScore(text: string, expansions: readonly QueryExpansion[],
  weights: ScoringWeights = SCORING_WEIGHTS): { score: number; terms: string[] } {
  const padded = ` ${normalize(text)} `;
  const matched = expansions.filter(item => (item.relation === 'is_a' || item.relation === 'see_also')
    && padded.includes(` ${item.term} `));
  const weight = Math.max(0, ...matched.map(item => item.weight ?? (item.hops === 2 ? 0.25 : 0.5)));
  return { score: round(weights.ontology * weight), terms: [...new Set(matched.map(item => item.term))] };
}

/** Bounded centrality from a backlink count (no per-query graph walk): 0 without backlinks, 1 from 32 on. */
export function centrality(backlinks: number | undefined): number {
  if (!backlinks || backlinks < 1) return 0;
  return round(Math.min(1, Math.log1p(backlinks) / Math.log1p(32)));
}

/** Backlink counts of a corpus, when a code graph already holds them (never built for a search). */
export type BacklinkLookup = (file: string) => number | undefined;
const backlinkLookups = new WeakMap<object, BacklinkLookup>();
/** Lets the owner of a code graph expose its backlink counts to ranking, for one knowledge base. */
export function setBacklinkLookup(owner: object, lookup: BacklinkLookup | undefined): void {
  if (lookup) backlinkLookups.set(owner, lookup); else backlinkLookups.delete(owner);
}
export function backlinkLookup(owner: object): BacklinkLookup | undefined { return backlinkLookups.get(owner); }

// ---- fusion and diversity ----

/** D1: weighted reciprocal-rank fusion contribution of one list rank (1-based). */
export function rrf(rank: number, weight: number, weights: ScoringWeights = SCORING_WEIGHTS): number {
  return weight / (weights.rrfK + rank);
}

export interface Diversifiable { path: string; line: number; score: number; symbol?: string }

/**
 * D3: one passage per symbol, and files varied. Greedy: the best remaining passage is taken, its score divided by
 * 1 + n × fileDecay where n counts the passages of its file already taken; a second passage of the same symbol is
 * dropped. Returns the chosen passages with their file multiplier.
 */
export function diversify<T extends Diversifiable>(ranked: readonly T[], limit: number,
  weights: ScoringWeights = SCORING_WEIGHTS): Array<T & { fileMultiplier: number }> {
  const pool = [...ranked];
  const seenFiles = new Map<string, number>();
  const seenSymbols = new Set<string>();
  const output: Array<T & { fileMultiplier: number }> = [];
  const multiplier = (hit: T) => 1 / (1 + (seenFiles.get(hit.path) ?? 0) * weights.fileDecay);
  const order = (a: T, b: T) => b.score * multiplier(b) - a.score * multiplier(a) || a.path.localeCompare(b.path) || a.line - b.line;
  while (pool.length && output.length < limit) {
    pool.sort(order);
    const hit = pool.shift()!;
    if (hit.symbol) {
      const key = `${hit.path}\0${hit.symbol}`;
      if (seenSymbols.has(key)) continue;
      seenSymbols.add(key);
    }
    const factor = multiplier(hit);
    output.push({ ...hit, score: round(hit.score * factor), fileMultiplier: round(factor) });
    seenFiles.set(hit.path, (seenFiles.get(hit.path) ?? 0) + 1);
  }
  return output;
}

// ---- the whole ranking ----

/** Score decomposition of one result (shown with detail=locations). Text features first, then D0, D1 and D3. */
export interface ScoreDetails {
  coverage?: number; aliases?: number; definitions?: number; phrase?: number; title?: number; heading?: number;
  document?: number; path?: number; identifier?: number; symbolDefinition?: number; symbolPath?: number; coherence?: number;
  /** D0 ontology, in the text score: strongest is_a / see_also expansion found, times its weight. */
  ontology?: number;
  /** Usage query ("who calls X"): the passage calls, imports or references X. */
  usage?: number;
  /** Text score of the passage (sum of the text features above), before D0. */
  text?: number;
  /** D1: weighted reciprocal-rank fusion of the lists that returned the passage. */
  fusion?: number;
  /** D0 role of the file and its multiplier for the query target (definer penalty included). */
  role?: FileRole; roleMultiplier?: number;
  /** D0 location: best place of the query terms (symbol name > signature > docstring > body > comment, string). */
  location?: TermLocation; structure?: number;
  /** D0 graph: bounded centrality from backlinks, when a code graph is already loaded. */
  centrality?: number;
  /** D3: multiplier of the n-th passage of a file. */
  documentMultiplier?: number;
}

export interface RankableHit { path: string; line: number; excerpt: string; score: number; scoreDetails?: ScoreDetails; matchedTerms?: string[] }

export interface RankOptions { weights?: ScoringWeights; backlinks?: BacklinkLookup }

interface Candidate<T> { hit: T; end: number; ranks: Partial<Record<ListName, number>>; text?: T; semantic?: number }

const usagePatterns = new Map<string, RegExp>();
const usagePattern = (identifiers: readonly string[]) => {
  const key = identifiers.join('\0');
  let pattern = usagePatterns.get(key);
  if (!pattern) {
    pattern = new RegExp(`(?<![\\w$])(?:${identifiers.map(word => word.replace(/[$]/g, '\\$')).join('|')})(?![\\w$])`, 'i');
    if (usagePatterns.size > 64) usagePatterns.clear();
    usagePatterns.set(key, pattern);
  }
  return pattern;
};

/** True when a code passage uses one of the identifiers outside a definition, a comment or a message. */
export function usedIn(file: string, excerpt: string, identifiers: readonly string[]): boolean {
  if (!isCodeSource(file) || !identifiers.length) return false;
  const pattern = usagePattern(identifiers);
  return excerpt.split('\n').some(line => !COMMENT.test(line) && !definedName(line) && pattern.test(withoutMessages(line)));
}

const IDENTIFIER_FILE = /\.(?:[cm]?[jt]sx?|rs|py|go|rb|php|java|cs|cpp|c|h)$/i;

/**
 * D1, D0 then D3. Each list keeps its own order (text score, or the order of one embedding profile); passages of the
 * same place are merged (a text line inside a semantic passage joins it). The base score is the weighted RRF of the
 * lists (text mode: the text score itself); it is multiplied by the file role (and the definer penalty of a usage
 * query), the term location and the centrality; diversity then keeps one passage per symbol and varied files.
 */
export function rankPassages<T extends RankableHit>(plan: QueryPlan, mode: 'text' | 'semantic' | 'hybrid',
  lists: ReadonlyArray<{ name: ListName; hits: readonly T[] }>, limit: number, options: RankOptions = {}) {
  const weights = options.weights ?? SCORING_WEIGHTS;
  const target = queryTarget(plan);
  const listWeights = weights.lists[target];
  const usages = usageTargets(plan).map(word => word.toLowerCase());
  const byFile = new Map<string, Array<Candidate<T>>>();
  const order: Array<Candidate<T>> = [];
  // Semantic passages first, so text lines can join the passage that contains them.
  const sorted = [...lists].sort((a, b) => Number(a.name === 'text') - Number(b.name === 'text'));
  for (const list of sorted) {
    list.hits.forEach((hit, index) => {
      const end = hit.line + Math.max(1, hit.excerpt.split('\n').length) - 1;
      const existing = (byFile.get(hit.path) ?? []).find(item => list.name === 'text'
        ? item.hit.line <= hit.line && item.end >= hit.line : item.hit.line === hit.line);
      const candidate: Candidate<T> = existing ?? { hit, end, ranks: {} };
      if (!existing) { byFile.set(hit.path, [...(byFile.get(hit.path) ?? []), candidate]); order.push(candidate); }
      candidate.ranks[list.name] = Math.min(candidate.ranks[list.name] ?? Infinity, index + 1);
      if (list.name === 'text') candidate.text ??= hit; else candidate.semantic ??= hit.score;
    });
  }
  const scored = order.map(candidate => {
    const { hit, text } = candidate;
    const role = fileRole(hit.path, hit.excerpt);
    const location = locationScore(hit.path, hit.excerpt, plan, weights);
    // A usage query: the file named after the identifier, or a passage defining it, is the definition, not a usage.
    const stem = path.posix.basename(hit.path).replace(IDENTIFIER_FILE, '').toLowerCase();
    const definer = usages.length && (usages.includes(stem)
      || (location.defines ?? []).some(name => usages.includes(name.toLowerCase())));
    const multiplier = round(roleMultiplier(role, target, plan, weights) * (definer ? weights.definer : 1));
    const central = options.backlinks ? centrality(options.backlinks(hit.path)) : 0;
    const fusion = Object.entries(candidate.ranks).reduce((sum, [name, value]) => sum + rrf(value!, listWeights[name as ListName], weights), 0);
    const base = mode === 'text' ? text?.score ?? 0 : fusion;
    // ... and a code line using X (call, import, reference) is the answer: it weighs as a symbol name.
    const structure = definer ? Math.min(0, location.score)
      : usages.length && usedIn(hit.path, hit.excerpt, usages) ? Math.max(location.score, weights.locations.name) : location.score;
    const score = base * multiplier * (1 + weights.structure * structure) * (1 + weights.graph * central);
    const scoreDetails: ScoreDetails = {
      ...(text?.scoreDetails ?? {}), ...(text ? { text: text.score } : {}), ...(mode !== 'text' ? { fusion: round(fusion) } : {}),
      role, roleMultiplier: multiplier, ...(location.best ? { location: location.best } : {}), structure,
      ...(central ? { centrality: central } : {}),
    };
    const sources = [...new Set(Object.keys(candidate.ranks).map(name => name.startsWith('semantic') ? 'semantic' : name))];
    return { ...hit, ...(text?.matchedTerms ? { matchedTerms: text.matchedTerms } : {}), score: round(score), scoreDetails,
      ...(location.symbol ? { symbol: location.symbol } : {}),
      ...(mode === 'hybrid' ? { sources, ranks: { ...candidate.ranks } as Record<string, number>,
        sourceScores: { ...(text ? { text: text.score } : {}), ...(candidate.semantic !== undefined ? { semantic: candidate.semantic } : {}) } } : {}) };
  }).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line);
  return diversify(scored, limit, weights).map(({ fileMultiplier, symbol: _symbol, ...hit }) => ({ ...hit,
    scoreDetails: { ...hit.scoreDetails, documentMultiplier: fileMultiplier } }));
}
