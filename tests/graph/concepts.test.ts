import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConceptIndex, docComment, nameTokens } from '../../src/graph/concepts.js';
import { DEFAULT_ONTOLOGY } from '../../src/ontology.js';
import { parseVocabulary } from '../../src/query-plan.js';
import { fixtureGraph } from './helpers.js';

const glossary = (rows: string[]) => parseVocabulary([{ path: 'docs/glossary.md', content: [
  '| Terme | English | Synonymes | Parent | Voir aussi | Définition |',
  '|---|---|---|---|---|---|',
  ...rows,
].join('\n') }]);

const vocabulary = glossary([
  '| Salutation | greeting | | Message | Interface | Formule adressée à une personne. |',
  '| Message | | | | | Texte envoyé. |',
  '| Interface | | contrat | | | Contrat de méthodes. |',
  '| Paramètres | settings | réglages | | | Configuration de l’application. |',
  '| Moteur | engine | | | | Composant qui exécute le calcul. |',
  '| Calcul de score | scoring | | Moteur | | |',
  '| UI | | | | | Trop court pour un nom seul. |',
]);
const index = new ConceptIndex(vocabulary);

describe('concept nodes and relations (O1)', () => {
  it('turns glossary concepts into term nodes typed by the ontology', () => {
    const node = index.node('term:salutation')!;
    expect(node).toEqual({ id: 'term:salutation', kind: 'term', type: 'term', path: 'docs/glossary.md', name: 'Salutation', range: { start: 3, end: 3 } });
    expect(index.nodes().map(item => item.id)).toEqual(['term:salutation', 'term:message', 'term:interface', 'term:parametres',
      'term:moteur', 'term:calcul-de-score', 'term:ui']);
    expect(DEFAULT_ONTOLOGY.isA(node.type, 'default')).toBe(true);
  });

  it('gives is_a and symmetric see_also edges the registry allows', () => {
    expect(index.edges('term:salutation')).toEqual([
      { from: 'term:salutation', to: 'term:message', type: 'is_a' },
      { from: 'term:salutation', to: 'term:interface', type: 'see_also' },
    ]);
    expect(index.edges('term:interface')).toContainEqual({ from: 'term:interface', to: 'term:salutation', type: 'see_also' });
    expect(index.edges('term:moteur')).toContainEqual({ from: 'term:calcul-de-score', to: 'term:moteur', type: 'is_a' });
    for (const edge of index.edges()) expect(DEFAULT_ONTOLOGY.allowsEdge(edge.type, 'term', 'term')).toBe(true);
    expect(DEFAULT_ONTOLOGY.allowsEdge('mentions', 'function', 'term')).toBe(true);
    expect(DEFAULT_ONTOLOGY.allowsEdge('see_also', 'function', 'term')).toBe(false);
  });

  it('follows relations one or two hops away, bounded', () => {
    expect(index.related('term:calcul-de-score', { hops: 1 }).map(item => [item.concept.id, item.relation, item.hops]))
      .toEqual([['term:moteur', 'is_a', 1]]);
    expect(index.related('term:message').map(item => [item.concept.id, item.hops]))
      .toEqual([['term:salutation', 1], ['term:interface', 2]]);
    expect(index.related('term:message', { relations: ['is_a'] }).map(item => item.concept.id)).toEqual(['term:salutation']);
    expect(index.related('term:message', { hops: 9 }).every(item => item.hops <= 2)).toBe(true);
  });

  it('resolves a query to concepts by id, term or alias, longest names first', () => {
    expect(index.resolve('term:moteur').map(item => item.id)).toEqual(['term:moteur']);
    expect(index.resolve('where is the scoring engine').map(item => item.id)).toEqual(['term:calcul-de-score', 'term:moteur']);
    expect(index.resolve('où sont les réglages').map(item => item.id)).toEqual(['term:parametres']);
    expect(index.resolve('ui')).toEqual([]);
  });
});

describe('concept mentions in code (O2)', () => {
  it('splits identifiers in camelCase, PascalCase, snake_case and kebab-case', () => {
    expect(nameTokens('GreetingService')).toEqual(['greeting', 'service']);
    expect(nameTokens('IGreeter')).toEqual(['i', 'greeter']);
    expect(nameTokens('scoring_engine-v2')).toEqual(['scoring', 'engine', 'v', '2']);
    expect(nameTokens('parseHTTPHeader')).toEqual(['parse', 'http', 'header']);
  });

  it('finds terms and aliases in symbol names and titles, with a match level', async () => {
    const { graph } = await fixtureGraph('cs');
    const { mentions, truncated } = await index.mentions(graph);
    expect(truncated).toBe(false);
    expect(mentions).toEqual(expect.arrayContaining([
      { concept: 'term:salutation', name: 'greeting', node: 'src/Services/GreetingService.cs#App.Services.GreetingService',
        path: 'src/Services/GreetingService.cs', line: 8, source: 'symbol', match: 'token' },
      { concept: 'term:salutation', name: 'greeting', node: 'assets/settings.json#greeting', path: 'assets/settings.json', line: 1,
        source: 'symbol', match: 'exact' },
      { concept: 'term:parametres', name: 'settings', node: 'docs/settings.md#Settings', path: 'docs/settings.md', line: 1,
        source: 'heading', match: 'exact' },
    ]));
    // « Greet » and « IGreeter » are not the word « greeting »: no stemming, no guess.
    expect(mentions.some(item => /Greet$|IGreeter$/.test(item.node))).toBe(false);
    const edges = ConceptIndex.mentionEdges(mentions);
    expect(edges[0]).toMatchObject({ type: 'mentions', weak: true, confidence: 'name' });
    for (const edge of edges) expect(edge.to.startsWith('term:')).toBe(true);
  });

  it('reads doc comments and docstrings when the text is given', async () => {
    const { graph, repo } = await fixtureGraph('py');
    const original = await readFile(path.join(repo, 'pkg/core.py'), 'utf8');
    const lines = original.split('\n');
    lines[4] = '# Moteur de calcul du projet';
    lines.splice(11, 0, '    """Compute the scoring value."""');
    const read = async (file: string) => file === 'pkg/core.py' ? lines.join('\n') : undefined;
    const { mentions } = await index.mentions(graph, { read });
    const byNode = (node: string) => mentions.filter(item => item.node === node).map(item => [item.concept, item.source, item.match]);
    expect(byNode('pkg/core.py#Engine')).toEqual([['term:moteur', 'symbol', 'exact']]);
    expect(byNode('pkg/core.py#compute')).toEqual([['term:calcul-de-score', 'doc', 'token']]);
    const withoutText = await index.mentions(graph);
    expect(withoutText.mentions.some(item => item.source === 'doc')).toBe(false);
  });

  it('extracts the comment block right above a symbol, and skips attributes', () => {
    const text = ['/**', ' * Scoring engine.', ' */', '#[derive(Debug)]', 'struct Engine;', '', 'let x = 1;', 'fn other() {}'];
    expect(docComment(text, 5)).toBe('/** * Scoring engine. */');
    expect(docComment(text, 8)).toBe('');
    expect(docComment(['/// One line', '/// Two', 'fn f() {}'], 3)).toBe('/// One line /// Two');
    expect(docComment(['def f():', '    """Doc', '    more."""', '    return 1'], 1)).toBe('    """Doc     more."""');
  });
});

describe('where is a concept implemented', () => {
  it('ranks symbols then files, following related concepts with a lower score', async () => {
    const { graph } = await fixtureGraph('cs');
    const result = await index.implementations('où est implémentée la salutation ?', graph);
    expect(result.concepts.map(item => [item.id, item.hops])).toEqual([['term:salutation', 0], ['term:message', 1], ['term:interface', 1]]);
    expect(result.symbols.map(item => [item.id, item.match, item.score])).toEqual([
      ['assets/settings.json#greeting', 'exact', 0.8],
      ['src/Services/GreetingService.cs#App.Services.GreetingService', 'token', 0.6],
    ]);
    expect(result.files.map(item => item.path)).toEqual(['assets/settings.json', 'src/Services/GreetingService.cs']);
    expect(result.policy).toContain('not proof');
    const english = await index.implementations('greeting', graph, { hops: 0 });
    expect(english.concepts.map(item => item.id)).toEqual(['term:salutation']);
    expect((await index.implementations('nothing known', graph)).symbols).toEqual([]);
  });

  it('stays bounded on hostile glossaries', async () => {
    const rows = Array.from({ length: 600 }, (_, i) => `| Concept ${i} | alias ${i} | | Concept ${i + 1} | Concept ${i + 2} | |`);
    const big = new ConceptIndex(glossary(rows));
    expect(big.size).toBe(512);
    expect(big.vocabulary.truncated).toBe(true);
    expect(big.related('term:concept-0').length).toBeLessThanOrEqual(8);
    const { graph } = await fixtureGraph('ts');
    const result = await big.implementations('concept 0', graph, { hops: 2, limit: 1000 });
    expect(result.concepts.length).toBeLessThanOrEqual(9);
  });
});
