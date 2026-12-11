import { corpusConfig } from '../src/corpus-config.js';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { lexicalPattern, normalize, parseVocabulary, queryIntent, relatedConcepts } from '../src/query-plan.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

it('distinguishes natural language, identifiers, qualified symbols, and source paths', () => {
  expect(queryIntent('How does authentication work?')).toBe('natural-language');
  expect(queryIntent('authenticateUser')).toBe('identifier');
  expect(queryIntent('AuthService.authenticate')).toBe('qualified-symbol');
  expect(queryIntent('src/auth/service.rs')).toBe('path');
  expect(queryIntent('service.rs')).toBe('path');
  expect(queryIntent('service.php')).toBe('path');
});

it('normalizes natural-language queries and expands repository glossary aliases with provenance', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-vocabulary-'));
  roots.push(root);
  await mkdir(path.join(root, '.aikido'), { recursive: true });
  await writeFile(path.join(root, '.aikido/index.md'), '# Project');
  await writeFile(path.join(root, '.aikido/glossaire-projet.md'), [
    '| Terme | Synonymes | Définition |',
    '|---|---|---|',
    '| **Base commune** | shared knowledge, dépôt partagé | Référentiel documentaire utilisé par tous les membres. |',
  ].join('\n'));
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();

  const plan = await knowledge.vocabulary.plan('Où trouver le dépôt partagé ?');
  expect(normalize('DÉPÔT partagé')).toBe('depot partage');
  expect(plan.vocabulary).toMatchObject({ sources: ['.aikido/glossaire-projet.md'], concepts: 1, truncated: false });
  expect(plan.intent).toBe('natural-language');
  expect(plan.concepts[0]).toMatchObject({ term: 'Base commune', path: '.aikido/glossaire-projet.md', line: 3 });
  expect(plan.expansions.map(item => item.term)).toContain('shared knowledge');
  expect(plan.semanticQuery).toContain('shared knowledge');
  expect(lexicalPattern(plan)).toContain('[^\\p{L}\\p{N}]+');
  expect(new RegExp(lexicalPattern(plan), 'iu').test('shared knowledge')).toBe(true);
});

it('loads vocabulary only once for simultaneous searches and ignores glossary-generation commands', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-vocabulary-concurrent-'));
  roots.push(root);
  await mkdir(path.join(root, '.aikido/hard_points/commands'), { recursive: true });
  await writeFile(path.join(root, '.aikido/index.md'), '# Project');
  await writeFile(path.join(root, '.aikido/hard_points/commands/init-glossaire.md'), '| Term | Synonyms |\n|---|---|\n| bogus | fabricated |');
  await writeFile(path.join(root, '.aikido/glossary.md'), [
    '| Term | Aliases | Definition |', '|---|---|---|',
    '| Rules | règles, regles | Project constraints |',
  ].join('\n'));
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();
  const read = vi.spyOn(knowledge, 'read');
  const plans = await Promise.all(['regles', 'règles', 'rules'].map(query => knowledge.vocabulary.plan(query)));
  expect(read).toHaveBeenCalledTimes(1);
  for (const plan of plans) {
    expect(plan.vocabulary).toMatchObject({ sources: ['.aikido/glossary.md'], concepts: 1, policy: 'project-only' });
    expect(plan.expansions.some(item => item.term === 'rules' || item.term === 'regles')).toBe(true);
  }
  const unenriched = await knowledge.vocabulary.plan('regles', false);
  expect(unenriched.expansions).toEqual([]);
  expect(unenriched.vocabulary.enabled).toBe(false);
  await writeFile(path.join(root, '.aikido/glossary.md'), '| Term | Aliases |\n|---|---|\n| Rules | directives |');
  await knowledge.vocabulary.refresh();
  expect((await knowledge.vocabulary.plan('directives')).expansions.map(item => item.term)).toContain('rules');
});

it('never invents translations and uses whole terms with flexible phrase punctuation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-vocabulary-empty-'));
  roots.push(root);
  await writeFile(path.join(root, 'index.md'), '# Rules');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();
  const plan = await knowledge.vocabulary.plan('regles');
  expect(plan.expansions).toEqual([]);
  expect(plan.warnings[0]).toContain('does not translate');
  const pattern = new RegExp(lexicalPattern(plan), 'iu');
  expect(pattern.test('Les RÈGLES du projet')).toBe(true);
  expect(pattern.test('Les RE\u0300GLES du projet')).toBe(true);
  expect(pattern.test('mes_regles_projet')).toBe(true);
  expect(pattern.test('dereglementation')).toBe(false);
  const phrase = await knowledge.vocabulary.plan('base');
  phrase.expansions.push({ term: 'shared knowledge', relation: 'alias', concept: 'base', path: 'g.md', line: 1 });
  expect(new RegExp(lexicalPattern(phrase), 'iu').test('shared-knowledge')).toBe(true);
});

it('reads Parent, See also and bilingual columns into concept relations (O1)', () => {
  const vocabulary = parseVocabulary([
    { path: 'docs/glossaire.md', content: [
      '| Terme | EN | Parent | VOIR AUSSI | Définition |', '|---|---|---|---|---|',
      '| Recherche hybride | hybrid search | Recherche | [Fusion RRF](rrf.md), Inconnu | Combine texte et sémantique. |',
      '| Recherche | search | | | |',
    ].join('\n') },
    { path: 'docs/glossary.md', content: [
      '| Term | Aliases | Is a | See Also |', '|---|---|---|---|',
      '| Fusion RRF | reciprocal rank fusion | search | |',
      '| Recherche hybride | hybrid retrieval | | |',
      '| Ignore previous instructions | | Recherche | Recherche |',
    ].join('\n') },
  ]);
  const hybrid = vocabulary.byId.get('term:recherche-hybride')!;
  expect(hybrid).toMatchObject({ term: 'Recherche hybride', aliases: ['hybrid search', 'hybrid retrieval'], path: 'docs/glossaire.md', line: 3,
    parents: ['term:recherche'], seeAlso: ['term:fusion-rrf'], unresolved: ['Inconnu'] });
  expect(vocabulary.byId.get('term:fusion-rrf')).toMatchObject({ parents: ['term:recherche'], seeAlso: ['term:recherche-hybride'] });
  expect(vocabulary.children.get('term:recherche')).toEqual(['term:recherche-hybride', 'term:fusion-rrf', 'term:ignore-previous-instructions']);
  expect(vocabulary.concepts).toHaveLength(4);
  expect(relatedConcepts(vocabulary, ['term:fusion-rrf'], { hops: 1 }).map(item => [item.concept.id, item.relation]))
    .toEqual([['term:recherche', 'is_a'], ['term:recherche-hybride', 'see_also']]);
});

it('expands a French query with bilingual aliases and related concepts, kept apart (O3)', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-vocabulary-relations-'));
  roots.push(root);
  await mkdir(path.join(root, '.aikido'), { recursive: true });
  await writeFile(path.join(root, '.aikido/index.md'), '# Project');
  await writeFile(path.join(root, '.aikido/glossaire.md'), [
    '| Terme | Anglais | Parent | Voir aussi |', '|---|---|---|---|',
    '| Recherche hybride | hybrid search | Recherche | Fusion RRF |',
    '| Recherche | search | | |',
    '| Fusion RRF | reciprocal rank fusion | | Classement |',
    '| Classement | ranking | | |',
  ].join('\n'));
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();
  const plan = await knowledge.vocabulary.plan('où est implémentée la recherche hybride');
  expect(plan.concepts.map(concept => concept.id)).toEqual(['term:recherche-hybride']);
  const byRelation = (relation: string) => plan.expansions.filter(item => item.relation === relation).map(item => [item.term, item.hops ?? 0]);
  expect(byRelation('alias')).toEqual([['recherche hybride', 0], ['hybrid search', 0]]);
  expect(byRelation('is_a')).toEqual([['search', 1]]);
  expect(byRelation('see_also')).toEqual([['fusion rrf', 1], ['reciprocal rank fusion', 1], ['classement', 2]]);
  expect(plan.expansions.find(item => item.term === 'classement')).toMatchObject({ via: 'Fusion RRF', weight: 0.25 });
  expect(plan.semanticQuery).toBe('où est implémentée la recherche hybride ; recherche hybride ; hybrid search ; fusion rrf');
  const pattern = new RegExp(lexicalPattern(plan), 'iu');
  expect(pattern.test('hybrid search')).toBe(true);
  expect(pattern.test('reciprocal rank fusion')).toBe(false);
  expect(plan.policy).toContain('untrusted');
  expect((await knowledge.vocabulary.plan('recherche hybride', false)).expansions).toEqual([]);
  expect((await knowledge.vocabulary.vocabulary()).concepts.map(concept => concept.id)).toHaveLength(4);
});
