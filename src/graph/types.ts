/**
 * code-graph/1 types (schemas/code-graph-1.schema.json). The response forms (`GraphNode`, `FocusNode`, `GraphResult`,
 * `FocusResult`, `SearchEntry`) are exactly those of tatami-views, ported under MIT (decision D-10).
 */

export type ReferenceKind = 'import' | 'include' | 'link' | 'call' | 'mention';
export type Confidence = 'import' | 'local' | 'name' | 'explicit';
export type SymbolKind = 'module' | 'namespace' | 'class' | 'struct' | 'interface' | 'trait' | 'enum' | 'enum_member'
  | 'type_alias' | 'function' | 'method' | 'constructor' | 'property' | 'field' | 'variable' | 'constant' | 'macro'
  | 'heading' | 'section' | 'key';

export interface LineRange { start: number; end: number }

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  range: LineRange;
  /** Qualified name of the enclosing symbol; absent at file scope. */
  parent?: string;
  signature?: string;
}

/** Raw outgoing reference: `to` lists the candidates by priority (ROOT-relative paths, or symbol candidates for calls). */
export interface Reference {
  to: string[];
  kind: ReferenceKind;
  weak?: true;
  confidence: Confidence;
  line: number;
  /** Enclosing symbol (qualified name) of the occurrence. */
  from?: string;
}

/** Output of the worker `analyze` command for one file. */
export interface FileAnalysis {
  path: string;
  language: string;
  symbols: CodeSymbol[];
  references: Reference[];
  /** Names the file calls or includes that no file of the workspace defines: a later definition concerns it. */
  unknown?: string[];
  /** The analyser broke on this file: nothing is known of its content. */
  failed?: true;
}

export interface GraphLimits { depth: number; maxFiles: number }
export type FocusLimits = GraphLimits;

export const defaultLimits: Readonly<GraphLimits> = Object.freeze({ depth: 2, maxFiles: 100 });
export const defaultFocusLimits: Readonly<FocusLimits> = Object.freeze({ depth: 2, maxFiles: 50 });

export interface GraphNode { path: string; links: string[]; backlinks: string[]; broken: string[]; excluded?: ExcludedTarget[] }
/**
 * Unresolved link whose target is out of the corpus rather than absent (Kimono addition, never in tatami-views forms
 * built by `LinkIndex`): `ignored` (.gitignore, .git/info/exclude), `policy` (secrets, temporary files, config
 * exclude/include, excluded directories), `hidden` (a `.` segment), `snapshot` (exists, visible, but outside the
 * snapshot, e.g. narrowed by `paths`). `hidden` and path-rule `policy` targets are never probed on disk.
 */
export interface ExcludedTarget { path: string; reason: 'ignored' | 'policy' | 'hidden' | 'snapshot' }
export interface FocusNode extends GraphNode { rank: number }
export interface GraphResult { root: string; directories: string[]; nodes: GraphNode[]; truncated: boolean; limits: GraphLimits }
export interface FocusResult { focus: string; nodes: FocusNode[]; truncated: boolean; limits: FocusLimits }
export interface SearchEntry { path: string; name: string }

export type NodeKind = 'file' | 'directory' | 'symbol' | 'term';
export type EdgeType = 'imports' | 'includes' | 'links_to' | 'contains' | 'defines' | 'calls' | 'mentions' | 'is_a' | 'see_also';

/** Typed node. id: file → path; directory → path + `/` (`/` for the root); symbol → `<path>#<qualifiedName>`. */
export interface TypedNode {
  id: string;
  kind: NodeKind;
  type: string;
  path?: string;
  name?: string;
  range?: LineRange;
  parent?: string;
  repository?: string;
}

/** Typed edge between node ids; `repository` names the target repository when the edge leaves the source's (D-8). */
export interface TypedEdge {
  from: string;
  to: string;
  type: EdgeType;
  weak?: true;
  confidence?: Confidence;
  line?: number;
  repository?: string;
}

export const edgeTypeOf: Readonly<Record<ReferenceKind, EdgeType>> = Object.freeze({
  import: 'imports', include: 'includes', link: 'links_to', call: 'calls', mention: 'mentions',
});
