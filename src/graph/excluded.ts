import type { CodeGraph } from './code-graph.js';
import { excludedPath, hiddenPath } from './rules.js';
import type { ExcludedTarget, GraphNode } from './types.js';

/** Existence and corpus exclusion of a ROOT-relative path (`AikidoKnowledgeBase.exclusionProbe`). */
export type TargetProbe = (file: string) => Promise<{ exists: boolean; reason?: 'ignored' | 'policy' }>;

/** A `.` or `..` segment: the path is not a ROOT-relative corpus path (its target may lie outside ROOT). */
const escapes = (file: string) => file.split('/').some(segment => segment === '.' || segment === '..');

/**
 * Splits the unresolved links of graph nodes into `broken` (target really absent) and `excluded` (target exists but
 * stays out of the corpus). A reference whose candidates are all excluded by a path rule (hidden, secret, temporary)
 * is reported `hidden` or `policy` without touching the disk (it was never said broken); one leaving ROOT stays
 * out of both lists. Otherwise the
 * candidates are probed in order: the first that exists gives the excluded entry (`snapshot` when no rule excludes
 * it: outside a narrowed snapshot). `excluded` is set only when not empty, so tatami-views forms stay unchanged.
 */
export async function withExclusions<T extends GraphNode>(graph: CodeGraph, nodes: readonly T[], probe: TargetProbe): Promise<T[]> {
  return Promise.all(nodes.map(async node => {
    const broken = new Set<string>();
    const excluded = new Map<string, ExcludedTarget['reason']>();
    for (const ref of graph.links.unresolved(node.path)) {
      if (ref.ruled) {
        // A target leaving ROOT (`..`) is neither: it stays out of both lists, as in tatami-views.
        if (escapes(ref.target)) continue;
        excluded.set(ref.target, hiddenPath(ref.target) ? 'hidden' : 'policy');
        continue;
      }
      let found: ExcludedTarget | undefined;
      for (const candidate of ref.candidates) {
        if (excludedPath(candidate)) continue;
        const status = await probe(candidate);
        if (status.exists) { found = { path: candidate, reason: status.reason ?? 'snapshot' }; break; }
      }
      if (found) excluded.set(found.path, found.reason);
      else broken.add(ref.target);
    }
    const { excluded: _previous, ...rest } = node;
    return {
      ...rest,
      broken: [...broken].sort(),
      ...(excluded.size ? { excluded: [...excluded].map(([path, reason]) => ({ path, reason })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) } : {}),
    } as T;
  }));
}
