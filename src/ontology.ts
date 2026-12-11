import path from 'node:path';
// A byte-for-byte copy of schemas/ontology.default.json (tests/ontology.test.ts checks it): the image and the
// VSIX ship `src/` compiled into `dist/`, and tsc only emits JSON that lives under `rootDir`.
import defaultRegistry from './ontology.default.json' with { type: 'json' };

/**
 * ontology/1 type registry (lot O0). One registry types every file for the structure view, the knowledge
 * kinds of the `aikido` tool and the `type` filter of the search tools. Node types form an `is_a` tree under
 * `root`; file-typing rules are evaluated by descending priority, then registry order, and `fallback` types
 * a file that no rule matches. The old vocabularies stay available as compatibility views (bottom of file).
 */

export interface OntologyRule {
  priority: number;
  /** Lower-cased extensions without the dot. */
  extensions?: string[];
  /** Exact basenames (case-sensitive). */
  names?: string[];
  /** Regex tested on the basename. */
  namePattern?: string;
  /** Regex tested on the ROOT-relative path. */
  pathPattern?: string;
  /** Flags of namePattern and pathPattern. */
  flags?: string;
  /** Regex tested (multiline) on the first bytes of the file; read only when the other conditions match. */
  head?: string;
}

export interface OntologyNodeType {
  id: string;
  label: string;
  description?: string;
  parent?: string;
  group?: string;
  abstract?: boolean;
  rules?: OntologyRule[];
}

export interface OntologyEdgeType { id: string; label: string; from?: string[]; to?: string[]; description?: string }

export interface OntologyRegistry {
  schema: 'ontology/1';
  id: string;
  label?: string;
  extends?: string;
  root: string;
  fallback: string;
  evaluation?: string;
  nodeTypes: OntologyNodeType[];
  edgeTypes: OntologyEdgeType[];
  legacy?: Record<string, { description: string; values?: Record<string, string[]>; note?: string }>;
}

export interface FileTypeInfo { label: string; group: string }

interface CompiledRule {
  type: string;
  priority: number;
  order: number;
  extensions?: ReadonlySet<string>;
  names?: ReadonlySet<string>;
  name?: RegExp;
  path?: RegExp;
  head?: RegExp;
}

/** Root of the file types: every file type is `file` or one of its descendants. */
export const FILE_TYPE = 'file';
/** Type of the glossary concept nodes (lot O1, code-graph/1 node kind `term`). */
export const TERM_TYPE = 'term';

export class Ontology {
  readonly id: string;
  readonly root: string;
  readonly fallback: string;
  private readonly nodes = new Map<string, OntologyNodeType>();
  private readonly children = new Map<string, string[]>();
  private readonly rules: CompiledRule[];
  private readonly headRules: boolean;
  private readonly legacy: NonNullable<OntologyRegistry['legacy']>;
  private readonly edges: readonly OntologyEdgeType[];
  private fileTypeTable: ReadonlyMap<string, FileTypeInfo> | undefined;

  constructor(registry: OntologyRegistry) {
    if (registry.schema !== 'ontology/1') throw new Error('Ontology registry must declare schema ontology/1');
    this.id = registry.id;
    this.root = registry.root;
    this.fallback = registry.fallback;
    for (const node of registry.nodeTypes) {
      if (this.nodes.has(node.id)) throw new Error(`Duplicate ontology type: ${node.id}`);
      this.nodes.set(node.id, node);
    }
    for (const node of registry.nodeTypes) {
      if (node.id === this.root) { if (node.parent) throw new Error(`Ontology root ${node.id} cannot have a parent`); continue; }
      if (!node.parent || !this.nodes.has(node.parent)) throw new Error(`Ontology type ${node.id} has an unknown parent: ${node.parent}`);
      const list = this.children.get(node.parent) ?? [];
      list.push(node.id);
      this.children.set(node.parent, list);
    }
    if (!this.nodes.has(this.root)) throw new Error(`Unknown ontology root: ${this.root}`);
    if (!this.nodes.has(this.fallback)) throw new Error(`Unknown ontology fallback: ${this.fallback}`);
    for (const node of registry.nodeTypes) this.ancestors(node.id); // throws on a cycle
    const rules: CompiledRule[] = [];
    registry.nodeTypes.forEach((node, t) => (node.rules ?? []).forEach((rule, r) => {
      const where = `ontology rule #${r + 1} of ${node.id}`;
      const regex = (source: string | undefined, flags: string) => {
        if (source === undefined) return undefined;
        try { return new RegExp(source, flags); } catch { throw new Error(`${where}: invalid regex ${source}`); }
      };
      if (!rule.extensions && !rule.names && !rule.namePattern && !rule.pathPattern) throw new Error(`${where} has no condition`);
      rules.push({
        type: node.id, priority: rule.priority, order: t * 1000 + r,
        ...(rule.extensions ? { extensions: new Set(rule.extensions) } : {}),
        ...(rule.names ? { names: new Set(rule.names) } : {}),
        ...(rule.namePattern ? { name: regex(rule.namePattern, rule.flags ?? '') } : {}),
        ...(rule.pathPattern ? { path: regex(rule.pathPattern, rule.flags ?? '') } : {}),
        ...(rule.head ? { head: regex(rule.head, 'm') } : {}),
      });
    }));
    this.rules = rules.sort((a, b) => b.priority - a.priority || a.order - b.order);
    this.headRules = this.rules.some(rule => rule.head);
    this.legacy = registry.legacy ?? {};
    this.edges = registry.edgeTypes;
  }

  has(id: string): boolean { return this.nodes.has(id); }
  nodeType(id: string): OntologyNodeType | undefined { return this.nodes.get(id); }
  nodeTypes(): IterableIterator<OntologyNodeType> { return this.nodes.values(); }
  edgeTypes(): readonly OntologyEdgeType[] { return this.edges; }
  parent(id: string): string | undefined { return this.nodes.get(id)?.parent; }
  edgeType(id: string): OntologyEdgeType | undefined { return this.edges.find(edge => edge.id === id); }

  /** True when the registry allows an edge of this type between nodes of these types (`from`/`to` include sub-types). */
  allowsEdge(edge: string, fromType: string, toType: string): boolean {
    const definition = this.edgeType(edge);
    const fits = (allowed: string[] | undefined, type: string) => !allowed || allowed.some(item => this.isA(type, item));
    return definition !== undefined && fits(definition.from, fromType) && fits(definition.to, toType);
  }

  /** `is_a` chain of a type, nearest first and ending with the root; empty for the root or an unknown id. */
  ancestors(id: string): string[] {
    const chain: string[] = [];
    for (let current = this.nodes.get(id)?.parent; current !== undefined; current = this.nodes.get(current)?.parent) {
      if (chain.includes(current) || current === id) throw new Error(`Ontology cycle at ${id}`);
      chain.push(current);
    }
    return chain;
  }

  /** True when `id` is `ancestor` or one of its descendants. */
  isA(id: string, ancestor: string): boolean {
    return id === ancestor ? this.nodes.has(id) : this.ancestors(id).includes(ancestor);
  }

  /** Direct sub-types, in registry order. */
  subtypes(id: string): readonly string[] { return this.children.get(id) ?? []; }

  /** The type and all its descendants (breadth-first, the type first); empty for an unknown id. */
  descendants(id: string, includeSelf = true): string[] {
    if (!this.nodes.has(id)) return [];
    const found = [id];
    for (let i = 0; i < found.length; i++) found.push(...this.subtypes(found[i]));
    return includeSelf ? found : found.slice(1);
  }

  /**
   * Type of a ROOT-relative path. Rules carrying a `head` condition only apply when `head` (the first bytes of
   * the file) is given.
   */
  typeOf(file: string, head?: string): string {
    const basename = path.posix.basename(file);
    const extension = path.posix.extname(basename).slice(1).toLowerCase();
    for (const rule of this.rules) {
      if (!matches(rule, file, basename, extension)) continue;
      if (rule.head && (head === undefined || !rule.head.test(head))) continue;
      return rule.type;
    }
    return this.fallback;
  }

  /** Like typeOf, reading the head of the file lazily: only when a rule whose other conditions match needs it. */
  async resolveType(file: string, readHead?: () => Promise<string | undefined>): Promise<string> {
    if (!this.headRules || !readHead) return this.typeOf(file);
    const basename = path.posix.basename(file);
    const extension = path.posix.extname(basename).slice(1).toLowerCase();
    let head: string | undefined;
    let loaded = false;
    for (const rule of this.rules) {
      if (!matches(rule, file, basename, extension)) continue;
      if (rule.head) {
        if (!loaded) { head = await readHead(); loaded = true; }
        if (head === undefined || !rule.head.test(head)) continue;
      }
      return rule.type;
    }
    return this.fallback;
  }

  /** Concrete file types (`file` and its non-abstract descendants) with their label and group. */
  fileTypes(): ReadonlyMap<string, FileTypeInfo> {
    if (!this.fileTypeTable) {
      const table = new Map<string, FileTypeInfo>();
      for (const id of this.descendants(FILE_TYPE)) {
        const node = this.nodes.get(id)!;
        if (node.abstract) continue;
        table.set(id, { label: node.label, group: this.group(id) });
      }
      this.fileTypeTable = table;
    }
    return this.fileTypeTable;
  }

  /** Group of a type, inherited from the nearest ancestor that sets one; `other` otherwise. */
  group(id: string): string {
    for (const current of [id, ...this.ancestors(id)]) { const group = this.nodes.get(current)?.group; if (group) return group; }
    return 'other';
  }

  /** Values of a legacy vocabulary (`structure.type`, `retrieval.type`, `knowledge.kind`), in registry order. */
  legacyValues(vocabulary: string): string[] { return Object.keys(this.legacy[vocabulary]?.values ?? {}); }

  /** Registry types a legacy value stands for (each with its descendants when used as a filter). */
  legacyTypes(vocabulary: string, value: string): readonly string[] | undefined {
    if (vocabulary === 'structure.type') return this.nodes.has(value) ? [value] : undefined;
    return this.legacy[vocabulary]?.values?.[value];
  }
}

function matches(rule: CompiledRule, file: string, basename: string, extension: string): boolean {
  return (!rule.extensions || rule.extensions.has(extension)) && (!rule.names || rule.names.has(basename))
    && (!rule.name || rule.name.test(basename)) && (!rule.path || rule.path.test(file));
}

export const DEFAULT_ONTOLOGY = new Ontology(defaultRegistry as OntologyRegistry);

export const typeOf = (file: string, head?: string): string => DEFAULT_ONTOLOGY.typeOf(file, head);
export const ancestors = (id: string): string[] => DEFAULT_ONTOLOGY.ancestors(id);
export const subtypes = (id: string): readonly string[] => DEFAULT_ONTOLOGY.subtypes(id);
export const descendants = (id: string, includeSelf = true): string[] => DEFAULT_ONTOLOGY.descendants(id, includeSelf);
export const isA = (id: string, ancestor: string): boolean => DEFAULT_ONTOLOGY.isA(id, ancestor);

// ---------------------------------------------------------------------------------------------------------
// Compatibility views. The old vocabularies keep their exact results: their path tests are wider or narrower
// than the registry rules (any extension, case-insensitive paths, `*_list.md` files), so they live here as
// aliases, and the registry adds only its sub-types.

export type KnowledgeKind = 'command' | 'agent' | 'skill' | 'workflow' | 'knowledge';

/** knowledge.kind aliases, tested in this order on the lower-cased path (historical `classify()`). */
const KNOWLEDGE_ALIASES: ReadonlyArray<[Exclude<KnowledgeKind, 'knowledge'>, readonly RegExp[]]> = [
  ['command', [/(^|\/)commands\//, /(^|\/)commands_list\.md$/]],
  ['workflow', [/(^|\/)workflows\//]],
  ['agent', [/(^|\/)(agents|personas)\//, /(^|\/)agents_list\.md$/]],
  ['skill', [/(^|\/)skills\//, /(^|\/)skills_list\.md$/, /(^|\/)skills?\.md$/]],
];

/** Knowledge kind of a path: its alias, or a registry type that is_a one of the kind's types. */
export function knowledgeKind(file: string, ontology: Ontology = DEFAULT_ONTOLOGY): KnowledgeKind {
  const normalized = file.toLowerCase();
  let type: string | undefined;
  for (const [kind, aliases] of KNOWLEDGE_ALIASES) {
    if (aliases.some(alias => alias.test(normalized))) return kind;
    type ??= ontology.typeOf(file);
    if ((ontology.legacyTypes('knowledge.kind', kind) ?? []).some(ancestor => ontology.isA(type!, ancestor))) return kind;
  }
  return 'knowledge';
}

/** Values of the search `type` filter: the legacy retrieval vocabulary, then the registry types added since. */
export const RETRIEVAL_TYPES: readonly string[] = [...DEFAULT_ONTOLOGY.legacyValues('retrieval.type'), 'workflow'];

/** Legacy `type` reported for a search hit (historical `structureType()` of src/retrieval.ts). */
export function retrievalType(file: string): string {
  if (/\.(md|mdx|mdc)$/i.test(file)) {
    if (/(^|\/)(personas|agents)\//.test(file)) return 'agent';
    if (/(^|\/)concepts\//.test(file)) return 'concept';
    if (/(^|\/)techniques\//.test(file)) return 'technique';
    if (/(^|\/)use_cases\//.test(file)) return 'use_case';
    if (/(^|\/)hard_points\//.test(file)) return 'hard_point';
    return 'markdown';
  }
  if (file.endsWith('.sh')) return 'script';
  if (/\.(json|ya?ml|toml)$/i.test(file)) return 'config';
  return 'file';
}

/**
 * Predicate of the search `type` filter. A legacy value keeps its historical match; when it names a registry
 * type (agent, concept…), files whose registry type is a strict sub-type of it match too. A registry type
 * added since (`workflow`) matches itself and its sub-types. `markdown`, `script`, `config` and `file` are
 * vocabulary buckets, not registry types: they never expand (`file` would otherwise select every file).
 */
export function retrievalTypeFilter(value: string, ontology: Ontology = DEFAULT_ONTOLOGY): (file: string) => boolean {
  if (!RETRIEVAL_TYPES.includes(value)) throw new Error('Invalid structure type');
  const legacy = ontology.legacyValues('retrieval.type').includes(value);
  const expands = ontology.has(value) && value !== FILE_TYPE;
  const below = expands ? new Set(ontology.descendants(value, !legacy)) : undefined;
  return file => (legacy && retrievalType(file) === value) || (below !== undefined && below.size > 0 && below.has(ontology.typeOf(file)));
}
