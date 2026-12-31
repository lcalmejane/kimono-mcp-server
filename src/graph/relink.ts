import path from 'node:path';
import { decisiveSignature, LEGACY_EXTENSIONS } from '../legacy-languages.js';
import type { IndexedFile } from './link-index.js';
import type { CodeSymbol } from './types.js';

/**
 * Which files a change concerns beyond the changed ones. The calls of a file are resolved against the symbols of all
 * the others: a definition that appears, moves or goes changes the analysis of the files that name it. Names are
 * compared in upper case, as several languages ignore case; one file too many is only read again for nothing.
 */

const legacy = new Set(LEGACY_EXTENSIONS);
const extension = (file: string) => path.posix.extname(file).slice(1).toLowerCase();
/** Never the target of a call. */
const NOT_CALLED = new Set<string>(['heading', 'key']);

/** A file as the member it holds (`PAYROLL.cbl`, `PAYROLL.pgm.rpgle`), which legacy sources call or copy by its name. */
export function memberNames(file: string): string[] {
  const base = path.posix.basename(file).toUpperCase();
  return [...new Set([base.indexOf('.', 1), base.lastIndexOf('.')].map(dot => `/${dot > 0 ? base.slice(0, dot) : base}`))];
}

const definitions = (file: string, entry: IndexedFile | undefined) => new Map((entry?.symbols ?? [])
  .filter(symbol => !NOT_CALLED.has(symbol.kind)).map((symbol: CodeSymbol) =>
    [`${symbol.kind}\0${symbol.parent ?? ''}\0${symbol.name}\0${decisiveSignature(file, symbol.signature) ?? ''}`, symbol.name]));

/**
 * Adds to `names` those defined by one version of a file only. The member name of a legacy file counts with them: what
 * the file defines decides what a call to the member reaches, and whether the member can be copied.
 */
export function changedNames(file: string, before: IndexedFile | undefined, after: IndexedFile | undefined, names: Set<string>): void {
  const old = definitions(file, before), now = definitions(file, after);
  const changed = [...[...old].filter(([key]) => !now.has(key)), ...[...now].filter(([key]) => !old.has(key))];
  for (const [, name] of changed) names.add(name.toUpperCase());
  if (changed.length && legacy.has(extension(file))) for (const name of memberNames(file)) names.add(name);
}

const used = new WeakMap<IndexedFile, ReadonlySet<string>>();

/** Names an indexed file looks for in the others: those it calls, resolved or not, and the members a legacy source names. */
export function usedNames(file: string, entry: IndexedFile): ReadonlySet<string> {
  let names = used.get(entry);
  if (!names) {
    const found = new Set<string>();
    const members = legacy.has(extension(file));
    const add = (name: string) => { found.add(name.toUpperCase()); if (members) found.add(`/${name.toUpperCase()}`); };
    for (const name of entry.unknown ?? []) add(name);
    for (const reference of members ? [...entry.calls, ...entry.refs] : entry.calls) for (const target of reference.to) {
      const hash = target.indexOf('#');
      if (members && hash) for (const name of memberNames(hash < 0 ? target : target.slice(0, hash))) found.add(name);
      if (hash < 0) continue;
      const symbol = target.slice(hash + 1);
      add(symbol);
      add(symbol.slice(symbol.lastIndexOf('.') + 1));
    }
    used.set(entry, names = found);
  }
  return names;
}
