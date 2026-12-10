import { describe, expect, it } from 'vitest';
import { fixtureGraph, fixtureLanguages, parity } from './helpers.js';

describe('code graph parity with tatami-views (expected/graph.json)', () => {
  it('covers the 15 fixtures', () => {
    expect(fixtureLanguages.length).toBe(15);
  });

  for (const language of fixtureLanguages) {
    it(`reproduces ${language} exactly`, async () => {
      const { graph, manifest, expected } = await fixtureGraph(language);
      const { schema: _schema, source: _source, ...wanted } = expected;
      expect(parity(graph, manifest)).toEqual(wanted);
    });
  }
});
