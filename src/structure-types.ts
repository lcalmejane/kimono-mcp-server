import { createHash } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_ONTOLOGY } from './ontology.js';

/**
 * File typing for the structure view, a view of the ontology/1 registry (src/ontology.ts). The registry
 * covers everything Kimono can index (RAG_EXTENSIONS / RAG_FILENAMES) plus the common files it cannot
 * (images, fonts, archives, binaries…), so every visible file gets a stable type. Hosts can put their own
 * rules first with KIMONO_TYPES_FILE; a rule may inspect the head of a file to tell apart documents sharing
 * an extension.
 */

export interface TypeInfo { label: string; group: string }

export interface TypeRule {
  /** Glob; without "/" it matches the basename at any depth, otherwise the ROOT-relative path. */
  pattern: string;
  type: string;
  label?: string;
  group?: string;
  /** Regex tested on the first HEAD_BYTES of the file; the rule applies only when it matches. */
  head?: string;
}

export const HEAD_BYTES = 2048;
const MAX_RULES = 512;
const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

/** Pure path-based type from the ontology/1 registry (no file access). */
export function defaultType(file: string): string { return DEFAULT_ONTOLOGY.typeOf(file); }

/** File types of the registry (`file` and its concrete descendants): the legend of the structure view. */
export function defaultTypes(): ReadonlyMap<string, TypeInfo> { return DEFAULT_ONTOLOGY.fileTypes(); }

interface CompiledRule extends TypeRule { head?: string; test: RegExp | undefined; basename: boolean }

export class TypeResolver {
  readonly fingerprint: string;
  private readonly rules: CompiledRule[];
  private readonly custom = new Map<string, TypeInfo>();

  constructor(rules: TypeRule[] = []) {
    this.rules = rules.map(rule => ({ ...rule, basename: !rule.pattern.includes('/'), test: rule.head ? new RegExp(rule.head, 'm') : undefined }));
    for (const rule of rules) {
      if (rule.label || rule.group) {
        const known = defaultTypes().get(rule.type);
        this.custom.set(rule.type, { label: rule.label ?? known?.label ?? rule.type, group: rule.group ?? known?.group ?? 'other' });
      }
    }
    this.fingerprint = createHash('sha256').update(JSON.stringify(rules)).digest('hex').slice(0, 12);
  }

  get customRules(): number { return this.rules.length; }

  info(id: string): TypeInfo { return this.custom.get(id) ?? defaultTypes().get(id) ?? { label: id, group: 'other' }; }

  /** `readHead` is only called when a rule whose pattern matched also carries a `head` regex. */
  async resolve(file: string, readHead?: () => Promise<string | undefined>): Promise<string> {
    if (this.rules.length) {
      const basename = path.posix.basename(file);
      let head: string | undefined;
      let loaded = false;
      for (const rule of this.rules) {
        if (!path.posix.matchesGlob(rule.basename ? basename : file, rule.pattern)) continue;
        if (rule.test) {
          if (!readHead) continue;
          if (!loaded) { head = await readHead(); loaded = true; }
          if (head === undefined || !rule.test.test(head)) continue;
        }
        return rule.type;
      }
    }
    return DEFAULT_ONTOLOGY.resolveType(file, readHead);
  }
}

export function parseTypeRules(value: unknown): TypeRule[] {
  const list = Array.isArray(value) ? value : value && typeof value === 'object' ? (value as Record<string, unknown>).rules : undefined;
  if (!Array.isArray(list) || list.length > MAX_RULES) throw new Error(`Kimono types file must hold up to ${MAX_RULES} rules (array or {"rules": [...]})`);
  return list.map((raw: unknown, index) => {
    const where = `types rule #${index + 1}`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where} must be an object`);
    const rule = raw as Record<string, unknown>;
    for (const key of Object.keys(rule)) if (!['pattern', 'type', 'label', 'group', 'head'].includes(key)) throw new Error(`${where}: unknown option ${key}`);
    const { pattern, type, label, group, head } = rule;
    if (typeof pattern !== 'string' || !pattern || pattern.length > 512 || /[\\\0\r\n]/.test(pattern) || path.posix.isAbsolute(pattern)
      || pattern.split('/').some(part => part === '..')) throw new Error(`${where}: pattern must be a ROOT-relative glob`);
    if (typeof type !== 'string' || !ID.test(type)) throw new Error(`${where}: type must match ${ID}`);
    if (label !== undefined && (typeof label !== 'string' || !label || label.length > 64 || /[\0-\x1f]/.test(label))) throw new Error(`${where}: invalid label`);
    if (group !== undefined && (typeof group !== 'string' || !ID.test(group))) throw new Error(`${where}: invalid group`);
    if (head !== undefined) {
      if (typeof head !== 'string' || !head || head.length > 256) throw new Error(`${where}: head must be a regex of at most 256 characters`);
      try { new RegExp(head, 'm'); } catch { throw new Error(`${where}: head is not a valid regex`); }
    }
    return { pattern, type, ...(label !== undefined ? { label } : {}), ...(group !== undefined ? { group } : {}),
      ...(head !== undefined ? { head } : {}) } as TypeRule;
  });
}

let cached: { key: string; resolver: TypeResolver } | undefined;
const DEFAULT_RESOLVER = new TypeResolver();

/** Resolver for the host's KIMONO_TYPES_FILE (re-read when the file changes); built-in table otherwise. */
export async function loadTypeResolver(): Promise<TypeResolver> {
  const filename = process.env.KIMONO_TYPES_FILE;
  if (!filename) return DEFAULT_RESOLVER;
  if (!path.isAbsolute(filename)) throw new Error('KIMONO_TYPES_FILE must be an absolute path');
  let info;
  try { info = await stat(filename); }
  catch (error) { throw new Error(`Cannot read Kimono types file: ${filename}`, { cause: error }); }
  const key = `${filename}\0${info.size}\0${info.mtimeMs}`;
  if (cached?.key === key) return cached.resolver;
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { throw new Error(`Cannot parse Kimono types file: ${filename}`, { cause: error }); }
  cached = { key, resolver: new TypeResolver(parseTypeRules(parsed)) };
  return cached.resolver;
}

export async function readHead(filename: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(filename, 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch { return undefined; }
  finally { await handle?.close(); }
}
