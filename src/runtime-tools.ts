import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { lstat, rm } from 'node:fs/promises';
import path from 'node:path';
import { AikidoKnowledgeBase } from './knowledge.js';
import { nestedRepositoryStates, RepositoryAccess } from './repository.js';
import { declaredRepositories } from './repositories.js';
import { Retrieval, RETRIEVAL_PROPERTIES, READ_PROPERTIES, integer, selection } from './retrieval.js';
import { synchronizationPaths } from './synchronization.js';
import { currentPrincipal } from './principal.js';
import { indexInfos, sourceSnapshot } from './index-basis.js';
import { snapshotsFor, type KnowledgeSnapshot } from './snapshots.js';
import {
  readProjectPolicy, readRemoteSourceMetadata, readRetargetMetadata,
  saveRetargetMetadata, writeRemoteSourceMetadata,
} from './project-policy.js';
import { publishRemoteKnowledge, remoteSyncChanges } from './remote-sync.js';
import { readGitProfileFile, type GitCredentialResolver, type GitReadProfile } from './git-profile.js';
import { KnowledgeCollaboration } from './collaboration.js';
import { plannedSearch, primeQueryVectors } from './planned-search.js';
import { mapBounded, searchBatchConcurrency } from './concurrency.js';
import { SERVER_INFO } from './server-info.js';
import { searchCacheFor, type SearchResult } from './search-cache.js';
import { rerankSettings, type RerankOutcome } from './rerank.js';
import { EMBEDDING_POLICIES } from './embedding-models.js';
import { buildStructure } from './structure.js';
import { loadTypeResolver } from './structure-types.js';
import { GRAPH_TOOL, graphToolsFor, SNAPSHOT_ID } from './graph-tools.js';
import { pack, validatePack } from './pack.js';
import type { CodeSymbol } from './graph/index.js';

export interface RuntimeRequestContext {
  gitProfile?: GitReadProfile | null;
  resolveGitProfile?: GitCredentialResolver;
  allowLocalGitProfile?: boolean;
}

/** K4 additions to aikido_search and aikido_file (budgeted on their own in tests/server.test.ts). */
export const CODE_SEARCH_PROPERTIES = { snap: { enum: ['symbol'] }, expand: { enum: ['graph'] } } as const;
export const CODE_FILE_PROPERTIES = { detail: { enum: ['signatures'] } } as const;
/** K7 `pack` (E1) on aikido_search, budgeted on its own in tests/server.test.ts. */
export const PACK_SEARCH_PROPERTIES = {
  pack: { type: 'boolean', description: 'One query: symbols, signatures, text, callers, neighbours in maxBytes.' },
} as const;

/** K9b optional reranker (D2) on aikido_search, budgeted on its own in tests/server.test.ts. */
export const RERANK_SEARCH_PROPERTIES = {
  rerank: { type: 'boolean', description: 'Reranker reorders top 20 hits.' },
} as const;

export const SEARCH_PROPERTIES = {
  ...RETRIEVAL_PROPERTIES,
  detail: { type: 'string', enum: ['compact', 'locations', 'excerpts'], default: 'compact', description: 'locations adds diagnostics; excerpts adds text.' },
  contextLines: { type: 'integer', minimum: 0, maximum: 20, description: 'Excerpts only; alone selects excerpts (legacy).' },
  query: { type: 'string', minLength: 1, description: 'One query, or use queries.' },
  queries: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1 },
    description: 'Ordered batch; shared options/budget (>=4096 bytes); per-query errors; resume at nextQuery.' },
  vector: { type: 'array', minItems: 1, maxItems: 16384, items: { type: 'number' } },
  embeddingModel: { type: 'string', description: 'Vector only: exact aikido_embed model and preprocessing.' },
  mode: { type: 'string', enum: ['literal', 'regex', 'text', 'semantic', 'hybrid'], default: 'literal' },
  regex: { type: 'boolean' },
  enrich: { type: 'boolean', default: true, description: 'Declared vocabulary aliases only; no translation/LLM.' },
  kind: { type: 'string', enum: ['command', 'agent', 'skill', 'workflow', 'knowledge'] },
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 25, description: 'Hits per query.' },
  ...CODE_SEARCH_PROPERTIES,
  ...PACK_SEARCH_PROPERTIES,
  ...RERANK_SEARCH_PROPERTIES,
};

/** PIL-43 work session additions to aikido_snapshot; budgeted on their own (they postdate the v0.6.0 baseline). */
export const WORK_SESSION_OPERATIONS = ['write', 'checkpoint', 'status', 'close'] as const;
export const WORK_SESSION_HINT = ' session: shared task view; write {path,content|null,base:read sha256|null}; checkpoint=commit; status; close.';
export const WORK_SESSION_PROPERTIES = {
  session: { type: 'string' },
  changes: { type: 'array', items: { type: 'object' } },
  message: { type: 'string' },
} as const;

/** K0b: features a host checks before relying on them (the Core Agent binds sessions only with bound-session). */
export const CAPABILITIES = ['work-session', 'bound-session', 'tool-profiles', 'call-journal', 'code-graph', 'pack', 'graph-impact', 'checked-writes'] as const;
/**
 * K0b: tools listed in the `agent` profile (KIMONO_TOOLS / x-kimono-tools); aikido_snapshot stays for write, checkpoint
 * and close of the bound session; aikido_graph joins when it exists.
 */
export const AGENT_PROFILE_TOOLS = ['aikido_snapshot', 'aikido_search', 'aikido_file', 'aikido_structure', 'aikido_graph'];

export const RUNTIME_TOOLS: Tool[] = [
  {
    name: 'aikido_models',
    description: 'Models: status (detail=all); confirmed install/configure (custom {code,documents}). ROOT unchanged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['status', 'install', 'configure'] },
        model: { type: 'string' },
        policy: { type: 'string', enum: [...EMBEDDING_POLICIES] },
        custom: { type: 'object' },
        confirmed: { type: 'boolean' },
        detail: { type: 'boolean' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'aikido_snapshot',
    description: 'Begin/end snapshot; reused unless fresh; share id. workRoot: worktree.' + WORK_SESSION_HINT,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['begin', 'end', ...WORK_SESSION_OPERATIONS] },
        snapshotId: { type: 'string', description: 'end: from begin; bound: omit.' },
        paths: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'array', minItems: 1, maxItems: 256, items: { type: 'string', minLength: 1 } }],
          description: 'begin: ROOT subtrees, no globs.' },
        owner: { type: 'string', description: 'begin: merge this user overlay.' },
        workRoot: { type: 'string' },
        ...WORK_SESSION_PROPERTIES,
        fresh: { type: 'boolean' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'aikido_embed',
    description: 'info: identity/preprocessing/hashes; embed: local query/document vector. Read-only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      oneOf: [
        { required: ['operation'], properties: { operation: { const: 'info' } }, not: { anyOf: [{ required: ['text'] }, { required: ['usage'] }] } },
        { required: ['text'], properties: { operation: { const: 'embed' } } },
      ],
      properties: {
        operation: { type: 'string', enum: ['embed', 'info'], default: 'embed' },
        text: { type: 'string', minLength: 1, description: 'Nonblank; <=32768 UTF-8 bytes.' },
        usage: { type: 'string', enum: ['query', 'document'], default: 'query' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'aikido_root',
    description: 'Server, ROOT, corpus policy, readiness (detail=all); Git optional.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['status'] },
        detail: { type: 'boolean' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'aikido_search',
    description: 'Search snapshot: query or queries[] batch; compact=paths/ranges, no text. text=terms, literal=phrase, regex=pattern, semantic=meaning, hybrid=both. Read hits in one aikido_file ranges batch.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      oneOf: [
        { required: ['query'] },
        { required: ['queries'] },
        { required: ['vector', 'embeddingModel', 'mode'], properties: { mode: { const: 'semantic' } } },
      ],
      properties: {
        ...SEARCH_PROPERTIES,
        snapshotId: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'aikido_index',
    description: 'External indexes only. status/cancel/reset: mode=semantic.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['update', 'rebuild', 'status', 'cancel', 'reset'] },
        mode: { type: 'string', enum: ['literal', 'semantic', 'all'], default: 'literal' },
        background: { type: 'boolean', default: false, description: 'Full semantic only; poll status. Rebuild keeps the old index until success.' },
        paths: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'array', minItems: 1, maxItems: 256, items: { type: 'string', minLength: 1 } }],
          description: 'update: relative subtrees/deletions, no globs.' },
      },
    },
  },
  {
    name: 'aikido_git',
    description: 'infos (detail=all), retarget URL, sync remote knowledge (keeps conflicts). No Git mutation; host credentials.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['operation'],
      allOf: [{
        if: { properties: { operation: { const: 'retarget' } }, required: ['operation'] },
        then: { required: ['gitUrl'] },
      }, {
        if: { properties: { operation: { enum: ['infos', 'retarget'] } }, required: ['operation'] },
        then: { not: { required: ['connectionId'] } },
      }],
      properties: {
        operation: { type: 'string', enum: ['infos', 'sync', 'retarget'] },
        detail: { type: 'boolean' },
        mode: { type: 'string', enum: ['literal', 'semantic', 'all'], default: 'all' },
        gitUrl: { type: 'string', description: 'retarget: HTTPS/SSH, no credentials.' },
        branch: { type: ['string', 'null'], description: 'Existing branch; omit=remote HEAD.' },
        connectionId: { type: 'string', maxLength: 128, pattern: '^[A-Za-z0-9_-]*$', description: 'sync: host credential ID, no secret; empty=anonymous.' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'aikido_collaboration',
    description: 'AI-KIDO revisions, not Git; guidance first. same-root: no staging, sync reindexes; replica: sync=stage+publish.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['guidance', 'mode', 'status', 'compare', 'read', 'publish', 'stage', 'overlay', 'sync', 'discard'] },
        clientRoot: { type: 'string', description: 'Absolute client workspace; ROOT => same-root.' },
        owner: { type: 'string', description: 'Overlay id (default "default").' },
        localManifest: { type: 'object', additionalProperties: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          description: 'Path->SHA-256; omit for ROOT.' },
        baseVersion: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        expectedSharedVersion: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        sharedVersion: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        paths: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' }, description: 'read/discard paths.' },
        offset: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
        changes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['path', 'content'],
          properties: { path: { type: 'string' }, content: { type: ['string', 'null'] } } },
          description: 'UTF-8 text files the index accepts; null deletes. Page large sets with repeated stage calls.' },
        resolutions: { type: 'object', additionalProperties: { type: 'string', enum: ['local', 'shared'] } },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'aikido_structure',
    description: 'Snapshot file tree, indexed or not: "dir/" keys, file=[type,idx,size]. since=v skips unchanged.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        snapshotId: { type: 'string' },
        path: { type: 'string', description: 'ROOT-relative subtree, no glob.' },
        depth: { type: 'integer', minimum: 1, maximum: 64 },
        type: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        idx: { type: 'integer', enum: [0, 1] },
        since: { type: 'string' },
        format: { type: 'string', enum: ['tree', 'text'] },
        legend: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 50000, default: 5000 },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'aikido_file',
    description: 'Read snapshot; prefer ranges[] across files (1-based inclusive, merged); follow remaining if truncated. Also metadata, outline, lines/section; full last.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['operation'],
      oneOf: [
        { required: ['ranges'], properties: { operation: { const: 'ranges' } } },
        { required: ['path'], properties: { operation: { enum: ['metadata', 'outline', 'read'] } } },
      ],
      properties: {
        ...READ_PROPERTIES,
        offset: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        operation: { type: 'string', enum: ['ranges', 'metadata', 'outline', 'read'] }, path: { type: 'string' },
        ranges: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', additionalProperties: false, required: ['path', 'startLine'],
          properties: { path: { type: 'string' }, startLine: { type: 'integer', minimum: 1 }, endLine: { type: 'integer', minimum: 1 } } } },
        contextLines: { type: 'integer', minimum: 0, maximum: 20, default: 0, description: 'ranges only; context before merging.' },
        snapshotId: { type: 'string' },
        ...CODE_FILE_PROPERTIES,
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  GRAPH_TOOL,
];

const runtimes = new WeakMap<AikidoKnowledgeBase, RuntimeTools>();
export function runtimeFor(knowledge: AikidoKnowledgeBase, responseMetadata?: Record<string, unknown>): RuntimeTools {
  let runtime = runtimes.get(knowledge);
  if (!runtime) {
    runtime = new RuntimeTools(knowledge, responseMetadata);
    runtimes.set(knowledge, runtime);
  }
  return runtime;
}

class RuntimeTools {
  private pending: Promise<unknown> = Promise.resolve();
  private readonly repository: RepositoryAccess;
  private readonly collaboration: KnowledgeCollaboration;
  readonly retrieval: Retrieval;
  constructor(private readonly knowledge: AikidoKnowledgeBase,
    private readonly responseMetadata: Record<string, unknown> = {}) {
    this.repository = new RepositoryAccess(knowledge.root);
    this.collaboration = new KnowledgeCollaboration(knowledge);
    this.retrieval = new Retrieval(knowledge, responseMetadata);
  }

  async call(name: string, input: Record<string, unknown>, context: RuntimeRequestContext = {}): Promise<string> {
    if (name === 'aikido_snapshot') return this.dispatch(name, input);
    if (name === 'aikido_structure') {
      return snapshotsFor(this.knowledge).withResolvedSnapshot(text(input, 'snapshotId'), async (snapshot, used, source) =>
        withSnapshotId(JSON.stringify(await buildStructure({
          structure: snapshot.structure, structureVersion: snapshot.structureVersion,
          corpusRoot: snapshot.knowledge.root, sourceRoot: this.knowledge.root,
        }, input, await loadTypeResolver())), used, source));
    }
    if (name === 'aikido_graph') {
      return snapshotsFor(this.knowledge).withResolvedSnapshot(text(input, 'snapshotId'), async (snapshot, used, source) =>
      {
        const tools = graphToolsFor(this.knowledge);
        // since=<snapshotId> (K7): keep that earlier snapshot open during the call when it still is (exact texts).
        let result: string | undefined;
        if (input.operation === 'impact' && typeof input.since === 'string' && SNAPSHOT_ID.test(input.since) && input.since !== used) {
          let inner: { value?: string; error?: unknown } | undefined;
          try {
            inner = await snapshotsFor(this.knowledge).withSnapshot(input.since, (older: KnowledgeSnapshot) =>
              tools.call(snapshot, input, older).then(value => ({ value }), (error: unknown) => ({ error })));
          } catch { /* closed or unknown: its cached graph, if any, is used below */ }
          if (inner && 'error' in inner) throw inner.error;
          result = inner?.value;
        }
        result ??= await tools.call(snapshot, input);
        // find answers the bare tatami-views searchResult array (no envelope); objects carry the snapshotId used.
        return input.operation === 'find' ? result : withSnapshotId(result, used, source);
      });
    }
    if (name === 'aikido_search' || name === 'aikido_file') {
      return snapshotsFor(this.knowledge).withResolvedSnapshot(text(input, 'snapshotId'), async (snapshot, used, source) => withSnapshotId(await (async () => {
        const runtime = runtimeFor(snapshot.knowledge, snapshotMetadata(snapshot));
        runtime.retrieval.code ??= graphToolsFor(this.knowledge).codeContext(snapshot);
        const mode = input.mode;
        const semantic = name === 'aikido_search' && (mode === 'semantic' || mode === 'hybrid');
        let availability: { error: string; index: unknown } | undefined;
        if (semantic && !snapshot.paths && snapshot.knowledge.semanticIndex.status().phase === 'unknown') {
          const source = this.knowledge.semanticIndex;
          if (!await snapshot.knowledge.semanticIndex.seedFrom(source, snapshot.version, snapshot.basisVersion)) {
            const status = source.status();
            if (status.phase !== 'unknown') {
              if (status.phase === 'ready') source.warmup();
              availability = { error: status.error ?? (status.phase === 'ready'
                ? 'Semantic index is preparing: it no longer matches the files, an update has started. Poll aikido_index status; lexical search remains available.'
                : 'Semantic index is preparing. Poll aikido_index status; lexical search remains available.'),
                index: source.status() };
            }
          }
        }
        if (name === 'aikido_search' && input.pack !== undefined) {
          validatePack(input);
          const { pack: packed, ...rest } = input;
          input = rest;
          if (packed === true) {
            integer(rest, 'maxBytes', 16384, 2048, 262144);
            integer(rest, 'limit', 8, 1, 100);
            return JSON.stringify(await pack(rest, {
              graph: await graphToolsFor(this.knowledge).graphFor(snapshot),
              search: options => runtime.execute('aikido_search', options, {}, availability),
              read: async file => {
                try {
                  const { entry, content } = await snapshot.knowledge.read(file);
                  return entry.metadata || content.includes('\0') ? undefined : content;
                } catch { return undefined; }
              },
              symbols: (file, content) => runtime.retrieval.code!.symbols(file, content) as Promise<readonly CodeSymbol[] | undefined>,
            }));
          }
        }
        const result = await runtime.execute(name, input, {}, availability);
        const compact = name === 'aikido_search' && (input.queries !== undefined || input.detail === 'compact'
          || input.detail === undefined && input.contextLines === undefined);
        // KM5: reads and ranges are tied to the snapshotId; version and provenance come with begin and metadata.
        const compactFile = name === 'aikido_file' && input.operation !== 'metadata' && input.operation !== 'outline';
        return compact || compactFile ? result : decorateSnapshotResult(result, snapshot);
      })(), used, source), name === 'aikido_file' ? requestedFiles(input) : undefined);
    }
    if (name === 'aikido_index' && (input.operation === 'status' || input.operation === 'cancel' || input.operation === 'reset')) {
      const operation = input.operation;
      if (input.paths !== undefined) throw new Error('paths requires operation=update');
      if (input.mode !== 'semantic') throw new Error(`Index ${operation} requires mode=semantic`);
      // These bypass the serialized queue on purpose: cancel must act while an index operation holds it.
      if (operation === 'cancel') return JSON.stringify(await this.knowledge.semanticIndex.cancel());
      if (operation === 'reset') return JSON.stringify(await this.knowledge.semanticIndex.reset());
      return JSON.stringify(this.knowledge.semanticIndex.status());
    }
    return this.dispatch(name, input, context);
  }

  private dispatch(name: string, input: Record<string, unknown>, context: RuntimeRequestContext = {}): Promise<string> {
    const action = this.pending.then(() => this.execute(name, input, context));
    this.pending = action.then(() => undefined, () => undefined);
    return action;
  }

  private async execute(name: string, input: Record<string, unknown>, context: RuntimeRequestContext = {},
    semanticAvailability?: { error: string; index: unknown }): Promise<string> {
    if (name === 'aikido_models') {
      const operation = input.operation;
      const allowed = operation === 'status' ? ['operation', 'detail'] : operation === 'install'
        ? ['operation', 'model', 'confirmed'] : operation === 'configure' ? ['operation', 'policy', 'confirmed', 'custom'] : [];
      if (!allowed.length || Object.keys(input).some(key => !allowed.includes(key))) throw new Error('Invalid model operation or parameters.');
      if (operation === 'status') return JSON.stringify(compactModels(await this.knowledge.semanticIndex.models(), input.detail === true));
      if (operation === 'install') return JSON.stringify(await this.knowledge.semanticIndex.installModel(input.model, input.confirmed));
      return JSON.stringify(await this.knowledge.semanticIndex.configureModels(input.policy, input.confirmed, input.custom));
    }
    // Collaboration covers the files the index covers in both modes; replacing ROOT from a remote Git repository stays AI-KIDO-only.
    if (this.knowledge.config.mode === 'rag' && name === 'aikido_git' && input.operation !== 'infos') {
      throw new Error('RAG mode does not sync ROOT from a remote Git repository: remote Git sync is AI-KIDO-only. Use client tools for Git.');
    }
    if (name === 'aikido_snapshot') {
      const operation = text(input, 'operation', true);
      const manager = snapshotsFor(this.knowledge);
      if (operation === 'begin') {
        if (input.snapshotId !== undefined) throw new Error('begin does not accept snapshotId');
        if (input.fresh !== undefined && typeof input.fresh !== 'boolean') throw new Error('fresh must be a boolean');
        return JSON.stringify(await manager.begin(synchronizationPaths(input.paths), text(input, 'owner', false), input.fresh === true, text(input, 'workRoot', false), text(input, 'session', false)));
      }
      if (operation === 'end') {
        if (input.paths !== undefined || input.workRoot !== undefined) throw new Error('end does not accept paths or workRoot');
        return JSON.stringify(await manager.end(text(input, 'snapshotId', true)!));
      }
      if (operation === 'write') return JSON.stringify(await manager.write(manager.targetSession(text(input, 'snapshotId')), input.changes as never));
      if (operation === 'status') return JSON.stringify(manager.status());
      if (operation === 'close') return JSON.stringify(await manager.close(text(input, 'snapshotId'), text(input, 'session'), text(input, 'workRoot')));
      if (operation === 'checkpoint') return JSON.stringify(await manager.checkpoint(manager.targetSession(text(input, 'snapshotId')),
        currentPrincipal() ?? 'agent', text(input, 'message', true)!));
      throw new Error('operation must be begin, end, write or checkpoint');
    }
    if (name === 'aikido_embed') {
      const operation = input.operation ?? 'embed';
      if (operation === 'info') {
        if (input.text !== undefined || input.usage !== undefined) throw new Error('info does not accept text or usage');
        return JSON.stringify(await this.knowledge.semanticIndex.info());
      }
      if (operation !== 'embed') throw new Error('operation must be embed or info');
      const value = text(input, 'text', true)!;
      const usage = input.usage ?? 'query';
      if (usage !== 'query' && usage !== 'document') throw new Error('usage must be query or document');
      return JSON.stringify(await this.knowledge.semanticIndex.embed(value, usage));
    }
    if (name === 'aikido_root') {
      const operation = text(input, 'operation', true);
      if (operation === 'status') {
        const policy = await readProjectPolicy(this.knowledge.root);
        const retarget = await readRetargetMetadata(this.knowledge.searchIndex.directory);
        const { config: _config, skippedFiles: _skippedFiles, ...summary } = this.knowledge.corpusStatus;
        const detail = input.detail === true;
        return JSON.stringify({
          server: SERVER_INFO,
          root: this.knowledge.root, initialized: this.knowledge.isInitialized,
          corpus: detail ? this.knowledge.corpusStatus : summary,
          ...(detail ? {} : { detail: false }),
          policy,
          retarget,
          capabilities: CAPABILITIES,
          note: 'Knowledge-only MCP: project files and Git remotes are never modified.',
        });
      }
      throw new Error('Only operation=status is available; project files are never initialized or changed through MCP');
    }
    if (name === 'aikido_search') {
      if (input.queries !== undefined) return this.searchBatch(input, semanticAvailability);
      const kind = input.kind;
      if (kind !== undefined && kind !== 'agent' && kind !== 'skill' && kind !== 'command' && kind !== 'workflow' && kind !== 'knowledge') throw new Error('Invalid knowledge kind');
      const limit = input.limit ?? 25;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be between 1 and 100');
      if (input.regex !== undefined && typeof input.regex !== 'boolean') throw new Error('regex must be boolean');
      const mode = input.mode ?? (input.regex === true ? 'regex' : 'literal');
      if (mode !== 'literal' && mode !== 'regex' && mode !== 'text' && mode !== 'semantic' && mode !== 'hybrid') throw new Error('mode must be literal, regex, text, semantic or hybrid');
      if (input.regex === true && mode !== 'regex') throw new Error('regex=true conflicts with the requested search mode');
      if (input.enrich !== undefined && typeof input.enrich !== 'boolean') throw new Error('enrich must be boolean');
      const filter = selection(input, this.knowledge.isMemoryRoot, this.knowledge.config.repositories);
      integer(input, 'contextLines', 2, 0, 20);
      integer(input, 'maxBytes', 16384, 2048, 262144);
      if (input.rerank !== undefined) {
        if (typeof input.rerank !== 'boolean') throw new Error('rerank must be boolean');
        if (input.rerank && (input.vector !== undefined || (mode !== 'text' && mode !== 'semantic' && mode !== 'hybrid'))) {
          throw new Error('rerank requires a query with mode=text, semantic or hybrid');
        }
      }
      const cachedSearch = async (compute: () => Promise<SearchResult>): Promise<string> => {
        const key = JSON.stringify([mode, input.query, input.vector, input.embeddingModel, kind, limit,
          input.enrich !== false, input.scope, input.pathPrefix, input.repository, input.type, input.extension,
          mode === 'semantic' || mode === 'hybrid'
            ? [process.env.KIMONO_MODEL_DIR, process.env.KIMONO_CODE_PROFILE_ENABLED === 'true'
              ? process.env.KIMONO_CODE_MODEL_DIR : undefined] : undefined,
          mode === 'text' || mode === 'semantic' || mode === 'hybrid' ? rerankKey(input.rerank as boolean | undefined) : undefined]);
        let result: SearchResult;
        if (this.knowledge.immutable && !semanticAvailability) {
          // A degraded reranker (timeout, missing model, busy, error: D0 order kept) is never cached: the next
          // search tries again. Throwing makes the cache drop the entry; every waiter gets the result back.
          try {
            result = await searchCacheFor(this.knowledge).search(key, async () => {
              const computed = await compute();
              if (rerankDegraded(computed)) throw new DegradedSearch(computed);
              return computed;
            });
          } catch (error) {
            if (!(error instanceof DegradedSearch)) throw error;
            result = structuredClone(error.result);
          }
        } else result = await compute();
        return this.retrieval.search(input, result.results, result.metadata);
      };
      const semanticSearch = async (options: { query?: string; vector?: number[]; embeddingModel?: string }) => {
        return cachedSearch(async () => {
          const paths = this.knowledge.list(kind).filter(filter).map(entry => entry.path);
          const result = await this.knowledge.semanticIndex.run('search', { ...options, paths, kind, limit: limit + 1 });
          const { results, count: _count, ...metadata } = result;
          return { results, metadata };
        });
      };
      if (input.vector !== undefined) {
        if (mode !== 'semantic') throw new Error('vector requires mode=semantic');
        if (input.query !== undefined) throw new Error('Provide exactly one of query or vector');
        const vector = input.vector;
        if (!Array.isArray(vector) || vector.length < 1 || vector.length > 16384
          || !vector.every((value: unknown): value is number => typeof value === 'number'
            && Number.isFinite(value) && Math.abs(value) <= 3.4028234663852886e38)
          || !vector.some((value) => Math.abs(value) >= 1.1754943508222875e-38)) {
          throw new Error('vector must contain 1-16384 finite float32 numbers with non-zero norm');
        }
        const embeddingModel = text(input, 'embeddingModel', true)!;
        if (semanticAvailability) return this.retrieval.search(input, [], {
          engine: 'embsearch-core', status: 'not-ready', ...semanticAvailability,
        });
        return semanticSearch({ vector, embeddingModel });
      }
      if (input.embeddingModel !== undefined) throw new Error('embeddingModel requires vector');
      const query = text(input, 'query', true)!;
      if (Buffer.byteLength(query) > 8192) throw new Error('query must be at most 8192 UTF-8 bytes');
      if (mode === 'text' || mode === 'semantic' || mode === 'hybrid') {
        return cachedSearch(async () => {
          const plan = await this.knowledge.vocabulary.plan(query, input.enrich !== false);
          return plannedSearch(this.knowledge, plan, mode, kind, filter, limit + 1, semanticAvailability,
            { rerank: input.rerank as boolean | undefined });
        });
      }
      return cachedSearch(async () => {
        await this.knowledge.refresh();
        const scoped = ['scope', 'pathPrefix', 'repository', 'type', 'extension'].some(key => input[key] !== undefined);
        const results = await this.knowledge.searchIndex.search(query, kind, limit + 1, mode === 'regex', scoped ? filter : undefined);
        return { results, metadata: { engine: 'fast-grep' } };
      });
    }
    if (name === 'aikido_index') {
      const operation = text(input, 'operation', true);
      if (operation !== 'update' && operation !== 'rebuild') throw new Error('Only operation=update or rebuild is available; index sync never mutates the knowledge ROOT');
      const mode = input.mode ?? 'literal';
      if (mode !== 'literal' && mode !== 'semantic' && mode !== 'all') throw new Error('Index mode must be literal, semantic or all');
      const paths = synchronizationPaths(input.paths);
      if (paths && operation !== 'update') throw new Error('paths requires operation=update');
      if (operation === 'rebuild' && mode !== 'semantic') throw new Error('rebuild requires mode=semantic');
      if (input.background !== undefined && typeof input.background !== 'boolean') throw new Error('background must be boolean');
      if (input.background === true) {
        if (mode !== 'semantic' || paths) throw new Error('background requires mode=semantic and a full update or rebuild');
        this.knowledge.semanticIndex.warmup(operation);
        return JSON.stringify(this.knowledge.semanticIndex.status());
      }
      await this.knowledge.refresh(paths);
      await this.knowledge.vocabulary.refresh();
      // K4: the shared code graph follows the index (the next snapshot derives from it). Never fails the update.
      if (operation === 'update') {
        await graphToolsFor(this.knowledge).advance(paths).catch((error: unknown) =>
          console.error(`Code graph update failed: ${error instanceof Error ? error.message : String(error)}`));
      }
      const indexes: Record<string, unknown> = {};
      if (mode !== 'semantic') indexes.literal = await this.knowledge.searchIndex.maintain(operation, paths);
      if (mode !== 'literal') {
        const { results: _results, count: _count, ...result } = await this.knowledge.semanticIndex.run(operation, { syncPaths: paths, refreshed: true });
        indexes.semantic = result;
      }
      return JSON.stringify({ ...(mode === 'all' ? {} : indexes[mode] as object), operation, mode, scope: paths ?? null, indexes });
    }
    if (name === 'aikido_collaboration') {
      const result = await this.collaboration.call(input);
      if (input.operation === 'sync' && Object.hasOwn(result, 'reindexPaths')) {
        // Files are already in (or now published to) the shared ROOT: refresh the external literal index so searches
        // see them. null = same-root, the changed paths are unknown -> full incremental update. Failures never undo a sync.
        const paths = result.reindexPaths as string[] | null;
        if (paths === null || paths.length) {
          try {
            await this.execute('aikido_index', { operation: 'update', mode: 'literal', ...(paths ? { paths } : {}) });
            result.reindexed = true;
          } catch (error) {
            result.reindexed = false;
            result.reindexError = error instanceof Error ? error.message : String(error);
          }
        }
      }
      return JSON.stringify(result);
    }
    if (name === 'aikido_git') {
      if (input.operation === 'infos') {
        return JSON.stringify(compactInfos(await this.infos(), input.detail === true));
      }
      if (input.operation === 'sync') {
        const mode = input.mode ?? 'all';
        if (mode !== 'literal' && mode !== 'semantic' && mode !== 'all') throw new Error('mode must be literal, semantic or all');
        const target = await readRetargetMetadata(this.knowledge.searchIndex.directory);
        if (!target) throw new Error('Retarget an explicit credential-free Git URL before remote sync; project policy URLs are informational only');
        const connectionId = text(input, 'connectionId');
        if (connectionId !== undefined && connectionId !== '' && !/^[A-Za-z0-9_-]{1,128}$/.test(connectionId)) {
          throw new Error('connectionId must be a safe opaque host-managed reference');
        }
        const credentialRequest = { gitUrl: target.gitUrl, branch: target.branch, connectionId };
        let profile = context.gitProfile ?? null;
        if (connectionId === '') profile = null;
        else if (context.resolveGitProfile) {
          try { profile = await context.resolveGitProfile(credentialRequest); }
          catch { throw new Error('Unable to resolve authorized Git read credentials for this request'); }
        } else if (!profile && context.allowLocalGitProfile !== false) {
          profile = await readGitProfileFile(this.knowledge.root);
        }
        const cacheDirectory = this.knowledge.searchIndex.directory;
        const metadataPath = path.join(cacheDirectory, 'project-remote.json');
        const previousSource = await readRemoteSourceMetadata(cacheDirectory);
        const published = await publishRemoteKnowledge(this.knowledge, { ...target, profile });
        try {
          await this.knowledge.refresh();
          const report = JSON.parse(await this.execute('aikido_index', { operation: 'update', mode }));
          const after = await sourceSnapshot(this.knowledge);
          if (!after.corpusFingerprint) throw new Error('Unable to verify the synchronized corpus fingerprint');
          const source = {
            gitUrl: published.gitUrl,
            branch: published.branch,
            commit: published.commit,
            syncedAt: published.syncedAt,
            indexedAt: new Date().toISOString(),
            corpusFingerprint: after.corpusFingerprint,
          };
          await writeRemoteSourceMetadata(cacheDirectory, source);
          await published.finalize();
          return JSON.stringify({
            operation: 'sync',
            remoteSynchronized: true,
            gitUrl: published.gitUrl,
            branch: published.branch,
            commit: published.commit,
            corpusFingerprint: after.corpusFingerprint,
            report,
          });
        } catch (error) {
          try {
            await published.rollback();
            await this.knowledge.refresh();
            if (previousSource) await writeRemoteSourceMetadata(cacheDirectory, previousSource);
            else await rm(metadataPath, { force: true });
            await this.execute('aikido_index', { operation: 'update', mode });
          } catch {
            console.error('Remote sync recovery is incomplete; check the knowledge corpus and indexes before retrying');
            throw new Error('Remote sync failed and recovery is incomplete; shared knowledge must be checked before retrying');
          }
          throw error;
        }
      }
      if (input.operation === 'retarget') {
        const retarget = await saveRetargetMetadata(this.knowledge.searchIndex.directory, {
          gitUrl: input.gitUrl,
          branch: input.branch,
        });
        return JSON.stringify({ operation: 'retarget', retarget, note: 'Metadata only; no Git remote or branch was changed.' });
      }
      throw new Error('Only aikido_git infos, sync and retarget are available; agents perform Git mutations outside MCP');
    }
    if (name === 'aikido_file') {
      if (input.operation === 'ranges') {
        if (['path', 'section', 'full', 'startLine', 'endLine'].some(key => input[key] !== undefined)) throw new Error('operation=ranges takes ranges[], not path/section/full/startLine/endLine');
        return this.retrieval.ranges(input);
      }
      if (['read', 'metadata', 'outline'].includes(String(input.operation))) {
        if (input.ranges !== undefined || input.contextLines !== undefined) throw new Error('ranges and contextLines require operation=ranges');
        return this.retrieval.read(input, text(input, 'path', true)!);
      }
      throw new Error('Only aikido_file ranges, metadata, outline and read are available; MCP never edits project files');
    }
    throw new Error(`Unknown tool: ${name}`);
  }

  private async searchBatch(input: Record<string, unknown>,
    availability?: { error: string; index: unknown }): Promise<string> {
    const { queries, ...options } = input;
    if (!Array.isArray(queries) || queries.length < 1 || queries.length > 20
      || !queries.every((query: unknown) => typeof query === 'string')) {
      throw new Error('queries must contain 1-20 strings');
    }
    if (['query', 'vector', 'embeddingModel'].some(key => input[key] !== undefined)) {
      throw new Error('queries cannot be combined with query, vector or embeddingModel');
    }
    const maxBytes = integer(input, 'maxBytes', 16384, 4096, 262144);
    const compact = input.detail === 'compact' || input.detail === undefined && input.contextLines === undefined;
    const metadata = compact ? { snapshotId: this.responseMetadata.snapshotId } : this.responseMetadata;
    const searches: Record<string, unknown>[] = [];
    const output = (nextQuery: number) => JSON.stringify({ searches, ...metadata,
      ...(nextQuery < queries.length ? { truncated: true, nextQuery } : {}) });
    // Reserve the envelope and continuation, then give every query the same share of the budget (at least the
    // 2048-byte minimum of one search): queries run concurrently, so none can wait for the others' leftovers.
    const available = maxBytes - Buffer.byteLength(output(0)) - 64;
    if (available < 2048) return output(0);
    const share = Math.max(2048, Math.floor(available / queries.length));
    await this.primeQueryVectors(queries as string[], input, availability);
    const results = await mapBounded(queries as string[], searchBatchConcurrency(), async query => {
      try {
        const result = JSON.parse(await this.execute('aikido_search', { ...options, query, maxBytes: share }, {}, availability)) as Record<string, unknown>;
        delete result.snapshotId;
        delete result.version;
        delete result.provenance;
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { error: message.length > 512 ? `${message.slice(0, 512)}...` : message };
      }
    });
    // Results keep the input order; the first one that no longer fits is left for continuation (nextQuery).
    for (let index = 0; index < results.length; index++) {
      searches.push(results[index]!);
      if (Buffer.byteLength(output(index + 1)) > maxBytes) {
        searches.pop();
        if (!index) throw new Error('Search batch exceeded maxBytes; increase the response budget');
        return output(index);
      }
    }
    return output(queries.length);
  }

  /** D: the semantic queries of a batch are embedded in one native request before the searches run. */
  private async primeQueryVectors(queries: string[], input: Record<string, unknown>,
    availability?: { error: string; index: unknown }): Promise<void> {
    if (availability || queries.length < 2 || (input.mode !== 'semantic' && input.mode !== 'hybrid')) return;
    try {
      const plans = await Promise.all(queries.map(query => this.knowledge.vocabulary.plan(query, input.enrich !== false)));
      await primeQueryVectors(this.knowledge, plans);
    } catch { /* each query then embeds its own text */ }
  }

  private async infos() {
    const hasGit = await lstat(path.join(this.knowledge.root, '.git')).then(() => true).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
      throw error;
    });
    const repository = hasGit ? { available: true, ...await this.repository.infos() }
      : { available: false, head: null, branch: null, dirty: null, upstream: null,
      ahead: null, behind: null, statusFingerprint: null, dirtyFiles: [] };
    const basis = await indexInfos(this.knowledge);
    if (repository.available) {
      const current = await this.repository.infos();
      if (current.head !== repository.head || current.branch !== repository.branch
        || current.statusFingerprint !== repository.statusFingerprint) throw new Error('Repository changed while reading infos; retry');
    }
    const projectPolicy = await readProjectPolicy(this.knowledge.root);
    const repositories = await nestedRepositoryStates(this.knowledge.root, declaredRepositories(this.knowledge.config, projectPolicy));
    const retarget = await readRetargetMetadata(this.knowledge.searchIndex.directory);
    const lastSyncedSource = await readRemoteSourceMetadata(this.knowledge.searchIndex.directory);
    const localChanges = repository.available ? null : await remoteSyncChanges(this.knowledge);
    const hasNoLocalChanges = repository.available
      ? repository.dirty === false
      : localChanges?.available === true && localChanges.changes.length === 0;
    const indexedSource = hasNoLocalChanges ? basis.indexedSource : null;
    return { repository, ...(repositories.length ? { repositories } : {}), ...basis,
      indexedSource,
      lastSyncedSource,
      localChanges,
      projectPolicy,
      retarget,
      associatedRepository: indexedSource ?? null,
      recommendation: (repository.ahead ?? 0) > 0 && (repository.behind ?? 0) > 0 ? 'review-divergence'
        : (repository.behind ?? 0) > 0 ? 'fetch-review' : 'index-only',
      policy: projectPolicy ?? { execution: 'external-only', gitPushAllowed: false,
        gitPolicy: 'Agents perform Git mutations outside MCP; Kimono only reads the explicitly retargeted remote and synchronizes knowledge.' } };
  }
}

/** Bound of the file lists returned by `aikido_git infos` without `detail` (KM1, KM2). */
export const INFOS_LIST_LIMIT = 20;

/** Paths named by an aikido_file call; its own validation reports the malformed ones. */
function requestedFiles(input: Record<string, unknown>): string[] {
  const named = Array.isArray(input.ranges) ? input.ranges.map((range: { path?: unknown } | null) => range?.path) : [input.path];
  return named.filter(file => typeof file === 'string');
}

function boundedList<T>(items: T[] | undefined, limit = INFOS_LIST_LIMIT) {
  const list = items ?? [];
  return { items: list.slice(0, limit), total: list.length, truncated: list.length > limit };
}

/**
 * Compact form of `aikido_git infos`: document fingerprints are summarized by `basisFingerprint` and their count,
 * dirty lists are bounded with their total. `detail` returns the full response.
 */
export function compactInfos<T extends Record<string, unknown>>(infos: T, detail = false): T {
  if (detail) return infos;
  const repository = (value: Record<string, unknown> | undefined) => {
    if (!value || !Array.isArray(value.dirtyFiles)) return value;
    const files = boundedList(value.dirtyFiles);
    return { ...value, dirtyFiles: files.items, dirtyFileCount: files.total, ...(files.truncated ? { dirtyFilesTruncated: true } : {}) };
  };
  const indexes = infos.indexes as Record<string, { basis?: Record<string, unknown> | null }> | undefined;
  const compactIndexes = indexes && Object.fromEntries(Object.entries(indexes).map(([engine, entry]) => {
    const basis = entry?.basis;
    if (!basis) return [engine, entry];
    const { documentFingerprints, dirtyPaths, ...rest } = basis as Record<string, unknown> & {
      documentFingerprints?: Record<string, string>; dirtyPaths?: string[] };
    const paths = boundedList(dirtyPaths);
    return [engine, { ...entry, basis: { ...rest,
      ...(documentFingerprints ? { documentCount: Object.keys(documentFingerprints).length } : {}),
      ...(dirtyPaths ? { dirtyPaths: paths.items, dirtyPathCount: paths.total, ...(paths.truncated ? { dirtyPathsTruncated: true } : {}) } : {}) } }];
  }));
  return { ...infos,
    repository: repository(infos.repository as Record<string, unknown> | undefined),
    ...(Array.isArray(infos.repositories) ? { repositories: (infos.repositories as Record<string, unknown>[]).map(repository) } : {}),
    ...(compactIndexes ? { indexes: compactIndexes } : {}),
    detail: false };
}

/** Reranker part of the snapshot search cache key: off, or the model and guards it ran with. */
function rerankKey(option: boolean | undefined): unknown {
  try {
    const settings = rerankSettings(process.env, option);
    return settings.enabled ? [settings.model.id, settings.model.revision, settings.candidates, settings.tokens, settings.budgetMs] : false;
  } catch { return 'invalid'; }
}

const rerankDegraded = (result: SearchResult): boolean => {
  const status = (result.metadata.rerank as RerankOutcome | undefined)?.status;
  return status !== undefined && status !== 'applied' && status !== 'skipped';
};

/** Carries a search result whose reranker was degraded out of the cache, which keeps no failed computation. */
class DegradedSearch extends Error {
  constructor(readonly result: SearchResult) { super('Reranker degraded; result not cached.'); }
}

/** `aikido_models status` without `detail` (KM4): required models only, the full catalogue on option. */
export function compactModels(status: Record<string, unknown>, detail = false): Record<string, unknown> {
  if (detail || !Array.isArray(status.models)) return status;
  const required = new Set(Array.isArray(status.requiredModels) ? status.requiredModels as string[] : []);
  const models = (status.models as { id: string; installed?: unknown }[])
    .filter(model => required.has(model.id)).map(({ id, installed }) => ({ id, installed }));
  // Optional rerankers (D2): what a user needs to decide on a download — licence, model card, size, installed.
  const rerankers = Array.isArray(status.rerankers) ? (status.rerankers as Record<string, unknown>[]).map(model => ({
    id: model.id, policy: model.policy, license: model.license, card: model.card, downloadBytes: model.downloadBytes,
    ...(model.requiresLicenseAcceptance ? { requiresLicenseAcceptance: true } : {}), installed: model.installed })) : undefined;
  return { ...status, models, ...(rerankers ? { rerankers } : {}), catalogueSize: (status.models as unknown[]).length, detail: false };
}

function text(input: Record<string, unknown>, key: string, required = false): string | undefined {
  const value = input[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string') throw new Error(`${key} must be a string`);
  if (required && !value.trim()) throw new Error(`${key} must not be empty`);
  return value;
}

/**
 * K0b: every snapshot-bound response names the snapshotId used. An explicit id is kept as the result gives it; a
 * bound session or an implicit snapshot reports the id that was resolved (the stable session id for a session).
 */
export function withSnapshotId(result: string, used: string, source: 'explicit' | 'session' | 'implicit'): string {
  let value: unknown;
  try { value = JSON.parse(result); }
  catch { return JSON.stringify({ snapshotId: used, content: result }); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return JSON.stringify({ snapshotId: used, result: value });
  const record = value as Record<string, unknown>;
  if (source === 'explicit' && record.snapshotId !== undefined) return result;
  return JSON.stringify({ ...record, snapshotId: used });
}

export function decorateSnapshotResult(result: string, snapshot: KnowledgeSnapshot, compact = false): string {
  let value: unknown;
  try { value = JSON.parse(result); }
  catch { value = { content: result }; }
  const metadata = compact ? { snapshotId: snapshot.snapshotId } : snapshotMetadata(snapshot);
  return JSON.stringify(value && typeof value === 'object' && !Array.isArray(value)
    ? { ...value, ...metadata }
    : { ...metadata, result: value });
}

export function snapshotMetadata(snapshot: KnowledgeSnapshot): Record<string, unknown> {
  return {
    snapshotId: snapshot.snapshotId,
    version: snapshot.version,
    provenance: snapshot.provenance,
  };
}
