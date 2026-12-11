import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { isCodeSource } from './embedding-models.js';
import { queryVectors } from './search-cache.js';
import { rerankHits, rerankSettings, type RerankOutcome } from './rerank.js';
import type { AikidoKnowledgeBase, KnowledgeEntry, KnowledgeKind, SearchMatch } from './knowledge.js';
import { identifierTerms, lexicalPattern, normalize, type QueryPlan } from './query-plan.js';
import { backlinkLookup, diversify, ontologyScore, queryTarget, rankPassages, usageTargets, usedIn, SCORING_WEIGHTS, type ListName, type ScoreDetails } from './scoring.js';

type RankedHit = SearchMatch & { score: number; matchedTerms?: string[]; sources?: string[];
  ranks?: Record<string, number>; sourceScores?: Record<string, number>; scoreDetails?: ScoreDetails; symbol?: string };
type Branch = { mode: string; status: 'ok' | 'not-ready' | 'error'; ms: number; engine: string;
  results: RankedHit[]; error?: string; index?: unknown; model?: string; candidatesTruncated?: boolean;
  chunks?: number; embedded?: number; changes?: unknown; candidates?: number };
const round = (value: number) => Math.round(value * 10000) / 10000;
const codeFile = /\.(?:c|cc|cpp|cs|go|h|hpp|java|js|jsx|mjs|php|py|rb|rs|scala|sh|swift|ts|tsx|vue)$/i;

/** Candidates kept per list before fusion: enough for D0 to reorder, few enough to stay in the same latency. */
const depthFor = (limit: number) => Math.min(100, Math.max(40, limit * 3));
const PASSAGES_PER_FILE = 3;

/**
 * Text branch: document-frequency weighted whole-term coverage and the existing text features. Passages that only
 * contain an `is_a` / `see_also` expansion are kept (D0 ontology) instead of being dropped.
 */
async function textBranch(knowledge: AikidoKnowledgeBase, plan: QueryPlan, kind: KnowledgeKind | undefined,
  filter: (entry: KnowledgeEntry) => boolean, depth: number): Promise<{ results: RankedHit[]; candidates: number; truncated: boolean }> {
  // Relation names join the lexical pattern like aliases; their weight is applied by the ontology signal.
  const pattern = lexicalPattern({ ...plan, expansions: plan.expansions.map(item => item.relation === 'is_a' || item.relation === 'see_also'
    ? { ...item, relation: 'alias' as const } : item) });
  // Both fgr passes run concurrently; the exact-phrase pass is merged only when candidate caps were hit.
  // A usage query ("who calls X") also looks for the identifiers alone: generic words must not crowd out the call sites.
  const usages = usageTargets(plan);
  const [candidates, exact, used] = await Promise.all([
    pattern ? knowledge.searchIndex.searchCandidates(pattern, kind, 4000, true, filter, 40)
      : Promise.resolve({ matches: [], truncated: false }),
    plan.terms.length > 1 ? knowledge.searchIndex.searchCandidates(
      lexicalPattern({ ...plan, terms: [plan.normalized], expansions: [] }), kind, 1000, true, filter, 10) : undefined,
    usages.length ? knowledge.searchIndex.searchCandidates(`(?:^|[^\\w$])(?:${usages.map(word => word.replace(/[$]/g, '\\$')).join('|')})(?:$|[^\\w$])`,
      kind, 1000, true, filter, 10) : undefined,
  ]);
  const perFile = new Map<string, number>();
  for (const hit of candidates.matches) perFile.set(hit.path, (perFile.get(hit.path) ?? 0) + 1);
  // The exact-phrase pass only recovers lines lost to the global or per-file candidate caps.
  const capped = candidates.truncated || [...perFile.values()].some(count => count >= 40);
  if (exact && capped) {
    const unique = new Map([...exact.matches, ...candidates.matches].map(hit => [`${hit.path}:${hit.line}`, hit]));
    candidates.matches = [...unique.values()];
    candidates.truncated ||= exact.truncated;
  }
  if (used) {
    const unique = new Map([...candidates.matches, ...used.matches].map(hit => [`${hit.path}:${hit.line}`, hit]));
    candidates.matches = [...unique.values()];
  }
  const parts = new Map<string, string[]>();
  for (const hit of candidates.matches) {
    const text = normalize(hit.excerpt);
    parts.set(hit.path, [...(parts.get(hit.path) ?? [normalize(hit.title)]), text]);
  }
  const documents = new Map([...parts].map(([file, texts]) => [file, texts.join(' ')]));
  const contains = (text: string, term: string) => ` ${text} `.includes(` ${term} `);
  const weights = new Map(plan.terms.map(term => [term, 1 + Math.log((documents.size + 1)
    / (1 + [...documents.values()].filter(text => contains(text, term)).length))]));
  const totalWeight = [...weights.values()].reduce((sum, weight) => sum + weight, 0) || 1;
  const pathWeight = (file: string, part: 'file' | 'folder') => {
    const segments = file.split('/');
    const stem = segments.pop()!.replace(/\.[^.]+$/, '');
    const text = normalize((part === 'file' ? stem : segments.join(' ')).replace(/[-_.]+/g, ' '));
    return plan.terms.filter(term => contains(text, term)).reduce((sum, term) => sum + weights.get(term)!, 0);
  };
  const perDocument = new Map([...documents].map(([file, text]) => [file, {
    coverage: plan.terms.filter(term => contains(text, term))
      .reduce((sum, term) => sum + weights.get(term)!, 0) / totalWeight,
  }]));
  const pathBoost = plan.intent === 'path' ? 0.85 : 0.6;
  const folderBoost = plan.intent === 'path' ? 0.35 : 0.2;
  const ranked: RankedHit[] = candidates.matches.flatMap(hit => {
    const text = ` ${normalize(hit.excerpt)} `;
    const code = codeFile.test(hit.path);
    const queryIdentifiers = code && (plan.intent !== 'natural-language'
      || /[a-z][A-Z]|[A-Z]{2,}[a-z]|[A-Za-z]_[A-Za-z]/.test(plan.original))
      ? [...identifierTerms(plan.original)] : [];
    const excerptIdentifiers = code ? identifierTerms(hit.excerpt) : new Set<string>();
    const coveredTerms = plan.terms.filter(term => text.includes(` ${term} `));
    const matchedTerms = [...new Set([
      ...coveredTerms,
      ...queryIdentifiers.filter(term => excerptIdentifiers.has(term)),
    ])];
    const expanded = plan.expansions.filter(item => text.includes(` ${item.term} `));
    const ontology = ontologyScore(hit.excerpt, plan.expansions);
    if (!matchedTerms.length && !expanded.some(item => item.relation === 'alias') && !ontology.score) return [];
    const identifier = queryIdentifiers.length
      ? round((plan.intent === 'natural-language' ? 0.12 : 0.3)
        * queryIdentifiers.filter(term => excerptIdentifiers.has(term)).length / queryIdentifiers.length) : 0;
    const symbolDefinition = code && identifier > 0
      && /^\s*(?:(?:export|pub|async|static|public|private|protected|default)\s+)*(?:function|class|interface|type|struct|enum|trait|def|fn|func)\s+[\w$]+/mi.test(hit.excerpt)
      ? plan.intent === 'natural-language' ? 0.12 : 0.2 : 0;
    const fileIdentifiers = code ? identifierTerms(path.posix.basename(hit.path)) : new Set<string>();
    const symbolPath = queryIdentifiers.length && queryIdentifiers.some(term => fileIdentifiers.has(term))
      ? plan.intent === 'natural-language' ? 0.08 : 0.18 : 0;
    const documentCoverage = perDocument.get(hit.path)!.coverage;
    const passageCoverage = coveredTerms.reduce((sum, term) => sum + weights.get(term)!, 0) / totalWeight;
    const scoreDetails = {
      coverage: round(passageCoverage),
      aliases: expanded.some(item => item.relation === 'alias') ? 0.35 : 0,
      definitions: expanded.some(item => item.relation === 'definition') ? 0.1 : 0,
      phrase: plan.normalized && text.includes(` ${plan.normalized} `) ? 0.4 : 0,
      // Search-plan style document evidence: query terms spread over several lines of the same document.
      document: round(0.5 * documentCoverage),
      coherence: code ? round(0.15 * Math.max(0, documentCoverage - passageCoverage)) : 0,
      title: round(0.25 * plan.terms.filter(term => contains(normalize(hit.title), term)).length / Math.max(1, plan.terms.length)),
      path: round((pathBoost * pathWeight(hit.path, 'file') + folderBoost * pathWeight(hit.path, 'folder')) / totalWeight),
      heading: /^\s{0,3}#{1,6}\s/.test(hit.excerpt) ? 0.15 : 0,
      identifier, symbolDefinition, symbolPath, ontology: ontology.score,
      // Usage query: a call, import or reference of the identifier is direct evidence.
      usage: usedIn(hit.path, hit.excerpt, usages) ? 0.5 : 0,
    };
    const score = round(Math.max(0, Object.values(scoreDetails).reduce((sum, value) => sum + value, 0)));
    return [{ ...hit, score, scoreDetails, matchedTerms: [...new Set([...matchedTerms, ...expanded.map(item => item.term)])] }];
  }).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line);
  // At most a few passages per file reach the fusion, so that one long document cannot fill the candidate depth.
  const kept = new Map<string, number>();
  const results = ranked.filter(hit => {
    const count = kept.get(hit.path) ?? 0;
    kept.set(hit.path, count + 1);
    return count < PASSAGES_PER_FILE;
  }).slice(0, depth);
  return { results, candidates: candidates.matches.length, truncated: candidates.truncated };
}

/**
 * Model of a single-model semantic index, or undefined. Only that case embeds the query here: with several embedding
 * profiles (code and documents), src/semantic.ts embeds the query once per profile through the same queryVectors cache
 * and then searches each profile by vector.
 */
function singleModel(knowledge: AikidoKnowledgeBase): string | undefined {
  const status = knowledge.semanticIndex.status();
  if (status.embedding) return status.embedding.profiles.length === 1 ? status.embedding.profiles[0]!.model : undefined;
  return status.model && !status.model.includes('+') && process.env.KIMONO_CODE_PROFILE_ENABLED !== 'true' ? status.model : undefined;
}

/**
 * Embeds the semantic queries of a search batch in ONE native request per model and caches the vectors, so each
 * query of the batch then finds its vector in the cache. Single queries never come here. Failures are ignored: each
 * query embeds itself as before.
 */
export async function primeQueryVectors(knowledge: AikidoKnowledgeBase, plans: readonly QueryPlan[]): Promise<void> {
  const texts = [...new Set(plans.map(plan => plan.semanticQuery))]
    .filter(text => text.trim() && Buffer.byteLength(text) <= 32_768).slice(0, 32);
  if (texts.length < 2) return;
  const model = singleModel(knowledge);
  try {
    if (model) {
      await queryVectors.prime(model, texts, async missing => (await knowledge.semanticIndex.embedQueries(missing))
        .map(embedded => ({ model: embedded.model, vector: embedded.vector })));
    } else await knowledge.semanticIndex.primeProfileVectors(texts);
  } catch { /* not primed: each query embeds its own text */ }
}

/** Semantic search, reusing the query vector across snapshots when the index has a single model. */
async function semanticSearch(knowledge: AikidoKnowledgeBase, query: string, kind: KnowledgeKind | undefined,
  paths: string[], limit: number) {
  const model = singleModel(knowledge);
  if (model) {
    const cached = await queryVectors.get(model, query, async () => {
      const embedded = await knowledge.semanticIndex.embed(query, 'query');
      return { model: embedded.model, vector: embedded.vector };
    }).catch(() => undefined);
    if (cached) {
      try {
        return await knowledge.semanticIndex.run('search', { vector: cached.vector, embeddingModel: cached.model, kind, paths, limit });
      } catch {
        queryVectors.delete(model, query);
      }
    }
  }
  return knowledge.semanticIndex.run('search', { query, kind, paths, limit });
}

/** Lists of a semantic result: one per embedding profile (code files, other files) when several were fused. */
function semanticLists(results: RankedHit[], model: string | undefined): Array<{ name: ListName; hits: RankedHit[] }> {
  if (!model?.includes('+')) return [{ name: 'semantic', hits: results }];
  return [
    { name: 'semanticCode', hits: results.filter(hit => isCodeSource(hit.path)) },
    { name: 'semanticDocs', hits: results.filter(hit => !isCodeSource(hit.path)) },
  ];
}

/**
 * D2 (optional): the first D0 candidates are reordered by the cross-encoder, then diversity is applied again on the
 * new order (one passage per symbol was already kept; files stay varied). Any failure keeps the D0 order.
 */
async function rerankStage(knowledge: AikidoKnowledgeBase, plan: QueryPlan, ranked: RankedHit[], limit: number,
  option: boolean | undefined): Promise<{ results: RankedHit[]; rerank?: RerankOutcome }> {
  let settings;
  try { settings = rerankSettings(process.env, option); }
  catch (error) {
    return { results: ranked.slice(0, limit), rerank: { status: 'error', model: '', candidates: 0, tokens: 0, budgetMs: 0, ms: 0,
      error: error instanceof Error ? error.message : String(error) } };
  }
  if (!settings.enabled) return { results: ranked.slice(0, limit) };
  const { results, outcome } = await rerankHits(knowledge.root, plan.original, ranked, settings);
  if (outcome.status !== 'applied') return { results: ranked.slice(0, limit), rerank: outcome };
  const pool = results.slice(0, outcome.candidates);
  const varied = diversify(pool, pool.length).map(({ fileMultiplier, ...hit }) => ({ ...hit,
    scoreDetails: { ...hit.scoreDetails, documentMultiplier: fileMultiplier } as ScoreDetails }));
  return { results: [...varied, ...results.slice(outcome.candidates)].slice(0, limit), rerank: outcome };
}

export async function plannedSearch(knowledge: AikidoKnowledgeBase, plan: QueryPlan, mode: 'text' | 'semantic' | 'hybrid',
  kind: KnowledgeKind | undefined, filter: (entry: KnowledgeEntry) => boolean, limit: number,
  semanticAvailability?: { error: string; index: unknown }, options: { rerank?: boolean } = {}) {
  const depth = depthFor(limit);
  const target = queryTarget(plan);
  const timed = async (branch: 'text' | 'semantic'): Promise<Branch> => {
    const started = performance.now();
    const engine = branch === 'text' ? 'fast-grep' : 'embsearch-core';
    try {
      if (branch === 'semantic' && semanticAvailability) {
        return { mode: branch, status: 'not-ready', ms: round(performance.now() - started), engine, results: [], ...semanticAvailability };
      }
      if (branch === 'semantic') {
        const result = await semanticSearch(knowledge, plan.semanticQuery, kind,
          knowledge.list(kind).filter(filter).map(entry => entry.path), depth);
        return { mode: branch, status: 'ok', ms: round(performance.now() - started), engine, model: result.model,
          chunks: result.chunks, embedded: result.embedded, changes: result.changes, results: result.results };
      }
      const text = await textBranch(knowledge, plan, kind, filter, depth);
      return { mode: branch, status: 'ok', ms: round(performance.now() - started), engine, results: text.results,
        candidates: text.candidates, candidatesTruncated: text.truncated };
    } catch (error) {
      return { mode: branch, status: 'error', ms: round(performance.now() - started), engine, results: [],
        error: error instanceof Error ? error.message : String(error) };
    }
  };
  const branches = await Promise.all((mode === 'hybrid' ? ['text', 'semantic'] as const : [mode]).map(timed));
  const successful = branches.filter(branch => branch.status === 'ok');
  if (!successful.length) throw new Error(branches.map(branch => `${branch.mode}: ${branch.error}`).join('; '));
  const lists = successful.flatMap(branch => branch.mode === 'text' ? [{ name: 'text' as const, hits: branch.results }]
    : semanticLists(branch.results, branch.model));
  const rankingMode = mode === 'hybrid' && successful.length === 1 && successful[0]!.mode === 'text' ? 'text' : mode;
  // The reranker pool is the D0 head: ranking is prefix-stable, so asking for more never changes the first `limit`.
  const ranked: RankedHit[] = rankPassages(plan, rankingMode, lists, Math.max(limit, 20), { backlinks: backlinkLookup(knowledge) });
  const { results, rerank } = await rerankStage(knowledge, plan, ranked, limit, options.rerank);
  return { results, metadata: {
    engine: mode === 'hybrid' ? 'hybrid' : branches[0].engine, model: branches.find(branch => branch.model)?.model,
    ...(mode === 'semantic' ? { chunks: branches[0].chunks, embedded: branches[0].embedded, changes: branches[0].changes } : {}),
    status: successful.length === branches.length ? 'ok' : 'partial',
    queryPlan: plan,
    queryIntent: plan.intent, queryTarget: target,
    ranking: `D0 structural (file role for a ${target} query, term location, ontology, graph centrality) × ${mode === 'text'
      ? 'text score (document-frequency weighted whole-term coverage, phrase, title, heading, path, identifiers)'
      : `weighted reciprocal-rank fusion k=${SCORING_WEIGHTS.rrfK} of ${lists.map(list => list.name).join(', ')}`}; diversity: one passage per symbol, file decay ${SCORING_WEIGHTS.fileDecay}`,
    branches: branches.map(({ results: hits, ...branch }) => ({ ...branch, count: hits.length })),
    ...(rerank ? { rerank } : {}),
  } };
}
