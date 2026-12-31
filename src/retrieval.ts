import path from 'node:path';
import { inRepository, resolveRepository, type DeclaredRepository } from './repositories.js';
import { AikidoKnowledgeBase, fileId, type KnowledgeEntry, type SearchMatch } from './knowledge.js';
import { RETRIEVAL_TYPES, retrievalType, retrievalTypeFilter } from './ontology.js';
import { isExtractedDocument } from './documents.js';
import { contentFingerprint } from './work-view.js';
import { expandConcurrency, Semaphore } from './concurrency.js';

export const RETRIEVAL_PROPERTIES = {
  pathPrefix: { type: 'string', description: 'ROOT-relative file/subtree, no glob.' },
  repository: { type: 'string', description: 'Declared repo name/path.' },
  scope: { type: 'string', enum: ['all', 'memory', 'code'], default: 'all' },
  type: { type: 'string', enum: [...RETRIEVAL_TYPES] },
  extension: { type: 'string', description: 'Without dot.' },
  maxBytes: { type: 'integer', minimum: 2048, maximum: 262144, default: 16384, description: 'Total response UTF-8 bytes.' },
};
export const READ_PROPERTIES = {
  startLine: { type: 'integer', minimum: 1, description: '1-based inclusive; default 1.' },
  endLine: { type: 'integer', minimum: 1, description: 'Inclusive; default startLine+199.' },
  section: { type: 'string', description: 'Unique Markdown heading.' },
  full: { type: 'boolean', default: false, description: 'Whole file; no lines/section. Default budget 16 MiB.' },
  maxBytes: { type: 'integer', minimum: 2048, maximum: 16777216, default: 16384 },
};

/** One symbol of a code outline (code-graph/1 `symbol`). */
export interface OutlineSymbol { name: string; kind: string; range: { start: number; end: number }; parent?: string; signature?: string }

/**
 * Code view of a snapshot (lot K4), plugged by the runtime: symbols of a file (native `analyze`) and its graph
 * neighbours. Without it, outlines stay Markdown-only and `snap`/`expand` are refused.
 */
export interface CodeContext {
  symbols(file: string, content: string): Promise<readonly OutlineSymbol[] | undefined>;
  neighbors(file: string, limit: number): Promise<string[]>;
}

/** snap=symbol widens a hit to its innermost enclosing symbol up to this many lines (a default read window). */
export const SNAP_MAX_LINES = 200;
/** expand=graph: direct neighbours listed per result file. */
export const EXPAND_NEIGHBORS = 5;

interface Passage {
  startLine: number;
  endLine: number;
  content: string;
  truncated: boolean;
}
interface Heading {
  title: string;
  level: number;
  startLine: number;
  endLine: number;
}

export function integer(input: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = input[key] ?? fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** Multipliers whose neutral value is 1: shown only when they move the score. */
const NEUTRAL_MULTIPLIERS = new Set(['roleMultiplier', 'documentMultiplier']);

/**
 * Score decomposition as shown with detail=locations and excerpts (§5.1): the non-null fields only, numbers rounded
 * to 3 decimals (a zero, or a neutral multiplier of 1, is left out). Undefined when nothing remains.
 */
export function shownScoreDetails(details: unknown): Record<string, number | string> | undefined {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const shown: Record<string, number | string> = {};
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === 'string' && value) shown[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) {
      const rounded = Number(value.toFixed(3));
      if (rounded !== 0 && !(NEUTRAL_MULTIPLIERS.has(key) && rounded === 1)) shown[key] = rounded;
    }
  }
  return Object.keys(shown).length ? shown : undefined;
}

function optionalText(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be a non-empty string`);
  return value;
}

/** Legacy `type` of a search hit: a compatibility view of the ontology/1 registry (see src/ontology.ts). */
export function structureType(file: string): string {
  return retrievalType(file);
}

export function selection(input: Record<string, unknown>, memoryRoot = false,
  repositories: readonly DeclaredRepository[] = []): (entry: KnowledgeEntry) => boolean {
  const repository = input.repository === undefined ? undefined : resolveRepository(input.repository, repositories);
  const prefix = optionalText(input, 'pathPrefix')?.replace(/\/$/, '');
  if (prefix !== undefined && (prefix.startsWith('/') || prefix.includes('\\') ||
    prefix.split('/').some(part => !part || part === '.' || part === '..'))) throw new Error('pathPrefix must be a ROOT-relative file or directory');
  const scope = input.scope ?? 'all';
  if (!['all', 'memory', 'code'].includes(String(scope))) throw new Error('scope must be all, memory or code');
  const type = optionalText(input, 'type');
  const ofType = type === undefined ? undefined : retrievalTypeFilter(type);
  const extension = optionalText(input, 'extension');
  if (extension && !/^[a-z0-9]+$/i.test(extension)) throw new Error('extension must omit the leading dot');
  return entry => {
    const memory = memoryRoot || entry.path.startsWith('.aikido/') || entry.path === 'index.md';
    return (!prefix || entry.path === prefix || entry.path.startsWith(`${prefix}/`)) &&
      (!repository || inRepository(entry.path, repository, repositories)) &&
      (scope === 'all' || (scope === 'memory' ? memory : !memory)) &&
      (!ofType || ofType(entry.path)) &&
      (!extension || path.posix.extname(entry.path).slice(1).toLowerCase() === extension.toLowerCase());
  };
}

export function documentLines(content: string): string[] {
  if (!content) return [];
  const lines = content.split('\n');
  if (content.endsWith('\n')) lines.pop();
  return lines;
}

function header(lines: string[]): Passage {
  let end = 0;
  if (lines[0]?.replace(/\r$/, '') === '---') {
    const close = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\r?$/.test(line));
    end = close < 0 ? lines.length : close + 1;
  } else {
    while (end < lines.length && (!lines[end].trim() || /^(# |>\s)/.test(lines[end]))) end++;
  }
  const selected: string[] = [];
  for (const line of lines.slice(0, Math.min(end, 40))) {
    if (Buffer.byteLength([...selected, line].join('\n')) > 4096) break;
    selected.push(line);
  }
  return { startLine: selected.length ? 1 : 0, endLine: selected.length,
    content: selected.join('\n'), truncated: selected.length < end };
}

function headings(lines: string[], headerEnd: number): Heading[] {
  const result: Heading[] = [];
  let fence: { char: string; length: number } | undefined;
  for (let index = headerEnd; index < lines.length; index++) {
    const line = lines[index].replace(/\r$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = { char: marker[1][0], length: marker[1].length };
      else if (marker[1][0] === fence.char && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    const match = /^ {0,3}(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (match) result.push({ title: match[2].replace(/\s+#+\s*$/, ''), level: match[1].length, startLine: index + 1, endLine: lines.length });
    else if (index > headerEnd && /^ {0,3}(=+|-+)\s*$/.test(line) && lines[index - 1].trim()) {
      result.push({ title: lines[index - 1].trim(), level: line.trim()[0] === '=' ? 1 : 2, startLine: index, endLine: lines.length });
    }
  }
  for (let i = 0; i < result.length; i++) {
    const next = result.slice(i + 1).find(item => item.level <= result[i].level);
    if (next) result[i].endLine = next.startLine - 1;
  }
  return result;
}

type QueryPlanLike = { terms?: unknown; expansions?: Array<{ term: string; relation: string; concept: string; path: string; line: number }>; warnings?: unknown };

type RerankLike = { status?: unknown; model?: unknown; candidates?: unknown; budgetMs?: unknown; ms?: unknown;
  firstFromRank?: unknown; error?: unknown; install?: unknown };

/**
 * K9b: what the client is told of the optional reranker (`metadata.rerank`), at every detail level: applied or not,
 * why not (the D0 order is then kept) and how long it took. Absent when the reranker was not asked for.
 */
export function shownRerank(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const rerank = value as RerankLike;
  const reason = rerank.status === 'timeout' ? `budget ${rerank.budgetMs} ms exceeded (the first search also loads the model)`
    : rerank.status === 'model-missing' ? `install: ${rerank.install}`
      : rerank.status === 'busy' ? 'reranker queue full'
        : rerank.status === 'skipped' ? 'fewer than 2 candidates' : typeof rerank.error === 'string' ? rerank.error : undefined;
  return { status: rerank.status, ...(rerank.model ? { model: rerank.model } : {}),
    ms: typeof rerank.ms === 'number' ? Math.round(rerank.ms) : rerank.ms,
    ...(rerank.status === 'applied' ? { candidates: rerank.candidates, firstFromRank: rerank.firstFromRank } : { order: 'D0' }),
    ...(reason ? { reason } : {}) };
}

function compactMetadata(extra: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of ['engine', 'model', 'status', 'error', 'index', 'chunks', 'embedded', 'skippedChunks']) if (extra[key] !== undefined) result[key] = extra[key];
  const plan = extra.queryPlan as QueryPlanLike | undefined;
  if (plan && typeof plan === 'object') {
    result.query = {
      terms: plan.terms,
      ...(plan.expansions?.length ? { expansions: plan.expansions.map(item => ({ term: item.term, concept: item.concept, relation: item.relation, source: `${item.path}:${item.line}` })) } : {}),
      ...(Array.isArray(plan.warnings) && plan.warnings.length ? { warnings: plan.warnings } : {}),
    };
  }
  const rerank = shownRerank(extra.rerank);
  if (rerank) result.rerank = rerank;
  if (Array.isArray(extra.branches) && extra.branches.length > 1 || (Array.isArray(extra.branches) && extra.branches.some(branch => (branch as Record<string, unknown>).status !== 'ok'))) {
    result.branches = (extra.branches as Array<Record<string, unknown>>).map(branch => ({ mode: branch.mode, status: branch.status,
      ms: typeof branch.ms === 'number' ? Math.round(branch.ms) : branch.ms, count: branch.count, ...(branch.error ? { error: branch.error } : {}) }));
  }
  return result;
}

export class Retrieval {
  private readonly immutableLineCounts = new Map<string, number>();
  /** Code view of this corpus (symbols, graph); set by the runtime for snapshots. */
  code?: CodeContext;

  constructor(private readonly knowledge: AikidoKnowledgeBase,
    private readonly responseMetadata: Record<string, unknown> = {}) {}

  /**
   * In a work session, the `sha256` to send back as `base` when writing the file; undefined elsewhere, and for a text
   * that is not the file itself (extracted Office or PDF text, metadata-only files).
   */
  private writeBase(entry: KnowledgeEntry, content: string): string | undefined {
    const provenance = this.responseMetadata.provenance as { work?: unknown } | undefined;
    return provenance?.work && !entry.metadata && !isExtractedDocument(entry.path) ? contentFingerprint(content) : undefined;
  }

  private json(value: object, maxBytes?: number, compact = false): string {
    const metadata = compact
      ? (this.responseMetadata.snapshotId ? { snapshotId: this.responseMetadata.snapshotId } : {})
      : this.responseMetadata;
    const json = JSON.stringify({ ...value, ...metadata });
    if (maxBytes !== undefined && Buffer.byteLength(json) > maxBytes) {
      throw new Error('Response exceeds maxBytes; increase the response budget');
    }
    return json;
  }

  private async document(id: string) {
    const { entry, content, modified } = await this.knowledge.read(id);
    if (content.includes('\0')) throw new Error(`Binary content is not readable: ${entry.path}`);
    const lines = documentLines(content);
    const head = header(lines);
    const frontmatterEnd = lines[0]?.replace(/\r$/, '') === '---'
      ? lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\r?$/.test(line)) + 1 : 0;
    const outline = /\.(md|mdx|mdc)$/i.test(entry.path) ? headings(lines, frontmatterEnd || 0) : [];
    const check = /(^|\n)(?:last[-_]check):/.test(head.content);
    const metadata = {
      ...entry, file_id: fileId(entry.path), name: path.posix.basename(entry.path),
      type: structureType(entry.path), extension: path.posix.extname(entry.path).slice(1),
      size_bytes: Buffer.byteLength(content), lines: lines.length, modified,
      check_status: (!this.knowledge.isMemoryRoot && !entry.path.startsWith('.aikido/')) || !/\.(md|mdx|mdc)$/i.test(entry.path) ? 'N/A'
        : check ? 'present' : head.truncated ? 'unknown-truncated-header' : frontmatterEnd ? 'no-lastcheck' : 'no-header',
      header: head,
    };
    return { entry, metadata, outline, lines, content };
  }

  async list(input: Record<string, unknown>, kind?: KnowledgeEntry['kind']) {
    const limit = integer(input, 'limit', 25, 1, 100);
    const offset = integer(input, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const maxBytes = integer(input, 'maxBytes', 16384, 2048, 262144);
    const query = optionalText(input, 'query');
    await this.knowledge.refresh();
    const filter = selection(input, this.knowledge.isMemoryRoot, this.knowledge.config.repositories);
    const entries = this.knowledge.list(kind, query).filter(filter);
    const output: { count: number; total: number; offset: number; nextOffset: number | null; truncated: boolean; entries: unknown[] } =
      { count: 0, total: entries.length, offset, nextOffset: null, truncated: false, entries: [] };
    for (const entry of entries.slice(offset, offset + limit)) {
      output.entries.push((await this.document(entry.path)).metadata);
      output.count = output.entries.length;
      output.nextOffset = offset + output.count < entries.length ? offset + output.count : null;
      output.truncated = output.nextOffset !== null;
      if (Buffer.byteLength(this.json(output)) > maxBytes) {
        output.entries.pop();
        output.count--;
        break;
      }
    }
    output.nextOffset = offset + output.count < entries.length ? offset + output.count : null;
    output.truncated = output.nextOffset !== null;
    if (!output.count && offset < entries.length) throw new Error('Metadata exceeds maxBytes; increase the response budget');
    return this.json(output, maxBytes);
  }

  async read(input: Record<string, unknown>, id: string): Promise<string> {
    const operation = input.operation ?? 'read';
    if (!['read', 'metadata', 'outline'].includes(String(operation))) throw new Error('Invalid retrieval operation');
    const full = input.full ?? false;
    if (typeof full !== 'boolean') throw new Error('full must be boolean');
    const section = optionalText(input, 'section');
    if ((section && (input.startLine !== undefined || input.endLine !== undefined)) ||
      (full && (section || input.startLine !== undefined || input.endLine !== undefined))) throw new Error('Choose full, section or a line range, not multiple selectors');
    const maxBytes = integer(input, 'maxBytes', full ? 16777216 : 16384, 2048, 16777216);
    await this.knowledge.refresh();
    const document = await this.document(id);
    const sha256 = operation === 'outline' ? undefined : this.writeBase(document.entry, document.content);
    if (operation === 'metadata') return this.json({ ...document.metadata, ...(sha256 ? { sha256 } : {}) }, maxBytes);
    if (input.detail === 'signatures' && operation !== 'outline') throw new Error('detail=signatures requires operation=outline');
    if (operation === 'outline' && !/\.(md|mdx|mdc)$/i.test(document.metadata.path) && this.code) {
      return this.codeOutline(input, document, maxBytes);
    }
    if (operation === 'outline') {
      const offset = integer(input, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = integer(input, 'limit', 25, 1, 100);
      const entries = document.outline.slice(offset, offset + limit);
      const result = { document: document.metadata, count: entries.length, total: document.outline.length,
        nextOffset: offset + entries.length < document.outline.length ? offset + entries.length : null, headings: entries };
      while (Buffer.byteLength(this.json(result)) > maxBytes && result.headings.length) {
        result.headings.pop(); result.count--;
        result.nextOffset = offset + result.count;
      }
      if (!result.count && offset < result.total) throw new Error('Outline metadata exceeds maxBytes; increase the response budget');
      return this.json(result, maxBytes);
    }
    let start = integer(input, 'startLine', 1, 1, Number.MAX_SAFE_INTEGER);
    let end = integer(input, 'endLine', full ? Math.max(1, document.lines.length) : start + 199, start, Number.MAX_SAFE_INTEGER);
    if (section) {
      const matches = document.outline.filter(item => item.title === section);
      if (matches.length !== 1) throw new Error(`Section ${JSON.stringify(section)} ${matches.length ? 'is ambiguous; use outline and line ranges' : 'was not found'}`);
      start = matches[0].startLine; end = matches[0].endLine;
    }
    if (start > Math.max(1, document.lines.length)) throw new Error('startLine exceeds document length');
    end = Math.min(end, document.lines.length);
    const selected = document.lines.slice(start - 1, end);
    // KM5: the header is returned by operation=metadata; a read keeps only the snapshotId.
    const { header: _header, ...readMetadata } = document.metadata;
    const result = { document: { ...readMetadata, ...(sha256 ? { sha256 } : {}) }, startLine: start, endLine: end, content: '',
      truncated: false, hasMore: end < document.lines.length, nextLine: end < document.lines.length ? end + 1 : null };
    while (true) {
      result.content = full && selected.length === document.lines.length ? document.content : selected.join('\n');
      result.endLine = selected.length ? start + selected.length - 1 : 0;
      result.truncated = result.endLine < end;
      result.hasMore = result.endLine < document.lines.length;
      result.nextLine = result.hasMore ? Math.max(start, result.endLine + 1) : null;
      if (Buffer.byteLength(this.json(result, undefined, true)) <= maxBytes) break;
      if (!selected.length) throw new Error('Document metadata exceeds maxBytes; increase the response budget');
      selected.pop();
      if (!selected.length) throw new Error('A document line exceeds maxBytes; increase the response budget');
    }
    return this.json(result, maxBytes, true);
  }

  /** Outline of a code file: its symbols from the native analysis, with signatures when detail=signatures. */
  private async codeOutline(input: Record<string, unknown>, document: Awaited<ReturnType<Retrieval['document']>>, maxBytes: number) {
    const offset = integer(input, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = integer(input, 'limit', 25, 1, 100);
    const signatures = input.detail === 'signatures';
    const all = await this.code!.symbols(document.metadata.path, document.content) ?? [];
    const symbols = all.slice(offset, offset + limit).map(symbol => ({ name: symbol.name, kind: symbol.kind,
      startLine: symbol.range.start, endLine: symbol.range.end, ...(symbol.parent ? { parent: symbol.parent } : {}),
      ...(signatures && symbol.signature ? { signature: symbol.signature } : {}) }));
    const { header: _header, ...metadata } = document.metadata;
    const result = { document: metadata, count: symbols.length, total: all.length,
      nextOffset: offset + symbols.length < all.length ? offset + symbols.length : null, headings: [] as unknown[], symbols };
    while (Buffer.byteLength(this.json(result)) > maxBytes && result.symbols.length) {
      result.symbols.pop(); result.count--;
      result.nextOffset = offset + result.count;
    }
    if (!result.count && offset < result.total) throw new Error('Outline metadata exceeds maxBytes; increase the response budget');
    return this.json(result, maxBytes);
  }

  /**
   * snap=symbol (A3): each hit is widened to the innermost symbol that encloses it, when that symbol spans at most
   * SNAP_MAX_LINES lines. Hits outside any symbol, or in files without analysis, stay as they are.
   */
  private async snapped<T extends SearchMatch>(matches: T[]): Promise<Array<T & { endLine?: number; symbol?: string }>> {
    const symbols = new Map<string, readonly OutlineSymbol[]>();
    const output: Array<T & { endLine?: number; symbol?: string }> = [];
    for (const hit of matches) {
      let list = symbols.get(hit.path);
      if (!list) {
        list = [];
        if (!hit.metadata) {
          const { content } = await this.knowledge.read(hit.path);
          list = await this.code!.symbols(hit.path, content).catch(() => undefined) ?? [];
        }
        symbols.set(hit.path, list);
      }
      const enclosing = list.filter(symbol => symbol.range.start <= hit.line && symbol.range.end >= hit.line
        && symbol.range.end - symbol.range.start < SNAP_MAX_LINES)
        .sort((a, b) => (a.range.end - a.range.start) - (b.range.end - b.range.start))[0];
      output.push(enclosing ? { ...hit, line: enclosing.range.start, endLine: enclosing.range.end,
        symbol: enclosing.parent ? `${enclosing.parent}.${enclosing.name}` : enclosing.name } : hit);
    }
    return output;
  }

  async search(input: Record<string, unknown>, found: Array<SearchMatch & { score?: number }>, extra: Record<string, unknown>): Promise<string> {
    if (input.snap !== undefined && input.snap !== 'symbol') throw new Error('snap must be symbol');
    if (input.expand !== undefined && input.expand !== 'graph') throw new Error('expand must be graph');
    if ((input.snap !== undefined || input.expand !== undefined) && !this.code) throw new Error('snap and expand need the code graph of a snapshot');
    const matches = input.snap === 'symbol' ? await this.snapped(found) : found;
    const detail = input.detail ?? (input.contextLines !== undefined ? 'excerpts' : 'compact');
    if (detail !== 'compact' && detail !== 'locations' && detail !== 'excerpts') throw new Error('detail must be compact, locations or excerpts');
    if (detail === 'compact' || detail === 'locations') {
      if (input.contextLines !== undefined) throw new Error('contextLines requires detail=excerpts; use aikido_file ranges with contextLines');
      return this.locations(input, matches, extra, detail === 'compact');
    }
    return this.excerpts(input, matches, extra);
  }

  // Token-frugal default: where to look, not what is there. Passages are fetched afterwards in one aikido_file ranges batch.
  private async locations(input: Record<string, unknown>, matches: Array<SearchMatch & { score?: number; matchedTerms?: string[]; endLine?: number; symbol?: string; scoreDetails?: unknown }>, extra: Record<string, unknown>, compact = false): Promise<string> {
    const limit = integer(input, 'limit', 25, 1, 100);
    const maxBytes = integer(input, 'maxBytes', 16384, 2048, 262144);
    const head = compactMetadata(extra);
    type Located = { path: string; lines: number; score?: number; scoreDetails?: Record<string, number | string>; hits: Array<number | [number, number]>; terms?: string[];
      contentStatus?: 'metadata-only'; symbols?: string[]; neighbors?: string[] };
    const expand = input.expand === 'graph';
    // expand=graph: the neighbours of every candidate file are fetched concurrently (bounded), then read in order.
    const neighbours = new Map<string, Promise<string[]>>();
    if (expand) {
      const pool = new Semaphore(expandConcurrency());
      for (const file of new Set(matches.map(hit => hit.path))) {
        const pending = pool.run(() => this.code!.neighbors(file, EXPAND_NEIGHBORS));
        pending.catch(() => undefined);
        neighbours.set(file, pending);
      }
    }
    const files: Located[] = [];
    const byPath = new Map<string, Located>();
    const sizes = this.knowledge.immutable ? this.immutableLineCounts : new Map<string, number>();
    let hits = 0, omitted = matches.length > limit;
    const warnings = {
      ...(extra.status && extra.status !== 'ok' ? { status: extra.status } : {}),
      ...(extra.error ? { error: extra.error } : {}),
      ...(Array.isArray(extra.branches) && extra.branches.some(branch => branch.status !== 'ok')
        ? { branches: extra.branches.filter(branch => branch.status !== 'ok').map(branch => ({ mode: branch.mode, status: branch.status, error: branch.error })) } : {}),
      ...(Array.isArray((extra.queryPlan as QueryPlanLike | undefined)?.warnings)
        && ((extra.queryPlan as QueryPlanLike).warnings as unknown[]).length ? { warnings: (extra.queryPlan as QueryPlanLike).warnings } : {}),
      ...(extra.rerank ? { rerank: shownRerank(extra.rerank) } : {}),
    };
    const output = () => compact ? { ...warnings, ...(omitted ? { truncated: true } : {}),
      results: files.map(file => ({ path: file.path, ...(file.contentStatus ? { contentStatus: file.contentStatus } : {}), ranges: [...file.hits]
        .map(item => Array.isArray(item) ? item : [item, item]).sort((a, b) => a[0] - b[0]),
        ...(file.symbols ? { symbols: file.symbols } : {}), ...(file.neighbors ? { neighbors: file.neighbors } : {}) })) }
      : { ...head, count: hits, files: files.length, truncated: omitted,
        results: files.map(file => ({ ...file, hits: [...file.hits].sort((a, b) => (Array.isArray(a) ? a[0] : a) - (Array.isArray(b) ? b[0] : b)) })) };
    for (const hit of matches) {
      if (hits >= limit) { omitted = true; break; }
      let total = sizes.get(hit.path);
      if (total === undefined) {
        const { content } = await this.knowledge.read(hit.path);
        total = documentLines(content).length;
        sizes.set(hit.path, total);
      }
      if (hit.line < 1 || hit.line > total) throw new Error('Search engine returned an invalid source line');
      const end = Math.min(total, hit.endLine ?? hit.line + Math.max(1, documentLines(hit.excerpt).length) - 1);
      let file = byPath.get(hit.path);
      const created = !file;
      // detail=locations: the decomposition of the file's best passage (the first one, results being ranked).
      const details = compact ? undefined : shownScoreDetails(hit.scoreDetails);
      if (!file) {
        file = { path: hit.path, lines: total, ...(typeof hit.score === 'number' ? { score: Number(hit.score.toFixed(4)) } : {}),
          ...(details ? { scoreDetails: details } : {}), hits: [],
          ...(hit.metadata ? { contentStatus: hit.metadata.contentStatus } : {}),
          ...(expand ? { neighbors: await neighbours.get(hit.path)! } : {}) };
        byPath.set(hit.path, file); files.push(file);
      }
      if (file.hits.some(item => Array.isArray(item) ? item[0] <= hit.line && item[1] >= end : item === hit.line && end === hit.line)) continue;
      const previousTerms = file.terms;
      const previousSymbols = file.symbols;
      if (hit.symbol) file.symbols = [...new Set([...(file.symbols ?? []), hit.symbol])];
      file.hits.push(end > hit.line ? [hit.line, end] : hit.line);
      if (Array.isArray(hit.matchedTerms) && hit.matchedTerms.length) file.terms = [...new Set([...(file.terms ?? []), ...hit.matchedTerms])];
      hits++;
      if (Buffer.byteLength(this.json(output(), undefined, compact)) > maxBytes) {
        file.hits.pop(); file.terms = previousTerms; file.symbols = previousSymbols; hits--; omitted = true;
        if (created) { files.pop(); byPath.delete(hit.path); }
        break;
      }
    }
    if (!hits && matches.length) throw new Error('Search metadata exceeds maxBytes; increase the response budget');
    return this.json(output(), maxBytes, compact);
  }

  // Batched passage retrieval after a locations search: one call, merged per-file ranges, a single byte budget.
  async ranges(input: Record<string, unknown>): Promise<string> {
    const raw = input.ranges;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 50) throw new Error('ranges must contain 1-50 {path,startLine,endLine?} items');
    const context = integer(input, 'contextLines', 0, 0, 20);
    const maxBytes = integer(input, 'maxBytes', 16384, 2048, 262144);
    const requested = new Map<string, Array<[number, number]>>();
    for (const item of raw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Each range must be an object');
      const range = item as Record<string, unknown>;
      const unknown = Object.keys(range).filter(key => !['path', 'startLine', 'endLine'].includes(key));
      if (unknown.length) throw new Error(`Unknown range field: ${unknown[0]}`);
      const file = optionalText(range, 'path');
      if (!file) throw new Error('Each range requires path');
      const start = integer(range, 'startLine', 1, 1, Number.MAX_SAFE_INTEGER);
      const end = integer(range, 'endLine', start, start, Number.MAX_SAFE_INTEGER);
      requested.set(file, [...(requested.get(file) ?? []), [start, end]]);
    }
    await this.knowledge.refresh();
    const passages: Array<{ path: string; startLine: number; endLine: number; content: string; contentStatus?: 'metadata-only' }> = [];
    const errors: Array<{ path: string; error: string }> = [];
    const pending: Array<{ path: string; startLine: number; endLine: number }> = [];
    const bases = new Map<string, string>();
    for (const [file, spans] of requested) {
      let lines: string[];
      let contentStatus: 'metadata-only' | undefined;
      try {
        const { entry, content } = await this.knowledge.read(file);
        contentStatus = entry.metadata?.contentStatus;
        if (content.includes('\0')) throw new Error(`Binary content is not readable: ${entry.path}`);
        lines = documentLines(content);
        const base = this.writeBase(entry, content);
        if (base) bases.set(file, base);
      } catch (error) {
        errors.push({ path: file, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const merged: Array<[number, number]> = [];
      for (const [start, end] of spans.map(([start, end]) => [Math.max(1, start - context), Math.min(lines.length, end + context)] as [number, number])
        .filter(([start, end]) => start <= end).sort((a, b) => a[0] - b[0])) {
        const last = merged.at(-1);
        if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
        else merged.push([start, end]);
      }
      if (!merged.length) errors.push({ path: file, error: 'startLine exceeds document length' });
      for (const [start, end] of merged) pending.push({ path: file, startLine: start, endLine: end });
      for (const range of merged) passages.push({ path: file, startLine: range[0], endLine: range[1],
        content: lines.slice(range[0] - 1, range[1]).join('\n'), ...(contentStatus ? { contentStatus } : {}) });
    }
    const fingerprints = (returned: typeof passages) => {
      const files = [...new Set(returned.map(passage => passage.path))].filter(file => bases.has(file));
      return files.length ? { sha256: Object.fromEntries(files.map(file => [file, bases.get(file)])) } : {};
    };
    const output = (returned: typeof passages, remaining: typeof pending) => ({ count: returned.length, truncated: remaining.length > 0,
      passages: returned, ...fingerprints(returned), ...(errors.length ? { errors } : {}), ...(remaining.length ? { remaining } : {}) });
    const returned: typeof passages = [];
    for (let index = 0; index < passages.length; index++) {
      const passage = passages[index];
      returned.push(passage);
      if (Buffer.byteLength(this.json(output(returned, pending.slice(index + 1)), undefined, true)) <= maxBytes) continue;
      const lines = passage.content.split('\n');
      while (lines.length > 1) {
        lines.pop();
        passage.content = lines.join('\n');
        passage.endLine = passage.startLine + lines.length - 1;
        const rest = [{ path: passage.path, startLine: passage.endLine + 1, endLine: pending[index].endLine }, ...pending.slice(index + 1)];
        if (Buffer.byteLength(this.json(output(returned, rest), undefined, true)) <= maxBytes) return this.json(output(returned, rest), maxBytes, true);
      }
      returned.pop();
      if (!returned.length) throw new Error('A requested line exceeds maxBytes; increase the response budget');
      return this.json(output(returned, pending.slice(index)), maxBytes, true);
    }
    return this.json(output(returned, []), maxBytes, true);
  }

  private async excerpts(input: Record<string, unknown>, matches: Array<SearchMatch & { score?: number; endLine?: number; symbol?: string; scoreDetails?: unknown }>, extra: Record<string, unknown>): Promise<string> {
    const limit = integer(input, 'limit', 25, 1, 100);
    const context = integer(input, 'contextLines', 2, 0, 20);
    const maxBytes = integer(input, 'maxBytes', 16384, 2048, 262144);
    const documents: Record<string, Awaited<ReturnType<Retrieval['document']>>['metadata']> = {};
    const results: Array<SearchMatch & { score?: number; file_id: string; startLine: number; endLine: number; excerptTruncated: boolean }> = [];
    const loaded = new Map<string, Awaited<ReturnType<Retrieval['document']>>>();
    let omitted = matches.length > limit;
    for (const hit of matches) {
      let doc = loaded.get(hit.path);
      if (!doc) { doc = await this.document(hit.path); loaded.set(hit.path, doc); }
      if (hit.line < 1 || hit.line > doc.lines.length) throw new Error('Search engine returned an invalid source line');
      const hitEnd = Math.min(doc.lines.length, hit.endLine ?? hit.line + Math.max(1, documentLines(hit.excerpt).length) - 1);
      let start = Math.max(1, hit.line - context), end = Math.min(doc.lines.length, hitEnd + context);
      while (start < hit.line && doc.lines.slice(start - 1, end).join('\n').length > 2000) start++;
      while (end > hitEnd && doc.lines.slice(start - 1, end).join('\n').length > 2000) end--;
      const duplicate = results.find(result => result.path === hit.path && result.startLine <= start && result.endLine >= end && !result.excerptTruncated);
      if (duplicate) continue;
      if (results.length >= limit) { omitted = true; break; }
      const text = doc.lines.slice(start - 1, end).join('\n');
      const excerpt = text.slice(0, 2000);
      const file_id = doc.metadata.file_id;
      documents[file_id] = doc.metadata;
      const { scoreDetails: rawDetails, ...rest } = hit;
      const details = shownScoreDetails(rawDetails);
      results.push({ ...rest, ...(details ? { scoreDetails: details } : {}), file_id, startLine: start,
        endLine: start + documentLines(excerpt).length - 1, excerpt, excerptTruncated: excerpt.length < text.length });
      if (Buffer.byteLength(this.json({ ...extra, count: results.length, truncated: true, documents, results }, undefined, true)) > maxBytes) {
        results.pop();
        if (!results.some(result => result.file_id === file_id)) delete documents[file_id];
        omitted = true; break;
      }
    }
    if (!results.length && matches.length) throw new Error('Search metadata exceeds maxBytes; increase the response budget');
    if (input.expand === 'graph') {
      const plain = structuredClone(documents);
      for (const metadata of Object.values(documents) as Array<{ path: string; neighbors?: string[] }>) {
        metadata.neighbors = await this.code!.neighbors(metadata.path, EXPAND_NEIGHBORS);
      }
      // Neighbours never push a result out: past the budget they are dropped.
      if (Buffer.byteLength(this.json({ ...extra, count: results.length, truncated: omitted, documents, results }, undefined, true)) > maxBytes) {
        return this.json({ ...extra, count: results.length, truncated: omitted, documents: plain, neighborsOmitted: true, results }, maxBytes, true);
      }
    }
    return this.json({ ...extra, count: results.length, truncated: omitted, documents, results }, maxBytes, true);
  }
}
