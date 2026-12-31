import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { excludedPath } from './rules.js';
import type { CodeSymbol, FileAnalysis } from './types.js';

/** What a file defines, as other files see it. */
export interface FileSymbols { path: string; symbols: readonly CodeSymbol[] }

/**
 * Where the graph gets the analysis of a file. Lot K4 plugs the real one (worker `analyze`, lot K2); tests and
 * caches use `JsonAnalysisSource`. The graph never parses a file itself.
 */
export interface FileAnalysisSource {
  /** Analysis of one document; undefined when the file is gone or not analysable (it stays a plain target). */
  analyze(file: string): Promise<FileAnalysis | undefined>;
  /**
   * Several files at once (one worker call), with the symbols of the other files of the graph to resolve their calls.
   * Optional: without it the graph falls back to `analyze`, whose result is then taken as independent of other files.
   */
  analyzeMany?(files: readonly string[], context: readonly FileSymbols[]): Promise<Map<string, FileAnalysis | undefined>>;
  /** Change marker of a file (hash, size+mtime…): an unchanged stamp skips the analysis. Optional. */
  stamp?(file: string): Promise<string | undefined>;
}

/** Files and directories of one corpus, already filtered by the Kimono ignore rules (snapshot `structure`). */
export interface FileListing {
  files: readonly string[];
  /** Listed directories, including empty ones; ancestors of `files` are implied. */
  directories?: readonly string[];
}

/**
 * Reads `<directory>/<file>.json` written in the code-graph/1 form: a bare `fileAnalysis`, or the fixture envelope
 * `{ analysis: fileAnalysis }` (tests/fixtures/code-graph/<language>/expected/analysis/**).
 */
export class JsonAnalysisSource implements FileAnalysisSource {
  constructor(private readonly directory: string) {}

  private location(file: string): string {
    const target = path.resolve(this.directory, `${file}.json`);
    if (!target.startsWith(path.resolve(this.directory) + path.sep)) throw new Error(`Path outside the analysis directory: ${file}`);
    return target;
  }

  async analyze(file: string): Promise<FileAnalysis | undefined> {
    let text: string;
    try { text = await readFile(this.location(file), 'utf8'); } catch { return undefined; }
    const data = JSON.parse(text) as { analysis?: FileAnalysis } & Partial<FileAnalysis>;
    const analysis = (data.analysis ?? data) as FileAnalysis;
    if (!Array.isArray(analysis.references) || !Array.isArray(analysis.symbols)) throw new Error(`${file}: not a code-graph/1 fileAnalysis`);
    return analysis;
  }

  async stamp(file: string): Promise<string | undefined> {
    const info = await stat(this.location(file)).catch(() => undefined);
    return info ? `${info.size}:${info.mtimeMs}` : undefined;
  }
}

/**
 * Lists a directory the way tatami-views builds its index: every non-excluded file and directory, depth first.
 * Kimono itself lists through `AikidoKnowledgeBase.visibleFiles` (snapshot structure), which also applies
 * .gitignore and config rules; this walker serves fixtures and tools without a knowledge base.
 */
export async function listDirectory(root: string): Promise<FileListing> {
  const files: string[] = [];
  const directories: string[] = [];
  const walk = async (relative: string) => {
    const children = await readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []);
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      const item = relative ? `${relative}/${child.name}` : child.name;
      if (excludedPath(item)) continue;
      if (child.isDirectory()) { directories.push(item); await walk(item); }
      else if (child.isFile()) files.push(item);
    }
  };
  await walk('');
  return { files, directories };
}
