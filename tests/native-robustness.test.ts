// No source breaks the analyser or keeps it busy: damaged, deeply nested and very large files.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { analyzeFiles } from '../src/semantic.js';
import { nativeAnalyzer } from './native-env.js';
import { randomFrom, sources } from './sources.js';

const nested = (count: number): Record<string, string> => {
  const around = (open: string, inside: string, close: string) => open.repeat(count) + inside + close.repeat(count);
  return {
    'a.js': `x=${around('[', '', ']')}`, 'b.js': around('function f(){', '', '}'), 'c.js': `x${'.f()'.repeat(count)}`, 'd.js': `x=${'1+'.repeat(count)}1`,
    'a.ts': around('namespace A{', '', '}'), 'b.ts': `type A=${around('B<', 'x', '>')}`, 'a.tsx': `const x=${around('<a>', '', '</a>')}`,
    'a.py': `x=${around('[', '', ']')}`, 'a.rs': around('mod a{', '', '}'), 'b.rs': `use ${around('a::{', 'b', '}')};`, 'A.java': around('class A{', '', '}'),
    'a.c': `int ${around('(', 'f', ')')}(void){}`, 'a.cpp': around('namespace a{', '', '}'), 'a.go': `package a\ntype A ${'[]'.repeat(count)}int`,
    'a.cs': around('class A{', '', '}'), 'a.php': `<?php ${around('function f(){', '', '}')}`, 'a.swift': `let x=${around('[', '', ']')}`, 'b.swift': around('f(', '', ')'),
    'a.kt': `val x=${around('f(', '1', ')')}`, 'a.rb': around('module A\n', '', 'end\n'), 'a.scala': around('object A{', '', '}'), 'a.lua': `x=${around('{', '', '}')}`,
    'a.sh': around('f(){ ', ':', '; }'), 'a.ex': around('defmodule A do\n', '', 'end\n'), 'a.json': around('{"a":', '1', '}'), 'b.json': around('[', '', ']'),
    'a.yaml': `a: ${around('[', '', ']')}`, 'a.md': `${'> '.repeat(count)}x`, 'a.css': around('a{', '', '}'),
    'a.cbl': `       PROGRAM-ID. A.\n       PROCEDURE DIVISION.\n${'           IF A = 1\n'.repeat(count)}`, 'a.pli': ` A: PROC;\n${around(' DO;\n', '', ' END;\n')} END;\n`,
    'a.sas': around('%macro a;\n', '', '%mend;\n'), 'a.jcl': `//A JOB\n${'// IF A THEN\n'.repeat(count)}`,
  };
};

describe.skipIf(!nativeAnalyzer)('the native analyser on unusual sources', () => {
  beforeEach(() => {
    vi.stubEnv('KIMONO_SEMANTIC_BIN', nativeAnalyzer!);
    vi.stubEnv('KIMONO_SEMANTIC_PERSISTENT_WORKER', 'false');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  const analyse = async (files: Record<string, string>, timeout = 60_000) => {
    const documents = Object.entries(files).map(([path, content]) => ({ path, content }));
    const analyses = await analyzeFiles(documents, { timeout, batchBytes: 64 * 1024 * 1024 });
    expect(analyses.filter(analysis => analysis.failed).map(analysis => analysis.path)).toEqual([]);
    expect(analyses.map(analysis => analysis.path).sort()).toEqual(documents.map(document => document.path).sort());
    return analyses;
  };

  it('reads damaged sources of every language', async () => {
    const random = randomFrom(20);
    const files: Record<string, string> = {};
    const names = ['PAY', 'load', 'Run_1', 'é', 'A', '$X', '@B'];
    const pieces = ["'", '"', '(', ')', '{', '}', '/*', '*/', '\n', '\r\n', '\t', '.', ';', '#', '%', '//', '**', '\u00e9', '\u{1f600}', '\ufeff', '      *', 'END', 'CALL', 'COPY', '<', '```'];
    for (const [extension, source] of Object.entries(sources)) for (let copy = 0; copy < 60; copy++) {
      let content = source(random.pick(names), [random.pick(names), random.pick(names)].slice(random.below(3)));
      for (let change = 0; change <= random.below(6); change++) {
        const points = [...content];
        const at = random.below(points.length + 1), length = random.below(24);
        const middle = random.pick([[], [random.pick(pieces)], [random.pick(pieces).repeat(9)], points.slice(at, at + length), points.slice(at, at + length).reverse()]);
        content = [...points.slice(0, at), ...middle, ...middle, ...points.slice(random.below(4) ? at : at + length)].join('');
      }
      files[`${copy}/x.${extension}`] = content;
    }
    for (const analysis of await analyse(files)) {
      const lines = files[analysis.path]!.split('\n').length;
      for (const { range } of analysis.symbols) expect(range.start >= 1 && range.start <= range.end && range.end <= lines, analysis.path).toBe(true);
    }
  });

  it.each([400, 20_000])('reads sources nested %i times', async count => { await analyse(nested(count)); });

  it('reads files of one megabyte in a few seconds', async () => {
    // One second in all when the time follows the size; minutes when each symbol reads the file again.
    const long = (line: (index: number) => string) => {
      let text = '';
      for (let index = 0; text.length < 1_000_000; index++) text += line(index);
      return text;
    };
    await analyse({
      'a.css': long(index => `.a${index}{b:url(c${index}.png)}\n`), 'a.rs': long(index => `fn f${index}(){f${index - 1}()}\n`),
      'a.js': `var ${long(index => `v${index}=g(1),`)}z;`, 'b.js': `x${long(index => `.f${index}(1)`)}`,
      'a.rb': long(index => `def f${index}\n f${index - 1}()\nend\n`), 'a.sh': long(index => `f${index}() { f${index - 1}; }\n`),
      'a.cbl': `       PROGRAM-ID. A.\n       PROCEDURE DIVISION.\n${long(index => `       P${index}.\n           PERFORM P${index - 1}.\n`)}`,
    }, 25_000);
  });

  it.skipIf(process.platform === 'win32')('ends with the program that started it', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'kimono-orphan-'));
    try {
      // The HTML grammar takes minutes on this one.
      const content = '<div>'.repeat(60_000);
      const request = path.join(directory, 'request.json');
      await writeFile(request, JSON.stringify({ operation: 'analyze', files: ['a.html'], documents: [{ path: 'a.html', content }] }));
      const parent = spawn(process.execPath, ['-e', `console.log(require('node:child_process').spawn(${JSON.stringify(nativeAnalyzer)}, [${JSON.stringify(request)}]).pid); setInterval(() => {}, 1000)`]);
      const analyser = Number(String((await once(parent.stdout, 'data'))[0]));
      // In a container nobody may collect an ended process, which then stays listed as `Z`.
      const ended = () => { try { return readFileSync(`/proc/${analyser}/stat`, 'utf8').includes(') Z '); } catch { return false; } };
      const alive = () => { try { process.kill(analyser, 0); return !ended(); } catch { return false; } };
      await sleep(1500);
      expect(alive()).toBe(true);
      parent.kill('SIGKILL');
      await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 10_000, interval: 200 });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
