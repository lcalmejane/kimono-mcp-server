import { readFileSync } from 'node:fs';
import { isSensitiveKnowledgePath } from '../knowledge.js';
import type { GraphLimits } from './types.js';
import { defaultLimits } from './types.js';
// A byte-for-byte copy of rules/links.json (tests/graph/kimono.test.ts checks it): the image copies only src/ and the VSIX bundles src/index.ts.
import defaultLinkRules from './links.default.json' with { type: 'json' };

/**
 * Graph rules of rules/links.json (`hidden`, `documents`, `graph.limits`), ported from tatami-views
 * src/core/graph.ts and links.ts (© DEDALE-SOFTWARE, MIT with Kimono, decision D-10).
 */

/** Segments that stay visible although they start with `.` (rules/links.json `hidden.allowedSegments`). */
const allowedHiddenSegments = new Set(['.aikido']);

/** tatami-views rule: a path is hidden when one of its segments starts with `.`, except `.aikido`. */
export function hiddenPath(file: string): boolean {
  return file.split('/').some(segment => segment.startsWith('.') && !allowedHiddenSegments.has(segment));
}

/** Temporary and editor files the Kimono walk never lists (same predicate as `AikidoKnowledgeBase.hidden`). */
const temporaryName = /(?:\.log|\.tmp|\.sw[po]|~)$/;

/**
 * Paths the graph never indexes, reads, lists nor reports broken: hidden paths (tatami-views rule) and the Kimono
 * exclusions that apply to a path alone. A path with a `#` is out too: a node id could not tell it from a symbol.
 * Ignore rules (.gitignore, config `exclude`) are applied by the file listing (snapshot structure), not here.
 */
export function excludedPath(file: string): boolean { return file.includes('#') || unwatchedPath(file); }

/** Hidden paths, secrets and credentials, `.env*` and temporary files: their changes interest neither the graph nor the search. */
export function unwatchedPath(file: string): boolean {
  if (!file || hiddenPath(file) || isSensitiveKnowledgePath(file)) return true;
  return temporaryName.test(file.slice(file.lastIndexOf('/') + 1));
}

/** Lower-cased extension of the basename (text after its last `.`, the basename not starting with it). */
export function extensionOf(file: string): string | undefined {
  const name = file.slice(file.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : undefined;
}

/** rules/links.json `documents`: a file is a document when its extension is a key of `extensions`. */
export function documentPredicate(extensions: Readonly<Record<string, string>>): (file: string) => boolean {
  const known = new Set(Object.keys(extensions).map(key => key.toLowerCase()));
  return file => { const extension = extensionOf(file); return !!extension && known.has(extension); };
}

export interface LinkRules { extensions: Record<string, string>; [key: string]: unknown }

let cachedRules: LinkRules | undefined;
/**
 * rules/links.json of the package (or `KIMONO_LINK_RULES`). Read once; throws when the file cannot be found, so a
 * packaging that forgets `rules/` fails loudly instead of building a graph without documents.
 */
export function loadLinkRules(file = process.env.KIMONO_LINK_RULES): LinkRules {
  if (!file) return cachedRules ??= checkedRules(defaultLinkRules as unknown as LinkRules, "embedded rules/links.json");
  return checkedRules(JSON.parse(readFileSync(file, "utf8")) as LinkRules, file);
}

function checkedRules(rules: LinkRules, origin: string): LinkRules {
  if (!rules || typeof rules.extensions !== "object") throw new Error(`${origin} has no extensions table`);
  return rules;
}

/** Requested limits capped by the project limits; maxFiles is at least 1 (tatami-views `clampLimits`). */
export function clampLimits(requested: Partial<GraphLimits> = {}, project: GraphLimits = defaultLimits): GraphLimits {
  const pick = (value: number | undefined, max: number) =>
    Number.isInteger(value) && value! >= 0 ? Math.min(value!, max) : max;
  return { depth: pick(requested.depth, project.depth), maxFiles: Math.max(1, pick(requested.maxFiles, project.maxFiles)) };
}

/** Normalizes a ROOT-relative path argument (tatami-views trims leading and trailing `/`). */
export const trimSlashes = (value: string) => value.replace(/^\/+|\/+$/g, '');
