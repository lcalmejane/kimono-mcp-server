import { describe, expect, it } from 'vitest';
import type { QueryPlan } from '../src/query-plan.js';
import { normalize, queryIntent, terms } from '../src/query-plan.js';
import {
  centrality, definedName, diversify, fileRole, locationScore, ontologyScore, queryTarget, rankPassages, roleMultiplier,
  SCORING_WEIGHTS, usageTargets, usedIn,
} from '../src/scoring.js';

const plan = (query: string, extra: Partial<QueryPlan> = {}): QueryPlan => ({
  original: query, normalized: normalize(query), intent: queryIntent(query), terms: terms(query), expansions: [],
  concepts: [], semanticQuery: query, vocabulary: { sources: [], concepts: 0, truncated: false, policy: 'project-only', enabled: false },
  warnings: [], ...extra,
} as QueryPlan);

describe('query target and usages', () => {
  it('tells code, documentation and open queries apart', () => {
    expect(queryTarget(plan('where is the user overlay implemented'))).toBe('code');
    expect(queryTarget(plan('qui appelle runProcess'))).toBe('code');
    expect(queryTarget(plan('loadUserProfile'))).toBe('code');
    expect(queryTarget(plan('documentation of the overlay'))).toBe('docs');
    expect(queryTarget(plan('cache search results per key'))).toBe('any');
  });

  it('extracts the identifiers whose usages are asked for', () => {
    expect(usageTargets(plan('who calls plannedSearch'))).toEqual(['plannedSearch']);
    expect(usageTargets(plan('which modules depend on snapshots.ts'))).toEqual(['snapshots']);
    expect(usageTargets(plan('quels fichiers utilisent currentPrincipal'))).toEqual(['currentPrincipal']);
    expect(usageTargets(plan('where is plannedSearch defined'))).toEqual([]);
  });

  it('finds a usage outside definitions, comments and messages', () => {
    expect(usedIn('src/a.ts', "import { plannedSearch } from './planned-search.js';", ['plannedSearch'])).toBe(true);
    expect(usedIn('src/a.ts', 'export async function plannedSearch() {}', ['plannedSearch'])).toBe(false);
    expect(usedIn('src/a.ts', '// plannedSearch is fast', ['plannedSearch'])).toBe(false);
    expect(usedIn('docs/a.md', 'plannedSearch()', ['plannedSearch'])).toBe(false);
  });
});

describe('file roles', () => {
  it.each([
    ['CHANGELOG.md', 'meta'], ['package-lock.json', 'meta'], ['THIRD_PARTY_NOTICES.md', 'meta'],
    ['tests/search.test.ts', 'test'], ['src/__tests__/a.ts', 'test'], ['pkg/a_test.go', 'test'],
    ['src/generated/schema.ts', 'generated'], ['types/index.d.ts', 'generated'],
    ['docs/retrieval.md', 'docs'], ['package.json', 'config'], ['src/search.ts', 'source'], ['semantic/src/main.rs', 'source'],
  ])('%s is %s', (file, role) => expect(fileRole(file)).toBe(role));

  it('tells a barrel from a real index module', () => {
    expect(fileRole('src/index.ts', "export * from './a.js';\nexport { b } from './b.js';")).toBe('barrel');
    expect(fileRole('src/index.ts', 'export function main() {\n  run();\n}')).toBe('source');
  });

  it('penalizes docs for code queries and lifts a penalty the query names', () => {
    expect(roleMultiplier('docs', 'code', plan('x'))).toBeLessThan(roleMultiplier('docs', 'any', plan('x')));
    expect(roleMultiplier('docs', 'docs', plan('x'))).toBe(1);
    expect(roleMultiplier('test', 'code', plan('which tests cover the cache'))).toBe(1);
    expect(roleMultiplier('meta', 'any', plan('what changed in the changelog'))).toBe(1);
  });
});

describe('term location', () => {
  it('reads definitions across languages', () => {
    expect(definedName('export async function plannedSearch(knowledge) {')).toBe('plannedSearch');
    expect(definedName('pub(crate) fn embed_query(&self, text: &str) -> Result<Vec<f32>> {')).toBe('embed_query');
    expect(definedName('  async search(input: Record<string, unknown>): Promise<string> {')).toBe('search');
    expect(definedName('const fileOf = (id: string) => id;')).toBe('fileOf');
    expect(definedName('  if (ready) {')).toBeUndefined();
  });

  it('ranks symbol name > signature > docstring > body > comment, and pushes message-only matches down', () => {
    const query = plan('cache vector');
    const name = locationScore('src/a.ts', 'export class VectorCache {', query);
    const signature = locationScore('src/a.ts', 'export function load(cache: Map<string, number[]>, vector: number[]) {', query);
    const doc = locationScore('src/a.ts', '/** Keeps the vector in a cache. */\nexport function load() {', query);
    const body = locationScore('src/a.ts', '  const value = cache.get(vector);', query);
    const comment = locationScore('src/a.ts', '  // the vector cache', query);
    const message = locationScore('src/a.ts', "  console.log('vector cache ready');", query);
    expect(name).toMatchObject({ best: 'name', symbol: 'VectorCache' });
    expect(signature.best).toBe('signature');
    expect(doc.best).toBe('doc');
    expect(body.best).toBe('body');
    expect([name.score, signature.score, doc.score, body.score]).toEqual([...[name.score, signature.score, doc.score, body.score]].sort((a, b) => b - a));
    expect(comment.score).toBe(0);
    expect(message).toMatchObject({ best: 'string', score: SCORING_WEIGHTS.locations.string });
  });

  it('treats a one-token string literal as a constant, not a message', () => {
    expect(locationScore('src/a.ts', "process.once('SIGTERM', close);", plan('SIGTERM')).best).toBe('body');
  });

  it('reads lines full of escapes or spaces without freezing the server', () => {
    const lines = [`x \`${'\\n a'.repeat(1000)}`, `x "${'\\'.repeat(3001)}`, ` a(b) : ${' '.repeat(3000)}=`];
    const start = performance.now();
    for (const line of lines) locationScore('src/a.ts', line, plan('escape'));
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('reads Markdown headings apart from prose', () => {
    expect(locationScore('docs/a.md', '## Vector cache', plan('vector cache')).best).toBe('heading');
    expect(locationScore('docs/a.md', 'The vector cache keeps…', plan('vector cache')).best).toBe('prose');
  });
});

describe('ontology, graph and diversity', () => {
  it('weighs is_a and see_also expansions by their hop weight, and ignores aliases', () => {
    const expansions = [
      { term: 'store', relation: 'is_a' as const, concept: 'store', path: 'g.md', line: 1, hops: 1, weight: 0.5 },
      { term: 'archive', relation: 'see_also' as const, concept: 'archive', path: 'g.md', line: 2, hops: 2, weight: 0.25 },
      { term: 'depot', relation: 'alias' as const, concept: 'cache', path: 'g.md', line: 3 },
    ];
    expect(ontologyScore('the store keeps it', expansions)).toEqual({ score: SCORING_WEIGHTS.ontology * 0.5, terms: ['store'] });
    expect(ontologyScore('see the archive', expansions).score).toBe(SCORING_WEIGHTS.ontology * 0.25);
    expect(ontologyScore('the depot', expansions).score).toBe(0);
  });

  it('bounds centrality', () => {
    expect(centrality(undefined)).toBe(0);
    expect(centrality(3)).toBeGreaterThan(0);
    expect(centrality(1000)).toBe(1);
  });

  it('keeps one passage per symbol and decays repeated files', () => {
    const hits = [
      { path: 'a.ts', line: 1, score: 1, symbol: 'f' },
      { path: 'a.ts', line: 5, score: 0.95, symbol: 'f' },
      { path: 'a.ts', line: 9, score: 0.9, symbol: 'g' },
      { path: 'b.ts', line: 1, score: 0.65 },
    ];
    const chosen = diversify(hits, 10);
    expect(chosen.map(hit => `${hit.path}:${hit.line}`)).toEqual(['a.ts:1', 'b.ts:1', 'a.ts:9']);
    expect(chosen[2]!.fileMultiplier).toBeCloseTo(1 / (1 + SCORING_WEIGHTS.fileDecay));
  });
});

describe('rankPassages', () => {
  const hit = (path: string, line: number, excerpt: string, score = 0) => ({ path, line, excerpt, score });

  it('re-fuses embedding profiles by rank and puts code before docs for a code query', () => {
    // Fused profile results tie at equal ranks; the docs file used to win on its name.
    const ranked = rankPassages(plan('where is the overlay implemented'), 'semantic', [
      { name: 'semanticCode', hits: [hit('src/overlay.ts', 10, 'export class Overlay {\n  apply() {}\n}')] },
      { name: 'semanticDocs', hits: [hit('CHANGELOG.md', 3, '- overlay: new option')] },
    ], 10);
    expect(ranked.map(item => item.path)).toEqual(['src/overlay.ts', 'CHANGELOG.md']);
    expect(ranked[1]!.scoreDetails).toMatchObject({ role: 'meta', roleMultiplier: SCORING_WEIGHTS.roles.code.meta });
  });

  it('merges a text line into the semantic passage that contains it', () => {
    const ranked = rankPassages(plan('vector cache'), 'hybrid', [
      { name: 'semantic', hits: [hit('src/cache.ts', 10, 'export class VectorCache {\n  get() {}\n  set() {}\n}')] },
      { name: 'text', hits: [hit('src/cache.ts', 12, '  set() {}', 1.2)] },
    ], 10);
    expect(ranked).toHaveLength(1);
    expect(ranked[0]).toMatchObject({ line: 10, sources: ['semantic', 'text'], ranks: { semantic: 1, text: 1 } });
    expect(ranked[0]!.scoreDetails).toMatchObject({ text: 1.2, location: 'name' });
  });

  it('answers a usage query with call sites before the definition', () => {
    const ranked = rankPassages(plan('who calls plannedSearch'), 'text', [{ name: 'text', hits: [
      hit('src/planned-search.ts', 3, 'export async function plannedSearch(knowledge) {', 1),
      hit('src/runtime-tools.ts', 40, '  return plannedSearch(this.knowledge, plan);', 0.8),
    ] }], 10);
    expect(ranked.map(item => item.path)).toEqual(['src/runtime-tools.ts', 'src/planned-search.ts']);
    expect(ranked[1]!.scoreDetails!.roleMultiplier).toBe(SCORING_WEIGHTS.definer);
  });
});
