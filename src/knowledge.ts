import { isRepositoryRoot, repositoryOf } from './repositories.js';
import type { Dirent } from 'node:fs';
import { lstat, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { createHash } from 'node:crypto';
import ignore, { type Ignore } from 'ignore';
import { FastGrepIndex } from './search.js';
import { SemanticIndex } from './semantic.js';
import { within } from './synchronization.js';
import { ProjectVocabulary } from './query-plan.js';
import { loadCorpusConfig, type CorpusConfig } from './corpus-config.js';
import { documentSignatureValid, extractDocument, isExtractedDocument } from './documents.js';
import { debug, debugEnabled } from './diagnostics.js';
import { AIKIDO_DIR, LEGACY_AIKIDO_DIR, LEGACY_MIGRATION_MESSAGE } from './aikido-dir.js';
import { knowledgeKind, type KnowledgeKind } from './ontology.js';

export type { KnowledgeKind };

export interface FileMetadata {
  contentStatus: 'metadata-only';
  reason: string;
  sizeBytes: number | null;
  modified: string | null;
  extension: string;
}

export interface KnowledgeEntry {
  id: string;
  path: string;
  kind: KnowledgeKind;
  title: string;
  metadata?: FileMetadata;
}

export interface VisibleFile {
  path: string;
  indexed: boolean;
  size: number | null;
}

export interface SearchMatch extends KnowledgeEntry {
  excerpt: string;
  line: number;
}

// Each ignored document is traced once per process to keep long-lived servers quiet.
const reportedSkips = new Set<string>();
const reportedSkipReasons = new Set<string>();

/** Indexed files of one repository, and how they relate to the files Git keeps there. */
export interface RepositoryAccounting {
  path: string; name: string; files: number; bytes: number; metadataOnly: number;
  gitFiles: number | null; indexedGitFiles: number | null;
  outside: Record<string, number>; outsideSamples: Record<string, string[]>; extra: number | null;
}

const ENV_TEMPLATE = /^\.env(?:\.[\w-]+)*\.(?:example|sample|template|dist|defaults)$/i;
const EXCLUDED_DIRECTORIES = new Set(['.git', '.ssh', 'node_modules', 'dist', 'build', 'coverage', '.venv', '__pycache__', '.next', '.nuxt', '.cache', '.nyc_output', 'temp', 'credentials', 'secrets']);
const RAG_EXCLUDED_DIRECTORIES = new Set(['target', 'vendor', '.gradle', '.terraform', '.idea', '.tox', '.mypy_cache', '.pytest_cache', '.turbo',
  // Generated or cached output of other ecosystems (.NET IDE state/NuGet cache/test results, Swift, Dart, Python, Haskell, Zig, JS frameworks).
  '.vs', '.nuget', 'TestResults', 'Pods', 'DerivedData', '.dart_tool', '.ruff_cache', '.eggs', '__pypackages__', '.stack-work',
  '.zig-cache', 'zig-cache', '_build', '.angular', '.svelte-kit', '.parcel-cache', '.pnpm-store']);
// `bin`/`obj` are build output next to a .NET project file but ordinary source folders elsewhere.
const DOTNET_PROJECT = /\.(?:cs|fs|vb)proj$/i;
const DOTNET_OUTPUT_DIRECTORIES = new Set(['bin', 'obj']);
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class AikidoKnowledgeBase {
  readonly root: string;
  readonly searchIndex: FastGrepIndex;
  readonly semanticIndex: SemanticIndex;
  readonly vocabulary: ProjectVocabulary;
  private initialized = false;
  private memoryRoot = false;
  private entries: KnowledgeEntry[] = [];
  private byId = new Map<string, KnowledgeEntry>();
  private sizes = new Map<string, number>();
  private skipped = new Map<string, string>();
  private scanStats = { files: 0, bytes: 0, oversized: 0, binary: 0, metadataOnly: 0 };
  private repositoryAccounting: RepositoryAccounting[] = [];
  private gitViews = new Map<string, { files: string[]; trackedIgnored: Set<string> } | null>();
  private collaborativeHashes = new Map<string, { key: string; hash: string | null }>();

  constructor(root: string, readonly immutable = false, readonly config: Readonly<CorpusConfig> = loadCorpusConfig(),
    private readonly snapshotMemoryRoot?: boolean, readonly materializedText = false,
    readonly snapshotMetadata: ReadonlyMap<string, FileMetadata> = new Map()) {
    this.root = path.resolve(root);
    this.searchIndex = new FastGrepIndex(this);
    this.semanticIndex = new SemanticIndex(this);
    this.vocabulary = new ProjectVocabulary(this);
  }

  get isInitialized(): boolean { return this.initialized; }
  get isMemoryRoot(): boolean { return this.memoryRoot; }
  /** Indexed files per declared repository ('' = ROOT outside nested repositories), declaration order. */
  get repositoryCounts(): Array<{ path: string; name: string; files: number; bytes: number } & Partial<RepositoryAccounting>> {
    // Git-based accounting (indexed + outside = Git files) once computed; plain counts before.
    if (this.repositoryAccounting.length) return this.repositoryAccounting;
    const declared = this.config.repositories ?? [];
    const counts = new Map<string, { files: number; bytes: number }>([['', { files: 0, bytes: 0 }],
      ...declared.filter(item => item.path).map(item => [item.path, { files: 0, bytes: 0 }] as const)]);
    for (const entry of this.entries) {
      const count = counts.get(repositoryOf(entry.path, declared))!;
      count.files++;
      count.bytes += this.sizes.get(entry.path) ?? 0;
    }
    return [...counts].map(([path, count]) => ({ path,
      name: declared.find(item => item.path === path)?.name ?? (path || 'root'), ...count }));
  }
  get accounting(): RepositoryAccounting[] { return this.repositoryAccounting; }
  get corpusStatus() {
    return {
      mode: this.config.mode, ...this.scanStats, repositories: this.repositoryCounts,
      skipped: this.skipped.size,
      skippedFiles: [...this.skipped].slice(0, 50).map(([file, reason]) => ({ file, reason })),
      config: this.config,
    };
  }

  /** Records unavailable content while keeping its filesystem metadata searchable. */
  private skip(file: string, reason: string): void {
    this.skipped.set(file, reason);
    if (!reportedSkipReasons.has(reason) && reportedSkipReasons.size < 32) {
      reportedSkipReasons.add(reason);
      console.error(`Kimono: content unavailable (${reason.slice(0, 1024)}); affected files remain searchable through metadata; see corpus status for paths`);
    }
    if (!debugEnabled()) return;
    const key = `${this.root}\0${file}\0${reason}`;
    if (reportedSkips.has(key)) return;
    if (reportedSkips.size > 10_000) reportedSkips.clear();
    reportedSkips.add(key);
    debug(`Kimono: content unavailable; file metadata retained (${reason}): ${file}`);
  }

  /**
   * Non-blocking read for indexing loops: an unreadable or unsupported document
   * is traced and represented by explicit metadata instead of aborting indexing.
   */
  async tryRead(idOrPath: string): Promise<{ entry: KnowledgeEntry; content: string; modified: string } | undefined> {
    try { return await this.read(idOrPath); }
    catch (error) {
      this.skip(idOrPath, skipReason(error, idOrPath));
      const entry = this.byId.get(idOrPath.replaceAll('\\', '/').replace(/^\/+/, ''));
      if (!entry) return undefined;
      const info = await lstat(path.join(this.root, entry.path)).catch(error => {
        this.skip(entry.path, skipReason(error, entry.path));
        return undefined;
      });
      if (!entry.metadata) this.scanStats.metadataOnly++;
      entry.metadata = {
        contentStatus: 'metadata-only', reason: skipReason(error, idOrPath),
        sizeBytes: info?.size ?? null, modified: info?.mtime.toISOString() ?? null,
        extension: path.posix.extname(entry.path).toLowerCase(),
      };
      const size = Buffer.byteLength(fileMetadataText(entry.path, entry.metadata));
      this.scanStats.bytes += size - (this.sizes.get(entry.path) ?? 0);
      this.sizes.set(entry.path, size);
      return this.metadataDocument(entry);
    }
  }

  acceptsFile(file: string): boolean {
    return acceptsCorpusFile(file, this.config);
  }

  /** Whether collaboration, overlays and remote sync may carry this path: see {@link isCollaborativeFile}. */
  collaborates(file: string): boolean {
    return isCollaborativeFile(file, this.config);
  }

  /** Indexed text entries collaboration may carry (metadata-only entries, documents and secrets excluded). */
  collaborativeEntries(): KnowledgeEntry[] {
    return this.list().filter(entry => !entry.metadata && this.collaborates(entry.path));
  }

  /**
   * Raw content of a collaborative file, or undefined when it is not UTF-8 text the collaboration can carry
   * (binary, other charsets, larger than maxFileBytes, missing, outside ROOT). Such files travel by another channel.
   */
  async readCollaborative(file: string): Promise<{ bytes: Buffer; content: string } | undefined> {
    if (!this.collaborates(file)) return undefined;
    try {
      const rootReal = await realpath(this.root);
      const fileReal = await realpath(path.resolve(this.root, file));
      if (!fileReal.startsWith(`${rootReal}${path.sep}`)) return undefined;
      const info = await stat(fileReal);
      if (!info.isFile() || info.size > this.config.maxFileBytes) return undefined;
      const bytes = await readFile(fileReal);
      if (bytes.length > this.config.maxFileBytes || bytes.includes(0)) return undefined;
      return { bytes, content: UTF8.decode(bytes) };
    } catch { return undefined; }
  }

  /**
   * SHA-256 of every collaborative file of ROOT, read one file at a time. A file whose size, mtime, ctime and inode
   * did not change since the previous call keeps its cached hash, so unchanged projects are not read again.
   */
  async collaborativeManifest(): Promise<Record<string, string>> {
    const manifest: Record<string, string> = {};
    const seen = new Set<string>();
    for (const entry of this.collaborativeEntries()) {
      seen.add(entry.path);
      const info = await stat(path.join(this.root, entry.path)).catch(() => undefined);
      if (!info?.isFile()) { this.collaborativeHashes.delete(entry.path); continue; }
      const key = `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`;
      const cached = this.collaborativeHashes.get(entry.path);
      let hash = cached?.key === key ? cached.hash : undefined;
      if (hash === undefined) {
        const text = await this.readCollaborative(entry.path);
        hash = text ? createHash('sha256').update(text.bytes).digest('hex') : null;
        this.collaborativeHashes.set(entry.path, { key, hash });
      }
      if (hash) manifest[entry.path] = hash;
    }
    for (const file of this.collaborativeHashes.keys()) if (!seen.has(file)) this.collaborativeHashes.delete(file);
    return manifest;
  }

  async initialize(): Promise<void> {
    const rootInfo = await stat(this.root).catch((error: unknown) => {
      throw new Error(`AIKIDO_ROOT is unavailable: ${this.root}`, { cause: error });
    });
    if (!rootInfo.isDirectory()) throw new Error(`AIKIDO_ROOT is not a directory: ${this.root}`);

    const realRoot = await realpath(this.root);
    const indexCandidates = [`${AIKIDO_DIR}/index.md`, 'index.md', `${LEGACY_AIKIDO_DIR}/index.md`];
    const indexes = await Promise.all(indexCandidates.map(async (candidate) => {
      try {
        const info = await stat(path.join(realRoot, candidate));
        return info.isFile();
      } catch {
        return false;
      }
    }));
    if (this.config.mode === 'aikido' && !indexes[0] && indexes[2]) throw new Error(LEGACY_MIGRATION_MESSAGE);
    if (!indexes.slice(0, 2).some(Boolean) && this.config.mode === 'aikido' && !this.immutable) {
      throw new Error(`No AI-KIDO entry point found in ${this.root} (expected .aikido/index.md or index.md)`);
    }

    this.memoryRoot = this.snapshotMemoryRoot ?? (this.config.mode === 'aikido' && !indexes[0]);
    this.scanStats = { files: 0, bytes: 0, oversized: 0, binary: 0, metadataOnly: 0 };
    this.sizes.clear();
    this.skipped.clear();
    this.gitViews.clear();
    this.entries = await this.scanDirectory(realRoot, '');
    this.entries = [...this.entries, ...await this.gitKeptEntries(realRoot, this.entries)].sort((a, b) => a.path.localeCompare(b.path));
    this.byId = new Map();
    for (const entry of this.entries) {
      const hash = fileId(entry.path);
      if (this.byId.has(hash)) throw new Error(`AI-KIDO file ID collision: ${entry.path}`);
      this.byId.set(hash, entry);
      this.byId.set(entry.path, entry);
    }
    this.initialized = true;
    this.repositoryAccounting = await this.computeAccounting();
  }

  async refresh(paths?: string[]): Promise<number> {
    if (this.immutable && this.initialized) return this.entries.length;
    if (!paths) await this.initialize();
    else {
      this.requireInitialized();
      this.scanStats = { files: 0, bytes: 0, oversized: 0, binary: 0, metadataOnly: 0 };
      for (const file of this.sizes.keys()) if (within(file, paths)) this.sizes.delete(file);
      for (const file of this.skipped.keys()) if (within(file, paths)) this.skipped.delete(file);
      this.gitViews.clear();
      const scannedRoot = await realpath(this.root);
      const scanned = await this.scanDirectory(scannedRoot, '', [], paths);
      const kept = this.entries.filter(entry => !within(entry.path, paths));
      const selected = [...scanned, ...await this.gitKeptEntries(scannedRoot, [...kept, ...scanned], paths)];
      this.entries = [...this.entries.filter(entry => !within(entry.path, paths)), ...selected]
        .sort((a, b) => a.path.localeCompare(b.path));
      this.byId = new Map(this.entries.flatMap(entry => [[entry.path, entry], [fileId(entry.path), entry]]));
      const bytes = [...this.sizes.values()].reduce((total, size) => total + size, 0);
      this.enforceLimits(this.entries.length, bytes);
      this.scanStats.files = this.entries.length;
      this.scanStats.bytes = bytes;
      this.repositoryAccounting = await this.computeAccounting();
      this.scanStats.metadataOnly = this.entries.filter(entry => entry.metadata).length;
    }
    return this.entries.length;
  }

  list(kind?: KnowledgeKind, query?: string): KnowledgeEntry[] {
    this.requireInitialized();
    const needle = query?.trim().toLocaleLowerCase();
    return this.entries.filter((entry) => {
      if (kind && entry.kind !== kind) return false;
      return !needle || `${entry.path} ${entry.title}`.toLocaleLowerCase().includes(needle);
    });
  }

  async read(idOrPath: string): Promise<{ entry: KnowledgeEntry; content: string; modified: string }> {
    this.requireInitialized();
    const normalized = idOrPath.replaceAll('\\', '/').replace(/^\/+/, '');
    const entry = this.byId.get(normalized);
    if (!entry) throw new Error(`AI-KIDO document not found: ${idOrPath}`);
    if (entry.metadata) return this.metadataDocument(entry);

    const filePath = path.resolve(this.root, entry.path);
    const rootReal = await realpath(this.root);
    const fileReal = await realpath(filePath);
    if (!fileReal.startsWith(`${rootReal}${path.sep}`)) {
      throw new Error(`Refusing to read a path outside AIKIDO_ROOT: ${idOrPath}`);
    }
    const info = await stat(fileReal);
    if (!info.isFile() || info.size > this.config.maxFileBytes) {
      throw new Error(`Document is not a readable text file (maximum ${this.config.maxFileBytes} bytes): ${idOrPath}`);
    }
    const bytes = await readFile(fileReal);
    if (bytes.length > this.config.maxFileBytes) throw new Error(`Document exceeds maxFileBytes: ${idOrPath}`);
    if (!this.materializedText && isExtractedDocument(entry.path)) {
      return { entry, content: await extractDocument(entry.path, bytes, this.config.maxFileBytes, this.searchIndex.directory),
        modified: info.mtime.toISOString() };
    }
    if (hasBinaryNul(bytes)) throw new Error(`Binary content is not supported: ${idOrPath}`);
    const content = decodeText(bytes);
    if (Buffer.byteLength(content) > this.config.maxFileBytes) throw new Error(`Decoded document exceeds maxFileBytes: ${idOrPath}`);
    return { entry, content, modified: info.mtime.toISOString() };
  }

  private metadataDocument(entry: KnowledgeEntry) {
    if (!entry.metadata) throw new Error(`Missing fallback metadata for ${entry.path}`);
    return { entry, content: fileMetadataText(entry.path, entry.metadata),
      modified: entry.metadata.modified ?? 'unavailable' };
  }

  async search(query: string, kind?: KnowledgeKind, limit = 25): Promise<SearchMatch[]> {
    this.requireInitialized();
    if (!query.trim()) throw new Error('Search query must not be empty');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Search limit must be between 1 and 100');
    await this.refresh();
    return this.searchIndex.search(query, kind, limit);
  }

  private async scanDirectory(realRoot: string, relativeDirectory: string, inherited: Array<{ base: string; rules: Ignore }> = [], scopes?: string[]): Promise<KnowledgeEntry[]> {
    const directoryPath = path.join(realRoot, relativeDirectory);
    let children: Dirent[];
    try { children = await readdir(directoryPath, { withFileTypes: true }); }
    catch (error) {
      if (!relativeDirectory) throw error;
      this.skip(`${relativeDirectory}/`, skipReason(error, relativeDirectory));
      return [];
    }
    const rules = [...inherited];
    if (!this.materializedText && children.some(child => child.name === '.gitignore' && child.isFile())) {
      try {
        rules.push({ base: relativeDirectory, rules: ignore().add(decodeText(await readFile(path.join(directoryPath, '.gitignore')))) });
      } catch (error) {
        this.skip(path.posix.join(relativeDirectory.split(path.sep).join('/'), '.gitignore'), skipReason(error, '.gitignore'));
        if (!relativeDirectory) throw error;
        return [];
      }
    }
    if (!this.materializedText) {
      const exclude = await this.repositoryExclude(directoryPath, relativeDirectory, children);
      if (exclude) rules.push(exclude);
    }
    const result: KnowledgeEntry[] = [];
    const dotnetProject = this.config.mode === 'rag' && children.some(child => child.isFile() && DOTNET_PROJECT.test(child.name));
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      const relativePath = path.posix.join(relativeDirectory.split(path.sep).join('/'), child.name);
      // Visit only selected subtrees and their ancestors (for inherited ignore rules).
      if (scopes && !within(relativePath, scopes)
        && !scopes.some(scope => scope.startsWith(`${relativePath}/`))) continue;
      if (this.hidden(child, relativePath, rules)) continue;
      if (child.isDirectory()) {
        if (this.skippedDirectory(child, relativePath, dotnetProject)) continue;
        const childRules = isRepositoryRoot(relativePath, this.config.repositories) ? [] : rules;
        for (const entry of await this.scanDirectory(realRoot, relativePath, childRules, scopes)) result.push(entry);
      } else if (child.isFile() && (this.acceptsFile(relativePath) || this.config.mode === 'rag')) {
        if (!within(relativePath, scopes)) continue;
        if (this.config.include.length && !this.config.include.some(pattern => path.posix.matchesGlob(relativePath, pattern))) continue;
        const probed = await this.probe(path.join(realRoot, relativePath), relativePath);
        if (!probed) continue;
        this.scanStats.files++;
        this.scanStats.bytes += probed.size;
        this.enforceLimits(this.scanStats.files, this.scanStats.bytes);
        this.sizes.set(relativePath, probed.size);
        if (probed.metadata) this.scanStats.metadataOnly++;
        result.push({
          id: relativePath,
          path: relativePath,
          kind: this.config.mode === 'rag' ? 'knowledge' : classify(relativePath),
          title: titleFromPath(relativePath),
          ...(probed.metadata ? { metadata: probed.metadata } : {}),
        });
      }

    }
    return result;
  }

  /**
   * `.git/info/exclude` of the ROOT or of a declared nested repository: local ignore rules Git applies
   * like a .gitignore at the repository root (drafts such as `.local-plans/` or `.plan/`).
   */
  private async repositoryExclude(directoryPath: string, relativeDirectory: string, children: Dirent[]) {
    if (relativeDirectory && !isRepositoryRoot(relativeDirectory.split(path.sep).join('/'), this.config.repositories)) return undefined;
    if (!children.some(child => child.name === '.git' && child.isDirectory())) return undefined;
    try {
      return { base: relativeDirectory, rules: ignore().add(decodeText(await readFile(path.join(directoryPath, '.git', 'info', 'exclude')))) };
    } catch { return undefined; }
  }

  /** Files Git keeps in one repository (tracked + untracked not ignored) and those tracked despite a .gitignore rule. */
  private async gitView(repositoryPath: string): Promise<{ files: string[]; trackedIgnored: Set<string> } | null> {
    // One Git listing per repository and scan, shared by indexing and accounting; none outside a Git repository.
    const cached = this.gitViews.get(repositoryPath);
    if (cached !== undefined) return cached;
    const view = await this.listGit(repositoryPath);
    this.gitViews.set(repositoryPath, view);
    return view;
  }
  private async listGit(repositoryPath: string): Promise<{ files: string[]; trackedIgnored: Set<string> } | null> {
    if (!await lstat(path.join(this.root, repositoryPath, '.git')).then(() => true, () => false)) return null;
    const declared = this.config.repositories ?? [];
    const list = async (...flags: string[]) => (await promisify(execFile)('git', ['-C', path.join(this.root, repositoryPath),
      'ls-files', '-z', ...flags, '--exclude-standard'], { maxBuffer: 64 * 1024 * 1024, timeout: 15_000 })).stdout
      .split('\0').filter(Boolean).map(file => repositoryPath ? `${repositoryPath}/${file}` : file)
      .filter(file => repositoryOf(file, declared) === repositoryPath);
    try { return { files: await list('--cached', '--others'), trackedIgnored: new Set(await list('--cached', '--ignored')) }; }
    catch { return null; }
  }

  /**
   * Every file Git keeps belongs to the index: files tracked despite a .gitignore rule are indexed normally,
   * files inside excluded directories (vendor/, node_modules/…) as metadata only. Sensitive files never are.
   */
  private async gitKeptEntries(realRoot: string, scanned: KnowledgeEntry[], scopes?: string[]): Promise<KnowledgeEntry[]> {
    if (this.materializedText || this.immutable) return [];
    const known = new Set(scanned.map(entry => entry.path));
    const added: KnowledgeEntry[] = [];
    for (const repository of ['', ...(this.config.repositories ?? []).filter(item => item.path).map(item => item.path)]) {
      const view = await this.gitView(repository);
      for (const file of view?.files ?? []) {
        if (known.has(file) || !within(file, scopes) || this.sensitive(file)) continue;
        if (this.config.exclude.some(pattern => path.posix.matchesGlob(file, pattern))) continue;
        const excluded = this.excludedDirectory(file);
        const temporary = /(?:\.log|\.tmp|\.sw[po]|~)$/.test(file);
        const template = ENV_TEMPLATE.test(file.slice(file.lastIndexOf('/') + 1));
        // Metadata only for excluded directories and temporary files; full content for tracked-but-ignored files.
        const directory = excluded ? `${excluded}/` : temporary ? 'temporary file'
          : template ? 'environment template (content not indexed)' : undefined;
        if (!directory && !view!.trackedIgnored.has(file)) continue;
        const full = path.join(realRoot, file);
        const info = await lstat(full).catch(() => undefined);
        if (!info?.isFile()) continue;
        const probed = directory
          ? { size: 0, metadata: { contentStatus: 'metadata-only' as const, reason: excluded ? `excluded directory ${directory}` : directory, sizeBytes: info.size,
            modified: info.mtime.toISOString(), extension: path.posix.extname(file).toLowerCase() } }
          : await this.probe(full, file);
        const size = directory ? Buffer.byteLength(fileMetadataText(file, probed.metadata!)) : probed.size;
        this.scanStats.files++;
        this.scanStats.bytes += size;
        this.sizes.set(file, size);
        if (probed.metadata) this.scanStats.metadataOnly++;
        added.push({ id: file, path: file, kind: this.config.mode === 'rag' ? 'knowledge' : classify(file), title: titleFromPath(file),
          ...(probed.metadata ? { metadata: probed.metadata } : {}) });
      }
    }
    this.enforceLimits(this.scanStats.files, this.scanStats.bytes);
    return added;
  }

  /** Real secrets files. Committed templates (.env.example, .env.sample…) are not: they get metadata only. */
  private sensitive(file: string): boolean {
    const name = file.slice(file.lastIndexOf('/') + 1);
    // A template is listed (metadata only, reads stay blocked) unless its folder itself is sensitive.
    if (ENV_TEMPLATE.test(name)) return isSensitiveKnowledgePath(`${file.slice(0, file.lastIndexOf('/') + 1)}template`);
    return isSensitiveKnowledgePath(file);
  }

  private excludedDirectory(file: string): string | undefined {
    return file.split('/').slice(0, -1).find(part => EXCLUDED_DIRECTORIES.has(part)
      || this.config.mode === 'rag' && RAG_EXCLUDED_DIRECTORIES.has(part));
  }

  /**
   * Git view of each repository (ROOT and declared nested ones): every file Git does not ignore is either
   * indexed or outside the index with a reason, so that indexed + outside = Git files. Files indexed although
   * Git ignores them are reported as extra. `gitFiles` is null when the folder is not a Git repository.
   */
  private async computeAccounting(): Promise<RepositoryAccounting[]> {
    const declared = this.config.repositories ?? [];
    const nested = declared.filter(item => item.path);
    const indexed = new Map(this.entries.map(entry => [entry.path, entry]));
    const result: RepositoryAccounting[] = [];
    for (const repository of [{ path: '', name: 'root' }, ...nested]) {
      const view = await this.gitView(repository.path);
      const files = view?.files ?? null;
      const trackedIgnored = view?.trackedIgnored ?? new Set<string>();
      const own = this.entries.filter(entry => repositoryOf(entry.path, declared) === repository.path);
      const outside: Record<string, number> = {};
      const samples: Record<string, string[]> = {};
      let inside = 0;
      for (const file of files ?? []) {
        if (indexed.has(file)) { inside++; continue; }
        const reason = trackedIgnored.has(file) ? 'tracked-but-gitignored' : this.outsideReason(file);
        outside[reason] = (outside[reason] ?? 0) + 1;
        (samples[reason] ??= []).length < 5 && samples[reason].push(file);
      }
      const gitSet = files ? new Set(files) : undefined;
      result.push({ path: repository.path, name: repository.name ?? (repository.path || 'root'),
        files: own.length, bytes: own.reduce((sum, entry) => sum + (this.sizes.get(entry.path) ?? 0), 0),
        metadataOnly: own.filter(entry => entry.metadata).length,
        gitFiles: files ? files.length : null, indexedGitFiles: files ? inside : null, outside, outsideSamples: samples,
        extra: gitSet ? own.filter(entry => !gitSet.has(entry.path)).length : null });
    }
    return result;
  }

  /** Why a file Git keeps is not in the index (same predicates as the scan, applied to the path). */
  private outsideReason(file: string): string {
    const parts = file.split('/');
    const directory = parts.slice(0, -1).find(part => EXCLUDED_DIRECTORIES.has(part)
      || this.config.mode === 'rag' && RAG_EXCLUDED_DIRECTORIES.has(part));
    if (directory) return `excluded-directory:${directory}`;
    const name = parts[parts.length - 1];
    if (this.sensitive(file)) return 'sensitive';
    if (/(?:\.log|\.tmp|\.sw[po]|~)$/.test(name)) return 'temporary';
    if (this.config.exclude.some(pattern => path.posix.matchesGlob(file, pattern))) return 'config-exclude';
    if (this.config.include.length && !this.config.include.some(pattern => path.posix.matchesGlob(file, pattern))) return 'config-include';
    const skipped = this.skipped.get(file);
    if (skipped) return skipped.includes('unsupported') ? 'unsupported-format' : skipped.includes('large') ? 'too-large' : 'unreadable';
    return this.acceptsFile(file) ? 'other' : 'unsupported-format';
  }

  /** Name, sensitivity, nested .gitignore and config.exclude rules shared by indexing and the structure view. */
  private hidden(child: Pick<Dirent, 'name' | 'isDirectory'>, relativePath: string, rules: Array<{ base: string; rules: Ignore }>): boolean {
    return this.hiddenReason(child, relativePath, rules) !== undefined;
  }

  /** Why `hidden` hides a path: `ignored` (.gitignore, .git/info/exclude) or `policy` (secrets, temporary files, config `exclude`). */
  private hiddenReason(child: Pick<Dirent, 'name' | 'isDirectory'>, relativePath: string,
    rules: Array<{ base: string; rules: Ignore }>): 'ignored' | 'policy' | undefined {
    if (child.name.startsWith('.env') || /(?:\.log|\.tmp|\.sw[po]|~)$/.test(child.name)) return 'policy';
    if (isSensitiveKnowledgePath(relativePath)) return 'policy';
    // A declared nested Git repository is independent: the parent's ignore rules never hide it.
    const declaredRepository = child.isDirectory() && isRepositoryRoot(relativePath, this.config.repositories);
    let ignored = false;
    for (const layer of declaredRepository ? [] : rules) {
      const local = relativePath.slice(layer.base ? layer.base.length + 1 : 0) + (child.isDirectory() ? '/' : '');
      const decision = layer.rules.test(local);
      if (decision.ignored) ignored = true;
      else if (decision.unignored) ignored = false;
    }
    if (ignored) return 'ignored';
    return this.config.exclude.some(pattern => path.posix.matchesGlob(relativePath, pattern) ||
      child.isDirectory() && path.posix.matchesGlob(`${relativePath}/`, pattern)) ? 'policy' : undefined;
  }

  /**
   * Probe telling whether a ROOT-relative path exists on disk and, if so, why the corpus leaves it out: `ignored`
   * (.gitignore, .git/info/exclude), `policy` (secrets, temporary files, config `exclude`/`include`, excluded
   * directories) or undefined (visible under the Kimono rules). Used by the code graph so that a link to an existing
   * but excluded target is not reported broken. Safe: a path with `..`, an absolute path, or one whose real path
   * (symlinks resolved) leaves `root` is reported absent; nothing outside `root` is ever stated. Each answer and each
   * directory's ignore rules are cached in the probe, so its cost is bounded by the distinct targets asked.
   */
  exclusionProbe(root: string = this.root): (file: string) => Promise<{ exists: boolean; reason?: 'ignored' | 'policy' }> {
    const answers = new Map<string, Promise<{ exists: boolean; reason?: 'ignored' | 'policy' }>>();
    const layers = new Map<string, Promise<Array<{ base: string; rules: Ignore }>>>();
    const realRoot = realpath(root).catch(() => undefined);
    const ownLayers = (base: string, directory: string): Promise<Array<{ base: string; rules: Ignore }>> => {
      let pending = layers.get(directory);
      if (!pending) {
        pending = (async () => {
          const own: Array<{ base: string; rules: Ignore }> = [];
          const directoryPath = path.join(base, directory);
          const isRepository = (!directory || isRepositoryRoot(directory, this.config.repositories))
            && await lstat(path.join(directoryPath, '.git')).then(info => info.isDirectory(), () => false);
          if (isRepository) {
            const text = await readFile(path.join(directoryPath, '.git', 'info', 'exclude')).catch(() => undefined);
            if (text) own.push({ base: directory, rules: ignore().add(decodeText(text)) });
          }
          const gitignore = await readFile(path.join(directoryPath, '.gitignore')).catch(() => undefined);
          if (gitignore) own.push({ base: directory, rules: ignore().add(decodeText(gitignore)) });
          return own;
        })();
        layers.set(directory, pending);
      }
      return pending;
    };
    const probe = async (file: string): Promise<{ exists: boolean; reason?: 'ignored' | 'policy' }> => {
      const parts = file.split('/');
      if (!file || file.includes('\\') || file.includes('\0') || parts.some(part => !part || part === '.' || part === '..')) return { exists: false };
      const base = await realRoot;
      if (!base) return { exists: false };
      const real = await realpath(path.join(base, ...parts)).catch(() => undefined);
      if (!real || !real.startsWith(`${base}${path.sep}`)) return { exists: false };
      const info = await stat(real).catch(() => undefined);
      if (!info) return { exists: false };
      let rules: Array<{ base: string; rules: Ignore }> = [];
      for (let index = 0; index < parts.length; index++) {
        const directory = parts.slice(0, index).join('/');
        rules = [...rules, ...await ownLayers(base, directory)];
        const relativePath = parts.slice(0, index + 1).join('/');
        const isDirectory = index < parts.length - 1 || info.isDirectory();
        const child = { name: parts[index]!, isDirectory: () => isDirectory };
        const reason = this.hiddenReason(child, relativePath, rules);
        if (reason) return { exists: true, reason };
        if (isDirectory) {
          if (this.skippedDirectory(child as Dirent, relativePath, false)) return { exists: true, reason: 'policy' };
          if (isRepositoryRoot(relativePath, this.config.repositories)) rules = [];
        }
      }
      if (!info.isDirectory() && this.config.include.length
        && !this.config.include.some(pattern => path.posix.matchesGlob(file, pattern))) return { exists: true, reason: 'policy' };
      return { exists: true };
    };
    return file => {
      let answer = answers.get(file);
      if (!answer) { answer = probe(file); answers.set(file, answer); }
      return answer;
    };
  }

  /** Directories never traversed (build output, caches, spec in aikido mode). */
  private skippedDirectory(child: Dirent, relativePath: string, dotnetProject: boolean): boolean {
    if (EXCLUDED_DIRECTORIES.has(child.name)) return true;
    if (this.config.mode === 'rag' && RAG_EXCLUDED_DIRECTORIES.has(child.name)) return true;
    if (dotnetProject && DOTNET_OUTPUT_DIRECTORIES.has(child.name.toLowerCase())) return true;
    return this.config.mode === 'aikido' && process.env.AIKIDO_INCLUDE_SPEC !== 'true' && (relativePath === '.aikido/spec' || relativePath === 'spec');
  }

  /**
   * Every file visible under the Kimono ignore rules, indexed or not, with
   * `indexed=false` for metadata-only or unsupported files. Used by the
   * structure view; the walk never reads file contents.
   */
  async visibleFiles(scopes?: string[]): Promise<VisibleFile[]> {
    this.requireInitialized();
    const entries = new Map(this.entries.map(entry => [entry.path, entry]));
    const result: VisibleFile[] = [];
    await this.walkVisible(await realpath(this.root), '', [], scopes, entries, result);
    return result;
  }

  private async walkVisible(realRoot: string, relativeDirectory: string, inherited: Array<{ base: string; rules: Ignore }>,
    scopes: string[] | undefined, entries: Map<string, KnowledgeEntry>, result: VisibleFile[]): Promise<void> {
    const directoryPath = path.join(realRoot, relativeDirectory);
    let children: Dirent[];
    try { children = await readdir(directoryPath, { withFileTypes: true }); }
    catch { return; }
    const rules = [...inherited];
    const exclude = await this.repositoryExclude(directoryPath, relativeDirectory, children);
    if (exclude) rules.push(exclude);
    if (children.some(child => child.name === '.gitignore' && child.isFile())) {
      try { rules.push({ base: relativeDirectory, rules: ignore().add(decodeText(await readFile(path.join(directoryPath, '.gitignore')))) }); }
      catch { return; }
    }
    const dotnetProject = this.config.mode === 'rag' && children.some(child => child.isFile() && DOTNET_PROJECT.test(child.name));
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      const relativePath = path.posix.join(relativeDirectory.split(path.sep).join('/'), child.name);
      if (scopes && !within(relativePath, scopes)
        && !scopes.some(scope => scope.startsWith(`${relativePath}/`))) continue;
      if (this.hidden(child, relativePath, rules)) continue;
      if (child.isDirectory()) {
        if (this.skippedDirectory(child, relativePath, dotnetProject)) continue;
        await this.walkVisible(realRoot, relativePath,
          isRepositoryRoot(relativePath, this.config.repositories) ? [] : rules, scopes, entries, result);
      } else if (child.isFile()) {
        if (!within(relativePath, scopes)) continue;
        if (this.config.include.length && !this.config.include.some(pattern => path.posix.matchesGlob(relativePath, pattern))) continue;
        const entry = entries.get(relativePath);
        if (entry) {
          result.push({ path: relativePath, indexed: !entry.metadata,
            size: entry.metadata?.sizeBytes ?? this.sizes.get(relativePath) ?? null });
        } else {
          const info = await stat(path.join(realRoot, relativePath)).catch(() => undefined);
          result.push({ path: relativePath, indexed: false, size: info?.size ?? null });
        }
      }
    }
  }

  /** Accounts for readable content or its explicit metadata-only replacement. */
  private async probe(fullPath: string, relativePath: string): Promise<{ size: number; metadata?: FileMetadata }> {
    let sizeBytes: number | null = null;
    let modified: string | null = null;
    const metadataOnly = (reason: string) => {
      this.skip(relativePath, reason);
      const metadata: FileMetadata = { contentStatus: 'metadata-only', reason, sizeBytes, modified,
        extension: path.posix.extname(relativePath).toLowerCase() };
      return { size: Buffer.byteLength(fileMetadataText(relativePath, metadata)), metadata };
    };
    try {
      const info = await stat(fullPath);
      sizeBytes = info.size;
      modified = info.mtime.toISOString();
      const capturedMetadata = this.snapshotMetadata.get(relativePath);
      if (capturedMetadata) return { size: info.size, metadata: capturedMetadata };
      if (!this.acceptsFile(relativePath)) return metadataOnly('unsupported content format');
      if (info.size > this.config.maxFileBytes) {
        this.scanStats.oversized++;
        return metadataOnly(`larger than maxFileBytes ${this.config.maxFileBytes}`);
      }
      const handle = await open(fullPath, 'r');
      try {
        const sample = Buffer.alloc(Math.min(info.size, 8192));
        const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
        if (!this.materializedText && isExtractedDocument(relativePath)) {
          if (!documentSignatureValid(relativePath, sample.subarray(0, bytesRead))) {
            throw new Error('Document signature does not match its extension');
          }
          const bytes = await handle.readFile();
          if (bytes.length > this.config.maxFileBytes) throw new Error(`Document exceeds maxFileBytes ${this.config.maxFileBytes}`);
          const content = await extractDocument(relativePath, bytes, this.config.maxFileBytes, this.searchIndex.directory);
          return { size: Math.max(info.size, Buffer.byteLength(content)) };
        }
        if (hasBinaryNul(sample.subarray(0, bytesRead))) {
          this.scanStats.binary++;
          return metadataOnly('binary content');
        }
      } finally { await handle.close(); }
      return { size: info.size };
    } catch (error) {
      return metadataOnly(`unreadable: ${skipReason(error, relativePath)}`);
    }
  }

  private requireInitialized(): void {
    if (!this.initialized) throw new Error('AI-KIDO knowledge base is not initialized');
  }

  private enforceLimits(files: number, bytes: number): void {
    if (files > this.config.maxFiles || bytes > this.config.maxCorpusBytes) {
      throw new Error(`Corpus limit exceeded (${files} files, ${bytes} bytes); narrow include/exclude or raise maxFiles/maxCorpusBytes in the host config`);
    }
  }
}

export function fileMetadataText(file: string, metadata: FileMetadata): string {
  return [
    'Content status: metadata-only (file content unavailable)',
    `Name: ${JSON.stringify(path.posix.basename(file))}`,
    `Path: ${JSON.stringify(file)}`,
    `Extension: ${metadata.extension || '(none)'}`,
    `Size bytes: ${metadata.sizeBytes ?? 'unavailable'}`,
    `Modified: ${metadata.modified ?? 'unavailable'}`,
    `Reason: ${metadata.reason}`,
  ].join('\n');
}

function skipReason(error: unknown, file: string): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : error.message.replace(`: ${file}`, '');
}

function hasUtf16Bom(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && (bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0xfe && bytes[1] === 0xff);
}

/** NUL bytes mark binary content, except in BOM-prefixed UTF-16 text. */
export function hasBinaryNul(bytes: Uint8Array): boolean {
  return !hasUtf16Bom(bytes) && bytes.includes(0);
}

/**
 * Decodes any text file: UTF-8 first, UTF-16 when BOM-prefixed, otherwise the
 * legacy 8-bit Windows-1252 charset. Never throws on invalid UTF-8.
 */
export function decodeText(bytes: Buffer): string {
  if (hasUtf16Bom(bytes)) {
    try { return new TextDecoder(bytes[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(bytes.subarray(2)); }
    catch { /* UTF-16BE requires full ICU; fall through to the generic path */ }
  }
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { /* not UTF-8: decode as a legacy 8-bit charset */ }
  try { return new TextDecoder('windows-1252').decode(bytes); }
  catch { return bytes.toString('latin1'); }
}

export function fileId(filePath: string): string {
  return createHash('sha256').update(filePath).digest('hex').slice(0, 12);
}

/** Whether the corpus allowlist (configured `extensions` and `filenames`) accepts a path. */
export function acceptsCorpusFile(file: string, config: Pick<CorpusConfig, 'extensions' | 'filenames'>): boolean {
  return config.extensions.includes(path.posix.extname(file).toLowerCase()) || config.filenames.includes(path.posix.basename(file));
}

/**
 * The one predicate shared by collaboration, overlays and remote sync: the paths the index reads as text under the
 * corpus config (its `extensions` and `filenames`, RAG list included), minus extracted documents (Office/PDF
 * originals are binary) and sensitive paths. Content must also be UTF-8 text (see readCollaborative).
 */
export function isCollaborativeFile(file: string, config: Pick<CorpusConfig, 'extensions' | 'filenames'>): boolean {
  return acceptsCorpusFile(file, config) && !isExtractedDocument(file) && !isSensitiveKnowledgePath(file);
}

export function isSensitiveKnowledgePath(filePath: string): boolean {
  const segments = filePath.replaceAll('\\', '/').split('/');
  const basename = segments.at(-1) ?? '';
  return segments.some(segment => ['.git', '.ssh', 'credentials', 'secrets'].includes(segment.toLowerCase()))
    || segments.some(segment => segment.startsWith('.env'))
    || /\.(?:pem|key|p12|pfx|snk|jks|keystore|p8|publishsettings|tfstate)$/i.test(basename)
    || /\.(?:csproj|fsproj|vbproj)\.user$/i.test(basename) || /\.pubxml\.user$/i.test(basename)
    || /^(?:id_(?:rsa|ed25519)(?:\.pub)?|credentials(?:\.[^.]+)?|\.netrc|\.npmrc|\.pypirc|\.pgpass|\.dockercfg|secrets\.json|\.git-credentials)$/i.test(basename)
    || /^terraform\.tfstate\.backup$/i.test(basename);
}

/** Knowledge kind of a path: a compatibility view of the ontology/1 registry (see src/ontology.ts). */
export function classify(filePath: string): KnowledgeKind {
  return knowledgeKind(filePath);
}

function titleFromPath(filePath: string): string {
  return path.posix.basename(filePath).replace(/\.[^.]+$/, '').replaceAll('-', ' ').replaceAll('_', ' ');
}
