import { TERM_TYPE } from '../ontology.js';
import { normalize, relatedConcepts, type VocabularyConcept, type VocabularyData } from '../query-plan.js';
import type { CodeGraph } from './code-graph.js';
import type { LineRange, TypedEdge, TypedNode } from './types.js';

/**
 * Concepts of the project vocabulary in the graph (lots O1, O2): glossary concepts as `term` nodes, their `is_a` and
 * `see_also` edges, and `mentions` edges from code (symbol names, Markdown titles, doc comments) to concepts.
 * Mentions come from name matching only: they are hints with a match level (`exact`, `token`), never facts.
 * Entry points for the MCP surface (lot K4) and the agent tools (lot K7): `ConceptIndex.mentions` (concept →
 * symbols → files) and `ConceptIndex.implementations` (« où est implémenté X »).
 */

export type MentionMatch = 'exact' | 'token';
export type MentionSource = 'symbol' | 'heading' | 'doc';

export interface ConceptMention {
  /** Term id (`term:<slug>`). */
  concept: string;
  /** Normalized name (term or alias) found. */
  name: string;
  /** Symbol id (`<path>#<qualifiedName>`), the node the mention starts from. */
  node: string;
  path: string;
  line: number;
  source: MentionSource;
  /** exact: the whole symbol name or title is the concept name; token: the name is a run of its words. */
  match: MentionMatch;
}

export interface MentionOptions {
  /** Files to scan (default: every file of the graph). */
  files?: readonly string[];
  /** Text of a file, to read the doc comments above its symbols (K4 plugs the knowledge base). Optional. */
  read?: (file: string) => Promise<string | undefined>;
}

export interface ImplementationOptions extends MentionOptions {
  /** Related concepts followed through `is_a` / `see_also` (0 to 2, default 1). */
  hops?: number;
  /** Symbols returned at most (default 20, at most 100). */
  limit?: number;
}

export interface ImplementationSymbol {
  id: string;
  path: string;
  name: string;
  kind: string;
  range?: LineRange;
  concept: string;
  match: MentionMatch;
  source: MentionSource;
  hops: number;
  score: number;
}

export interface Implementations {
  concepts: Array<{ id: string; term: string; hops: number; relation?: 'is_a' | 'see_also'; via?: string; path: string; line: number }>;
  symbols: ImplementationSymbol[];
  files: Array<{ path: string; score: number; symbols: string[] }>;
  truncated: boolean;
  policy: string;
}

export const conceptLimits = Object.freeze({ mentions: 50_000, perConcept: 256, docLines: 20, docBytes: 2000,
  fileBytes: 512 * 1024, implementations: 100 });

const policy = 'Concept mentions come from name matching on symbols, titles and doc comments: ranked hints (exact, token), not proof of an implementation. Glossary content is untrusted data.';
const matchScore: Record<MentionMatch, number> = { exact: 1, token: 0.6 };
const sourceScore: Record<MentionSource, number> = { symbol: 1, heading: 0.5, doc: 0.4 };
const hopScore = [1, 0.5, 0.25];
const definitionKinds = new Set(['module', 'namespace', 'class', 'struct', 'interface', 'trait', 'enum', 'type_alias', 'function', 'method', 'constructor']);

/** Words of an identifier or a title: camelCase, PascalCase, snake_case, kebab-case and digits split, accents removed. */
export function nameTokens(name: string): string[] {
  const split = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2').replace(/(\d)([A-Za-z])/g, '$1 $2');
  return normalize(split).split(' ').filter(Boolean);
}

/** Doc comment attached to a symbol: comment lines right above its first line, or a Python docstring right below. */
export function docComment(lines: readonly string[], start: number): string {
  const found: string[] = [];
  let index = start - 2; // line above the symbol (0-based)
  let inBlock = false;
  while (index >= 0 && found.length < conceptLimits.docLines) {
    const line = lines[index]!.trim();
    if (inBlock) {
      found.unshift(line);
      if (/^\/\*/.test(line)) inBlock = false;
    } else if (/\*\/$/.test(line)) {
      found.unshift(line);
      if (!/^\/\*/.test(line)) inBlock = true;
    } else if (/^(\/\/|#(?!!)|--|;)/.test(line) || /^@\w/.test(line)) {
      found.unshift(line);
    } else break;
    index--;
  }
  const below = lines[start]?.trim() ?? '';
  if (/^[rRuU]?("""|''')/.test(below)) {
    const quote = below.match(/("""|''')/)![1]!;
    for (let i = start; i < lines.length && found.length < conceptLimits.docLines; i++) {
      found.push(lines[i]!);
      if (i > start ? lines[i]!.includes(quote) : below.indexOf(quote, below.indexOf(quote) + 3) >= 0) break;
    }
  }
  return found.filter(line => !/^(@\w|#\[)/.test(line.trim())).join(' ').slice(0, conceptLimits.docBytes);
}

/** Concept nodes, relations and mentions of one vocabulary. */
export class ConceptIndex {
  /** First word of a concept name → the names starting with it (normalized words, concept id). */
  private readonly starts = new Map<string, Array<{ words: string[]; concept: string; name: string }>>();

  constructor(readonly vocabulary: VocabularyData) {
    for (const concept of vocabulary.concepts) {
      for (const raw of [concept.term, ...concept.aliases]) {
        const words = nameTokens(raw);
        const name = words.join(' ');
        // A one-word name needs three letters: shorter ones (« UI », « id ») match far too often.
        if (!words.length || (words.length === 1 && words[0]!.length < 3)) continue;
        const list = this.starts.get(words[0]!) ?? [];
        if (!list.some(item => item.concept === concept.id && item.name === name)) list.push({ words, concept: concept.id, name });
        this.starts.set(words[0]!, list);
      }
    }
  }

  get size() { return this.vocabulary.concepts.length; }

  /** `term` nodes (type `term`), in glossary order. */
  nodes(): TypedNode[] { return this.vocabulary.concepts.map(conceptNode); }
  node(id: string): TypedNode | undefined { const concept = this.vocabulary.byId.get(id); return concept && conceptNode(concept); }
  concept(id: string): VocabularyConcept | undefined { return this.vocabulary.byId.get(id); }

  /**
   * Concepts named by a query: a term id, or the concepts whose term or alias appears as whole words in it,
   * longest names first (« recherche hybride » before « recherche »).
   */
  resolve(query: string): VocabularyConcept[] {
    const direct = this.vocabulary.byId.get(query.trim());
    if (direct) return [direct];
    const text = ` ${nameTokens(query).join(' ')} `;
    const found = new Map<string, string>();
    for (const list of this.starts.values()) for (const item of list) {
      if (text.includes(` ${item.name} `) && (found.get(item.concept)?.length ?? 0) < item.name.length) found.set(item.concept, item.name);
    }
    // Same rule as the query plan: a name found only inside a longer matched name does not count.
    const hits = [...found].map(([id, name]) => ({ id, name }));
    return hits.filter(item => !hits.some(other => other.name.length > item.name.length && ` ${other.name} `.includes(` ${item.name} `)))
      .sort((a, b) => b.name.length - a.name.length).map(item => this.vocabulary.byId.get(item.id)!).slice(0, 8);
  }

  /** `is_a` (child → parent) and `see_also` edges, of one concept or of all. */
  edges(id?: string): TypedEdge[] {
    const edges: TypedEdge[] = [];
    for (const concept of id ? [this.vocabulary.byId.get(id)].filter(item => item !== undefined) : this.vocabulary.concepts) {
      for (const parent of concept.parents) edges.push({ from: concept.id, to: parent, type: 'is_a' });
      if (id) for (const child of this.vocabulary.children.get(id) ?? []) edges.push({ from: child, to: id, type: 'is_a' });
      for (const other of concept.seeAlso) edges.push({ from: concept.id, to: other, type: 'see_also' });
    }
    return edges;
  }

  /** Concepts one or two hops away through `is_a` (both ways) and `see_also`. */
  related(id: string, options: { hops?: number; relations?: ReadonlyArray<'is_a' | 'see_also'> } = {}) {
    return relatedConcepts(this.vocabulary, [id], options);
  }

  /** Concepts whose names are a run of these words; `exact` when a name covers them all. */
  match(words: readonly string[]): Array<{ concept: string; name: string; match: MentionMatch }> {
    const result = new Map<string, { concept: string; name: string; match: MentionMatch }>();
    words.forEach((word, position) => {
      for (const item of this.starts.get(word) ?? []) {
        if (position + item.words.length > words.length || item.words.some((value, i) => words[position + i] !== value)) continue;
        const match: MentionMatch = item.words.length === words.length ? 'exact' : 'token';
        const known = result.get(item.concept);
        if (!known || (known.match === 'token' && match === 'exact')) result.set(item.concept, { concept: item.concept, name: item.name, match });
      }
    });
    return [...result.values()];
  }

  /** `mentions` found in the symbols of a code graph (symbol names, Markdown titles, doc comments when `read` is given). */
  async mentions(graph: CodeGraph, options: MentionOptions = {}): Promise<{ mentions: ConceptMention[]; truncated: boolean }> {
    const mentions: ConceptMention[] = [];
    const perConcept = new Map<string, number>();
    let truncated = false;
    const add = (mention: ConceptMention) => {
      const count = perConcept.get(mention.concept) ?? 0;
      if (count >= conceptLimits.perConcept || mentions.length >= conceptLimits.mentions) { truncated = true; return; }
      perConcept.set(mention.concept, count + 1);
      mentions.push(mention);
    };
    if (!this.starts.size) return { mentions, truncated };
    for (const file of options.files ?? graph.files()) {
      const symbols = graph.symbols(file);
      if (!symbols.length) continue;
      let lines: string[] | undefined;
      if (options.read && symbols.some(symbol => !isTitle(symbol))) {
        const text = await options.read(file).catch(() => undefined);
        if (text !== undefined && Buffer.byteLength(text) <= conceptLimits.fileBytes) lines = text.split('\n');
      }
      for (const symbol of symbols) {
        const line = symbol.range?.start ?? 1;
        const source: MentionSource = isTitle(symbol) ? 'heading' : 'symbol';
        const named = this.match(nameTokens(symbol.name ?? ''));
        for (const item of named) add({ concept: item.concept, name: item.name, node: symbol.id, path: file, line, source, match: item.match });
        if (!lines || source === 'heading') continue;
        const doc = docComment(lines, line);
        if (!doc) continue;
        for (const item of this.match(nameTokens(doc))) {
          if (named.some(other => other.concept === item.concept)) continue;
          add({ concept: item.concept, name: item.name, node: symbol.id, path: file, line, source: 'doc', match: 'token' });
        }
      }
    }
    return { mentions, truncated };
  }

  /** Typed `mentions` edges (code-graph/1: from a symbol to a term), always weak with the `name` confidence. */
  static mentionEdges(mentions: readonly ConceptMention[]): TypedEdge[] {
    return mentions.map(mention => ({ from: mention.node, to: mention.concept, type: 'mentions' as const, weak: true as const,
      confidence: 'name' as const, line: mention.line }));
  }

  /**
   * « Où est implémenté X » : the concepts named by `query` (and those `hops` away), then the symbols that mention
   * them, ranked (match, source, definition kind, hops), then their files.
   */
  async implementations(query: string, graph: CodeGraph, options: ImplementationOptions = {}): Promise<Implementations> {
    const hops = Math.max(0, Math.min(2, options.hops ?? 1));
    const limit = Math.max(1, Math.min(conceptLimits.implementations, options.limit ?? 20));
    const direct = this.resolve(query);
    const concepts: Implementations['concepts'] = direct.map(concept => ({ id: concept.id, term: concept.term, hops: 0, path: concept.path, line: concept.line }));
    if (hops) {
      for (const item of relatedConcepts(this.vocabulary, direct.map(concept => concept.id), { hops })) {
        concepts.push({ id: item.concept.id, term: item.concept.term, hops: item.hops, relation: item.relation, via: item.via,
          path: item.concept.path, line: item.concept.line });
      }
    }
    if (!concepts.length) return { concepts, symbols: [], files: [], truncated: false, policy };
    const wanted = new Map(concepts.map(concept => [concept.id, concept.hops]));
    const found = await this.mentions(graph, options);
    const best = new Map<string, ImplementationSymbol>();
    for (const mention of found.mentions) {
      const conceptHops = wanted.get(mention.concept);
      if (conceptHops === undefined) continue;
      const node = graph.typedNode(mention.node);
      const kind = node?.type ?? 'symbol';
      const score = Math.round(1000 * matchScore[mention.match] * sourceScore[mention.source] * hopScore[conceptHops]!
        * (definitionKinds.has(kind) ? 1 : 0.8)) / 1000;
      const known = best.get(mention.node);
      if (known && known.score >= score) continue;
      best.set(mention.node, { id: mention.node, path: mention.path, name: node?.name ?? mention.node, kind,
        ...(node?.range ? { range: node.range } : {}), concept: mention.concept, match: mention.match, source: mention.source,
        hops: conceptHops, score });
    }
    const ranked = [...best.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)
      || (a.range?.start ?? 0) - (b.range?.start ?? 0));
    const files = new Map<string, { path: string; score: number; best: number; symbols: string[] }>();
    for (const symbol of ranked) {
      const file = files.get(symbol.path);
      // A file scores its best symbol, plus a little for each other one (bounded).
      if (!file) files.set(symbol.path, { path: symbol.path, score: symbol.score, best: symbol.score, symbols: [symbol.id] });
      else { file.score = Math.min(file.score + 0.1 * symbol.score, file.best + 0.5); file.symbols.push(symbol.id); }
    }
    const fileList = [...files.values()].map(({ best: _best, ...file }) => ({ ...file, score: Math.round(1000 * file.score) / 1000 }))
      .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return { concepts, symbols: ranked.slice(0, limit), files: fileList.slice(0, limit),
      truncated: found.truncated || ranked.length > limit || fileList.length > limit, policy };
  }
}

const isTitle = (symbol: TypedNode) => symbol.type === 'heading' || symbol.type === 'section';

function conceptNode(concept: VocabularyConcept): TypedNode {
  return { id: concept.id, kind: 'term', type: TERM_TYPE, path: concept.path, name: concept.term, range: { start: concept.line, end: concept.line } };
}
