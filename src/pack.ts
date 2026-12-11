import { qualifiedName, reverseIndex, type CodeGraph, type CodeSymbol } from './graph/index.js';

/**
 * `aikido_search` with `pack: true` (E1, lot K7): in one call and within `maxBytes`, the context an agent otherwise
 * gathers in 3 to 6 calls (search → outline → ranges → links): the relevant symbols with their signatures, the text
 * of their line ranges, their callers and callees, and the direct graph neighbours of their files. Ranges that do not
 * fit are listed in `more`, ready for one `aikido_file` ranges call.
 *
 * The query is a question (searched with snap=symbol), or a symbol (`path#Name`, or a bare identifier that names
 * indexed symbols), or a file path: the latter two are taken from the graph without searching.
 */

export const PACK_HITS = 8;
/** Lines of text given for one item, at most (a longer symbol keeps its full range in `lines`, the rest goes to `more`). */
export const PACK_ITEM_LINES = 120;
/** A hit outside any symbol of at most this many lines is widened by PACK_CONTEXT lines each side. */
const PACK_CONTEXT = 3;
const PACK_RANGES_PER_FILE = 3;
const PACK_NEIGHBORS = 5;
/** Bytes kept for the snapshotId added around the response. */
const ENVELOPE = 64;

export interface PackContext {
  graph: CodeGraph;
  /** Compact aikido_search on the same snapshot (snap=symbol). */
  search(input: Record<string, unknown>): Promise<string>;
  read(file: string): Promise<string | undefined>;
  symbols(file: string, content: string): Promise<readonly CodeSymbol[] | undefined>;
}

interface Link { id: string; weak?: true }
interface PackItem {
  path: string;
  lines: [number, number];
  symbol?: string;
  kind?: string;
  signature?: string;
  calls?: Link[];
  calledBy?: Link[];
  text?: string;
  /** Lines actually given in `text` when they are fewer than `lines`. */
  textLines?: [number, number];
}
interface Range { path: string; startLine: number; endLine: number }

const SEARCH_KEYS = ['query', 'mode', 'regex', 'enrich', 'kind', 'scope', 'pathPrefix', 'repository', 'type', 'extension'];
const IDENTIFIER = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;

export function validatePack(input: Record<string, unknown>): void {
  if (input.pack !== true && input.pack !== false) throw new Error('pack must be boolean');
  if (input.pack !== true) return;
  for (const key of ['queries', 'vector', 'embeddingModel', 'detail', 'contextLines', 'snap', 'expand']) {
    if (input[key] !== undefined) throw new Error(`pack takes one query; ${key} is not available with pack`);
  }
  if (typeof input.query !== 'string' || !input.query.trim()) throw new Error('pack requires query');
}

export async function pack(input: Record<string, unknown>, context: PackContext): Promise<Record<string, unknown>> {
  const query = (input.query as string).trim();
  const hits = typeof input.limit === 'number' ? input.limit : PACK_HITS;
  const maxBytes = typeof input.maxBytes === 'number' ? input.maxBytes : 16384;
  const { graph } = context;
  const contents = new Map<string, Promise<string | undefined>>();
  const read = (file: string) => { let value = contents.get(file); if (!value) { value = context.read(file); contents.set(file, value); } return value; };
  const outlines = new Map<string, Promise<readonly CodeSymbol[]>>();
  const outline = (file: string) => {
    let value = outlines.get(file);
    if (!value) {
      value = read(file).then(async content => content === undefined ? [] : await context.symbols(file, content).catch(() => undefined) ?? []);
      outlines.set(file, value);
    }
    return value;
  };

  // 1. Seeds: graph pivot (symbol id, identifier, file), else a snapped search.
  const seeds: Array<{ path: string; start: number; end: number }> = [];
  let via: 'symbol' | 'file' | 'search' = 'search';
  let warnings: Record<string, unknown> = {};
  let searchTruncated = false;
  const pivot = graph.typedNode(query.replace(/^\/+/, ''));
  if (pivot?.kind === 'symbol' && pivot.path && pivot.range) {
    via = 'symbol';
    seeds.push({ path: pivot.path, start: pivot.range.start, end: pivot.range.end });
  } else if (pivot?.kind === 'file' && pivot.path) {
    via = 'file';
    const content = await read(pivot.path);
    const total = content === undefined ? 1 : content.split('\n').length;
    const symbols = (await outline(pivot.path)).filter(symbol => !symbol.parent).slice(0, hits);
    if (symbols.length) for (const symbol of symbols) seeds.push({ path: pivot.path, start: symbol.range.start, end: symbol.range.end });
    else seeds.push({ path: pivot.path, start: 1, end: Math.min(total, PACK_ITEM_LINES) });
  } else if (IDENTIFIER.test(query)) {
    const named: Array<{ path: string; start: number; end: number; test: boolean }> = [];
    for (const file of graph.files()) for (const symbol of graph.links.entry(file)?.symbols ?? []) {
      if (symbol.name === query || qualifiedName(symbol) === query) {
        named.push({ path: file, start: symbol.range.start, end: symbol.range.end, test: /(^|\/)(tests?|__tests__)\/|\.(test|spec)\./.test(file) });
      }
    }
    named.sort((a, b) => Number(a.test) - Number(b.test) || a.path.localeCompare(b.path) || a.start - b.start);
    if (named.length) { via = 'symbol'; seeds.push(...named.slice(0, hits)); }
  }
  if (via === 'search' && !seeds.length) {
    const forwarded = Object.fromEntries(SEARCH_KEYS.filter(key => input[key] !== undefined).map(key => [key, input[key]]));
    const result = JSON.parse(await context.search({ mode: 'text', ...forwarded, limit: Math.min(100, hits * 2), snap: 'symbol',
      detail: 'compact', maxBytes: 262144 })) as { results?: Array<{ path: string; ranges: Array<[number, number]> }>; truncated?: boolean } & Record<string, unknown>;
    const { results = [], truncated, snapshotId: _id, ...rest } = result;
    warnings = rest;
    searchTruncated = !!truncated;
    for (const file of results) for (const [start, end] of file.ranges.slice(0, PACK_RANGES_PER_FILE)) {
      if (seeds.length >= hits) { searchTruncated = true; break; }
      seeds.push({ path: file.path, start, end });
    }
  }

  // 2. Items: each seed widened to its enclosing symbol (or a few lines of context), merged per file.
  const reverse = reverseIndex(graph);
  const items: PackItem[] = [];
  for (const seed of seeds) {
    const content = await read(seed.path);
    if (content === undefined) continue;
    const total = content.split('\n').length;
    const symbols = await outline(seed.path);
    const symbol = symbols.filter(item => item.range.start <= seed.start && item.range.end >= seed.end)
      .sort((a, b) => (a.range.end - a.range.start) - (b.range.end - b.range.start))[0];
    const lines: [number, number] = symbol ? [symbol.range.start, symbol.range.end]
      : [Math.max(1, seed.start - PACK_CONTEXT), Math.min(total, seed.end + PACK_CONTEXT)];
    if (items.some(item => item.path === seed.path && item.lines[0] <= lines[0] && item.lines[1] >= lines[1])) continue;
    const item: PackItem = { path: seed.path, lines };
    if (symbol) {
      const id = `${seed.path}#${qualifiedName(symbol)}`;
      item.symbol = qualifiedName(symbol);
      item.kind = symbol.kind;
      if (symbol.signature) item.signature = symbol.signature;
      const link = (target: string, weak: boolean): Link => weak ? { id: target, weak: true } : { id: target };
      const calls = graph.outgoing(seed.path).filter(edge => edge.type === 'calls' && edge.from === id)
        .map(edge => link(edge.to, !!edge.weak || edge.confidence === 'name'));
      const calledBy = (reverse.get(id) ?? []).filter(edge => edge.type === 'calls')
        .map(edge => link(edge.from, !!edge.weak || edge.confidence === 'name'));
      const unique = (list: Link[]) => [...new Map(list.map(entry => [entry.id, entry])).values()].slice(0, PACK_NEIGHBORS);
      if (calls.length) item.calls = unique(calls);
      if (calledBy.length) item.calledBy = unique(calledBy);
    }
    items.push(item);
  }

  // 3. Direct neighbours of the files.
  const neighbors: Record<string, { links?: string[]; backlinks?: string[] }> = {};
  for (const file of new Set(items.map(item => item.path))) {
    if (!graph.has(file)) continue;
    const node = graph.node(file);
    const links = node.links.filter(item => item !== file).slice(0, PACK_NEIGHBORS);
    const backlinks = node.backlinks.filter(item => item !== file).slice(0, PACK_NEIGHBORS);
    if (links.length || backlinks.length) neighbors[file] = { ...(links.length ? { links } : {}), ...(backlinks.length ? { backlinks } : {}) };
  }

  // 4. Budget: skeleton first (shed neighbours, call lists, then trailing items), then texts in rank order.
  const more: Range[] = [];
  let truncated = searchTruncated;
  const response = () => ({ query, via, ...warnings, items, ...(Object.keys(neighbors).length ? { neighbors } : {}),
    ...(more.length ? { more } : {}), truncated });
  const size = () => Buffer.byteLength(JSON.stringify(response())) + ENVELOPE;
  if (size() > maxBytes) { for (const key of Object.keys(neighbors)) delete neighbors[key]; truncated = true; }
  if (size() > maxBytes) for (const item of items) { delete item.calls; delete item.calledBy; }
  while (size() > maxBytes && items.length) {
    const dropped = items.pop()!;
    more.unshift({ path: dropped.path, startLine: dropped.lines[0], endLine: dropped.lines[1] });
    while (size() > maxBytes && more.length > 1) more.pop();
  }
  for (const item of items) {
    const content = (await read(item.path))!;
    const lines = content.split('\n');
    const end = Math.min(item.lines[1], item.lines[0] + PACK_ITEM_LINES - 1);
    let last = end;
    for (;;) {
      item.text = lines.slice(item.lines[0] - 1, last).join('\n');
      if (last < item.lines[1]) item.textLines = [item.lines[0], last]; else delete item.textLines;
      if (size() <= maxBytes) break;
      // Cut by halves down to 3 lines; below that the item keeps no text.
      const span = last - item.lines[0] + 1;
      if (span <= 3) { delete item.text; delete item.textLines; last = item.lines[0] - 1; break; }
      last = item.lines[0] + Math.floor(span / 2) - 1;
    }
    if (last < item.lines[1]) {
      truncated = true;
      more.push({ path: item.path, startLine: last + 1, endLine: item.lines[1] });
      if (size() > maxBytes) { more.pop(); }
    }
  }
  return response();
}
