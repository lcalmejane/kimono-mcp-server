import { corpusConfig } from '../src/corpus-config.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { plannedSearch } from '../src/planned-search.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

it('keeps enriched text search available while semantic indexing is still running', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-planned-search-'));
  roots.push(root);
  await writeFile(path.join(root, 'index.md'), '# Project');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();
  const entry = knowledge.list()[0];
  vi.spyOn(knowledge.searchIndex, 'searchCandidates').mockResolvedValue({ matches: [{
    ...entry, line: 1, excerpt: 'Find shared project knowledge.',
  }], truncated: false });
  const semanticRun = vi.spyOn(knowledge.semanticIndex, 'run');
  const plan = await knowledge.vocabulary.plan('Find shared project knowledge');

  const result = await plannedSearch(knowledge, plan, 'hybrid', undefined, () => true, 5,
    { error: 'Semantic index is preparing. Poll status.', index: { phase: 'running' } });

  expect(result.metadata.status).toBe('partial');
  expect(result.results.map(hit => hit.path)).toEqual(['index.md']);
  expect(result.metadata.branches).toMatchObject([
    { mode: 'text', status: 'ok', count: 1 },
    { mode: 'semantic', status: 'not-ready', error: 'Semantic index is preparing. Poll status.' },
  ]);
  expect(semanticRun).not.toHaveBeenCalled();
});

it('ranks original whole terms above aliases, suppresses definition-only noise, and diversifies documents', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-ranked-search-'));
  roots.push(root);
  await writeFile(path.join(root, 'index.md'), '# Project');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();
  const entry = knowledge.list()[0];
  const candidate = (file: string, excerpt: string, line = 1) => ({ ...entry, path: file, title: file.replace('.md', ''), line, excerpt });
  const search = vi.spyOn(knowledge.searchIndex, 'searchCandidates').mockResolvedValue({
    matches: [
      candidate('a.md', 'unrelated definition security'),
      candidate('aliases.md', '# Policies'),
      candidate('b.md', 'règlementation'),
      ...Array.from({ length: 20 }, (_, i) => candidate('rules.md', 'Règles du projet', i + 2)),
      candidate('guide.md', '# Règles du projet'),
    ], truncated: true,
  });
  const plan = await knowledge.vocabulary.plan('règles');
  plan.expansions.push(
    { term: 'policies', relation: 'alias', concept: 'règles', path: 'glossaire.md', line: 3 },
    { term: 'security', relation: 'definition', concept: 'règles', path: 'glossaire.md', line: 3 },
  );
  const result = await plannedSearch(knowledge, plan, 'text', undefined, () => true, 5);
  expect(result.results[0].path).toBe('guide.md');
  expect(result.results.map(hit => hit.path)).not.toContain('a.md');
  expect(result.results.map(hit => hit.path)).not.toContain('b.md');
  expect(result.results[0].scoreDetails).toMatchObject({ coverage: 1, phrase: 0.4, heading: 0.15 });
  expect(result.metadata.branches[0].candidatesTruncated).toBe(true);
  expect(search).toHaveBeenCalledWith(expect.stringContaining('[^\\p{L}\\p{N}]'), undefined, 4000, true, expect.any(Function), 40);
});

it.each(['ts', 'php'])('boosts %s code symbol definitions and matching source filenames for identifier queries', async (extension) => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-symbol-search-'));
  roots.push(root);
  await writeFile(path.join(root, 'index.md'), '# Project');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();
  const entry = knowledge.list()[0];
  const candidate = (file: string, excerpt: string) => ({
    ...entry, path: file, title: file.split('/').pop()!, line: 1, excerpt,
  });
  const search = vi.spyOn(knowledge.searchIndex, 'searchCandidates').mockResolvedValue({
    matches: [
      candidate(`src/profile.${extension}`, `${extension === 'php' ? 'public' : 'export'} function loadUserProfile() { return profile; }`),
      candidate(`src/usage.${extension}`, '// load user profile before rendering'),
    ], truncated: false,
  });
  const plan = await knowledge.vocabulary.plan('loadUserProfile', false);
  const result = await plannedSearch(knowledge, plan, 'text', undefined, () => true, 5);

  expect(result.results[0].path).toBe(`src/profile.${extension}`);
  expect(result.metadata.queryIntent).toBe('identifier');
  expect(result.results[0].scoreDetails).toMatchObject({ identifier: 0.3, symbolDefinition: 0.2 });
  expect(result.results[1].scoreDetails?.identifier).toBeGreaterThan(0);
  const pattern = search.mock.calls[0][0];
  expect(new RegExp(pattern, 'u').test('user')).toBe(true);
  expect(new RegExp(pattern, 'u').test('profile')).toBe(true);
});

it('rewards cross-passage code coherence and penalizes test files unless the query asks for tests', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-code-coherence-'));
  roots.push(root);
  await writeFile(path.join(root, 'index.md'), '# Project');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();
  const entry = knowledge.list()[0];
  const candidate = (file: string, excerpt: string, line = 1) => ({
    ...entry, path: file, title: file.split('/').pop()!, line, excerpt,
  });
  vi.spyOn(knowledge.searchIndex, 'searchCandidates').mockResolvedValue({
    matches: [
      candidate('src/auth.ts', 'secrets are stored safely', 1),
      candidate('src/auth.ts', 'rotate credentials after compromise', 2),
      candidate('src/credentials.ts', 'secrets rotate credentials together'),
      candidate('src/__tests__/auth.test.ts', 'secrets rotate credentials in test scenarios'),
      candidate('.aikido/security.md', 'secrets are stored and credentials are rotated'),
    ], truncated: false,
  });
  const plan = await knowledge.vocabulary.plan('secrets rotate credentials', false);
  const result = await plannedSearch(knowledge, plan, 'text', undefined, () => true, 10);
  const auth = result.results.find(hit => hit.path === 'src/auth.ts');
  const test = result.results.find(hit => hit.path === 'src/__tests__/auth.test.ts');
  const prose = result.results.find(hit => hit.path === '.aikido/security.md');
  expect(auth?.scoreDetails?.coherence).toBeGreaterThan(0);
  expect(test?.scoreDetails).toMatchObject({ role: 'test', roleMultiplier: 0.7 });
  expect(prose?.scoreDetails).toMatchObject({ role: 'docs' });
  expect(auth?.scoreDetails).toMatchObject({ role: 'source', roleMultiplier: 1 });
  expect(result.results.findIndex(hit => hit.path === 'src/credentials.ts'))
    .toBeLessThan(result.results.findIndex(hit => hit.path === 'src/__tests__/auth.test.ts'));
  const testQuery = await knowledge.vocabulary.plan('secrets rotate test credentials', false);
  const explicit = await plannedSearch(knowledge, testQuery, 'text', undefined, () => true, 10);
  expect(explicit.results.find(hit => hit.path === 'src/__tests__/auth.test.ts')?.scoreDetails?.roleMultiplier).toBe(1);
});

it('keeps is_a / see_also matches, weighted by hops, instead of dropping them', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-ontology-search-'));
  roots.push(root);
  await writeFile(path.join(root, 'index.md'), '# Project');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();
  const entry = knowledge.list()[0];
  const candidate = (file: string, excerpt: string) => ({ ...entry, path: file, title: file, line: 1, excerpt });
  const search = vi.spyOn(knowledge.searchIndex, 'searchCandidates').mockResolvedValue({ matches: [
    candidate('near.md', 'The repository keeps every revision.'),
    candidate('far.md', 'The archive keeps every revision.'),
    candidate('direct.md', 'The vault keeps every revision.'),
  ], truncated: false });
  const plan = await knowledge.vocabulary.plan('vault', false);
  plan.expansions.push(
    { term: 'repository', relation: 'is_a', concept: 'repository', path: 'g.md', line: 1, hops: 1, via: 'vault', weight: 0.5 },
    { term: 'archive', relation: 'see_also', concept: 'archive', path: 'g.md', line: 2, hops: 2, via: 'repository', weight: 0.25 },
  );
  const result = await plannedSearch(knowledge, plan, 'text', undefined, () => true, 10);
  expect(result.results.map(hit => hit.path)).toEqual(['direct.md', 'near.md', 'far.md']);
  expect(result.results[1]!.scoreDetails?.ontology).toBe(0.2);
  expect(result.results[2]!.scoreDetails?.ontology).toBe(0.1);
  const pattern = new RegExp(search.mock.calls[0]![0], 'u');
  expect(pattern.test(' archive ')).toBe(true);
});

it('fuses the two embedding profiles by rank and puts source code first for a code query', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-profile-search-'));
  roots.push(root);
  await writeFile(path.join(root, 'index.md'), '# Project');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();
  const entry = knowledge.list()[0];
  const passage = (file: string, excerpt: string, score: number) => ({ ...entry, path: file, title: file, line: 1, excerpt, score });
  const run = vi.spyOn(knowledge.semanticIndex, 'run').mockResolvedValue({
    engine: 'embsearch-core', model: 'code+multilingual-fast', chunks: 3, embedded: 3, count: 3,
    changes: { added: [], modified: [], deleted: [] },
    // As combineProfiles returns them: equal reciprocal ranks, then path order.
    results: [
      passage('CHANGELOG.md', '- overlay: users can stack layers', 1 / 61),
      passage('src/overlay.ts', 'export class Overlay {\n  apply() {}\n}', 1 / 61),
      passage('docs/overlay.md', '# Overlay', 1 / 62),
    ],
  } as never);
  const plan = await knowledge.vocabulary.plan('where is the overlay implemented', false);
  const result = await plannedSearch(knowledge, plan, 'semantic', undefined, () => true, 10);
  expect(run.mock.calls[0]![1]).toMatchObject({ limit: 40 });
  expect(result.results.map(hit => hit.path)).toEqual(['src/overlay.ts', 'docs/overlay.md', 'CHANGELOG.md']);
  expect(result.metadata).toMatchObject({ queryTarget: 'code' });
  expect(String(result.metadata.ranking)).toContain('semanticCode, semanticDocs');
});

it('looks for the identifier alone in a usage query, so call sites reach the ranking', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-usage-search-'));
  roots.push(root);
  await writeFile(path.join(root, 'index.md'), '# Project');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();
  const entry = knowledge.list()[0];
  const candidate = (file: string, excerpt: string, line = 1) => ({ ...entry, path: file, title: file, line, excerpt });
  const search = vi.spyOn(knowledge.searchIndex, 'searchCandidates').mockImplementation(async pattern => pattern.startsWith('(?:^|[^\\w$])(?:plannedSearch)')
    ? { matches: [candidate('src/runtime-tools.ts', '    return plannedSearch(this.knowledge, plan);', 40)], truncated: false }
    : { matches: [candidate('src/planned-search.ts', 'export async function plannedSearch(knowledge) {', 3),
      candidate('docs/usage.md', 'Who calls the search? Every tool calls it.')], truncated: false });
  const plan = await knowledge.vocabulary.plan('who calls plannedSearch', false);
  const result = await plannedSearch(knowledge, plan, 'text', undefined, () => true, 10);
  expect(search).toHaveBeenCalledTimes(3);
  expect(result.results[0]).toMatchObject({ path: 'src/runtime-tools.ts', scoreDetails: { usage: 0.5 } });
  expect(result.results.find(hit => hit.path === 'src/planned-search.ts')?.scoreDetails?.roleMultiplier).toBe(0.5);
});

it('reuses the query vector of a single-model index across snapshots', async () => {
  const bases = await Promise.all([0, 1].map(async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kimono-vector-search-'));
    roots.push(root);
    await writeFile(path.join(root, 'index.md'), '# Project');
    const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
    await knowledge.initialize();
    vi.spyOn(knowledge.semanticIndex, 'status').mockReturnValue({ phase: 'ready',
      embedding: { policy: 'multilingual-fast', mixed: false, profiles: [{ id: 'multilingual', model: 'multilingual-fast', scope: 'all', state: 'done' }] } } as never);
    const embed = vi.spyOn(knowledge.semanticIndex, 'embed').mockResolvedValue({ model: 'mf-id', vector: [0.5, 0.5] } as never);
    const run = vi.spyOn(knowledge.semanticIndex, 'run').mockResolvedValue({ engine: 'embsearch-core', model: 'mf-id', chunks: 0,
      embedded: 0, count: 0, changes: { added: [], modified: [], deleted: [] }, results: [] } as never);
    return { knowledge, embed, run };
  }));
  for (const { knowledge } of bases) {
    const plan = await knowledge.vocabulary.plan('vector reuse across snapshots', false);
    await plannedSearch(knowledge, plan, 'semantic', undefined, () => true, 10);
  }
  expect(bases[0]!.embed).toHaveBeenCalledTimes(1);
  expect(bases[1]!.embed).not.toHaveBeenCalled();
  expect(bases[1]!.run.mock.calls[0]![1]).toMatchObject({ vector: [0.5, 0.5], embeddingModel: 'mf-id' });
});
