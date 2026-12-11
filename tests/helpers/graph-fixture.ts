// Shared by the aikido_graph tests (K4, K7): stand-in analyzer and corpus.
/**
 * Stand-in for the native `analyze` (one-shot: `<binary> <request.json>`): `function f(args)` … `}` symbols with a
 * signature, `import { x } from './m'` imports, calls `x(` (imported → `path#x`, confidence import; else `#x`,
 * confidence name, as the worker does for a name-only match), Markdown headings and `[t](target)` links.
 */
export const FAKE_ANALYZE = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const request = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (request.operation !== 'analyze') { process.stderr.write('unsupported'); process.exit(2); }
const analyses = [];
for (const document of request.documents) {
  const dir = path.posix.dirname(document.path);
  const symbols = [], references = [], imported = new Map();
  let current;
  document.content.split('\n').forEach((line, index) => {
    const n = index + 1;
    let m;
    if (document.path.endsWith('.md')) {
      if ((m = /^#+ (.+)$/.exec(line))) symbols.push({ name: m[1], kind: 'heading', range: { start: n, end: n } });
      for (const link of line.matchAll(/\]\(([^)]+)\)/g)) references.push({ to: [path.posix.normalize(path.posix.join(dir, link[1]))], kind: 'link', confidence: 'explicit', line: n });
      return;
    }
    if ((m = /^import \{ (\w+) \} from '(\.[^']+)'/.exec(line))) {
      const target = path.posix.normalize(path.posix.join(dir, m[2])) + '.ts';
      imported.set(m[1], target);
      references.push({ to: [target], kind: 'import', confidence: 'explicit', line: n });
      return;
    }
    if ((m = /^(?:export )?function (\w+)\((.*)\) \{$/.exec(line))) {
      current = { name: m[1], kind: 'function', range: { start: n, end: n }, signature: 'function ' + m[1] + '(' + m[2] + ')' };
      symbols.push(current);
      return;
    }
    if (line === '}' && current) { current.range.end = n; current = undefined; return; }
    if (!current) return;
    for (const call of line.matchAll(/(\w+)\(/g)) {
      const name = call[1];
      const target = imported.get(name);
      references.push(target ? { to: [target + '#' + name], kind: 'call', confidence: 'import', line: n, from: current.name }
        : { to: ['#' + name], kind: 'call', confidence: 'name', line: n, from: current.name });
    }
  });
  if (/\.(ts|md)$/.test(document.path)) analyses.push({ path: document.path, language: 'test', symbols, references });
}
process.stdout.write(JSON.stringify({ analyses }));
`;

export const FILES: Record<string, string> = {
  '.gitignore': 'ignored/\n',
  'src/b.ts': 'export function helper(x: number) {\n  return x;\n}\n',
  'src/a.ts': "import { helper } from './b'\nexport function run() {\n  helper(1);\n  local();\n}\nfunction local() {\n  return 2;\n}\n",
  'src/c.ts': "import { run } from './a'\nexport function main() {\n  run();\n}\n",
  'src/d.ts': 'export function loose() {\n  helper(2);\n}\n',
  'docs/index.md': '# Docs\n\nSee [b](../src/b.ts).\n\n## Usage\nRun it.\n',
  'docs/glossary.md': '| Terme | English | Synonymes | Parent | Voir aussi | Définition |\n|---|---|---|---|---|---|\n| Helper | | | | | Aide. |\n',
  '.env': 'TOKEN=1\n',
  'secrets/key.ts': "import { helper } from '../src/b'\n",
  'ignored/out.ts': "import { helper } from '../src/b'\n",
};

