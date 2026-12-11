import { describe, expect, it } from 'vitest';
import { pack, type PackContext } from '../src/pack.js';

describe('pack and the reranker', () => {
  it('forwards rerank to its search, and leaves it out when not asked', async () => {
    const asked: Record<string, unknown>[] = [];
    const context = {
      graph: { typedNode: () => undefined, files: () => [], links: { entry: () => undefined } },
      search: async (input: Record<string, unknown>) => { asked.push(input); return JSON.stringify({ results: [] }); },
      read: async () => undefined,
      symbols: async () => undefined,
    } as unknown as PackContext;
    await pack({ query: 'database credentials rotated', pack: true, rerank: true }, context);
    await pack({ query: 'database credentials rotated', pack: true }, context);
    expect(asked.map(input => input.rerank)).toEqual([true, undefined]);
  });
});
