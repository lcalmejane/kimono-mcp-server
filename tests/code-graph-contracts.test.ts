import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { defaultType, defaultTypes } from '../src/structure-types.js';

const root = path.resolve(import.meta.dirname, '..');
const readJson = <T = any>(file: string): T => JSON.parse(readFileSync(path.join(root, file), 'utf8')) as T;

const codeGraph = readJson('schemas/code-graph-1.schema.json');
const ontologySchema = readJson('schemas/ontology-1.schema.json');
const ontology = readJson('schemas/ontology.default.json');
const links = readJson('rules/links.json');

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true });
ajv.addSchema(codeGraph);
const validator = (def: string) => ajv.getSchema(`${codeGraph.$id}#/$defs/${def}`)!;
const check = (def: string, value: unknown) => {
  const validate = validator(def);
  const ok = validate(value);
  return ok ? '' : ajv.errorsText(validate.errors);
};

describe('code-graph/1 schema', () => {
  it('compiles every definition', () => {
    for (const def of Object.keys(codeGraph.$defs)) expect(validator(def), def).toBeTypeOf('function');
  });

  it('accepts the tatami-views response forms and rejects extra members', () => {
    const node = { path: 'a.md', links: ['b.md'], backlinks: [], broken: [] };
    expect(check('graphNode', node)).toBe('');
    expect(check('graphNode', { ...node, rank: 1 })).not.toBe('');
    expect(check('focusNode', { ...node, rank: -1 })).toBe('');
    expect(check('focusNode', node)).not.toBe('');
    expect(check('graphResult', { root: '', directories: ['docs'], nodes: [node], truncated: false, limits: { depth: 2, maxFiles: 100 } })).toBe('');
    expect(check('focusResult', { focus: 'a.md', nodes: [{ ...node, rank: 0 }], truncated: true, limits: { depth: 2, maxFiles: 50 } })).toBe('');
  });

  it('checks references: file candidates, call candidates, weak and confidence', () => {
    const ok = { to: ['src/a.ts', 'src/a/index.ts'], kind: 'import', confidence: 'explicit', line: 1 };
    expect(check('reference', ok)).toBe('');
    expect(check('reference', { ...ok, weak: true, confidence: 'name' })).toBe('');
    expect(check('reference', { ...ok, to: ['/abs.ts'] })).not.toBe('');
    expect(check('reference', { ...ok, to: ['../out.ts'] })).not.toBe('');
    expect(check('reference', { ...ok, confidence: 'local' })).not.toBe('');
    expect(check('reference', { to: ['src/a.ts#helper', '#helper'], kind: 'call', confidence: 'import', line: 3, from: 'main' })).toBe('');
    expect(check('reference', { to: ['src/a.ts'], kind: 'call', confidence: 'name', line: 3 })).not.toBe('');
    expect(check('reference', { to: ['#helper'], kind: 'call', confidence: 'name', line: 3, weak: true })).not.toBe('');
  });

  it('types nodes and edges, with repository on a cross-repository edge', () => {
    expect(check('node', { id: 'src/a.ts#Util.name', kind: 'symbol', type: 'method', path: 'src/a.ts', name: 'name', parent: 'Util', range: { start: 3, end: 5 } })).toBe('');
    expect(check('edge', { from: 'a/x.md', to: 'b/y.md', type: 'links_to', repository: 'b' })).toBe('');
    expect(check('edge', { from: 'a/x.md', to: 'b/y.md', type: 'points_to' })).not.toBe('');
  });
});

describe('ontology/1', () => {
  const validate = new Ajv2020({ allErrors: true, strict: true, strictRequired: false }).compile(ontologySchema);
  const ids = new Map<string, any>(ontology.nodeTypes.map((type: any) => [type.id, type]));
  const ancestors = (id: string) => {
    const chain: string[] = [];
    for (let current = ids.get(id); current?.parent; current = ids.get(current.parent)) {
      if (chain.includes(current.parent)) throw new Error(`cycle at ${id}`);
      chain.push(current.parent);
    }
    return chain;
  };

  it('validates the default registry', () => {
    expect(validate(ontology), JSON.stringify(validate.errors)).toBe(true);
  });

  it('forms one hierarchy rooted at default', () => {
    expect(ontology.root).toBe('default');
    expect(ids.size).toBe(ontology.nodeTypes.length);
    for (const type of ontology.nodeTypes) {
      if (type.id === 'default') { expect(type.parent).toBeUndefined(); continue; }
      expect(ids.has(type.parent), `${type.id} → ${type.parent}`).toBe(true);
      expect(ancestors(type.id).at(-1), type.id).toBe('default');
    }
    for (const rule of ontology.nodeTypes.flatMap((type: any) => type.rules ?? [])) {
      for (const key of ['namePattern', 'pathPattern', 'head']) if (rule[key]) expect(() => new RegExp(rule[key], rule.flags)).not.toThrow();
    }
  });

  it('covers structure types, knowledge kinds, retrieval types, symbol kinds and the nine edge types', () => {
    for (const id of defaultTypes().keys()) expect(ids.has(id), id).toBe(true);
    for (const [id, info] of defaultTypes()) expect(ids.get(id).group, id).toBe(info.group);
    expect(Object.keys(ontology.legacy['knowledge.kind'].values).sort()).toEqual(['agent', 'command', 'knowledge', 'skill', 'workflow']);
    expect(Object.keys(ontology.legacy['retrieval.type'].values).sort())
      .toEqual(['agent', 'concept', 'config', 'file', 'hard_point', 'markdown', 'script', 'technique', 'use_case']);
    for (const legacy of Object.values<any>(ontology.legacy)) for (const types of Object.values<string[]>(legacy.values ?? {})) for (const id of types) expect(ids.has(id), id).toBe(true);
    for (const kind of codeGraph.$defs.symbolKind.enum) expect(ancestors(kind), kind).toContain('symbol');
    expect(ontology.edgeTypes.map((edge: any) => edge.id).sort())
      .toEqual(['calls', 'contains', 'defines', 'imports', 'includes', 'is_a', 'links_to', 'mentions', 'see_also']);
    expect([...codeGraph.$defs.edgeType.enum].sort()).toEqual(ontology.edgeTypes.map((edge: any) => edge.id).sort());
  });

  it('types files exactly like the built-in structure table', () => {
    const rules = ontology.nodeTypes.flatMap((type: any, t: number) => (type.rules ?? []).map((rule: any, r: number) => ({ ...rule, type: type.id, order: t * 100 + r })))
      .sort((a: any, b: any) => b.priority - a.priority || a.order - b.order);
    const resolve = (file: string) => {
      const name = path.posix.basename(file);
      const extension = path.posix.extname(name).slice(1).toLowerCase();
      const rule = rules.find((rule: any) => (!rule.extensions || rule.extensions.includes(extension)) && (!rule.names || rule.names.includes(name))
        && (!rule.namePattern || new RegExp(rule.namePattern, rule.flags).test(name)) && (!rule.pathPattern || new RegExp(rule.pathPattern, rule.flags).test(file)));
      return rule?.type ?? ontology.fallback;
    };
    const samples = ['README.md', 'docs/README.fr.md', 'LICENSE', 'CHANGELOG.md', 'Dockerfile', 'Dockerfile.dev', 'compose.test.yml', 'docker-compose.yaml',
      'skills/x/SKILL.md', 'src/a.test.ts', 'src/a.spec.TSX', '.github/workflows/ci.yml', 'AGENTS.md', '.gitignore', 'package.json', 'Cargo.lock',
      'Makefile', 'gradlew', '.aikido/gen/concepts/a.md', '.aikido/gen/personas/p.md', 'x/techniques/t.mdx', 'use_cases/u.md', 'hard_points/h.md',
      'commands/c.md', 'commands/c.sh', 'agents/README.md', 'notes.unknown', 'noextension', 'IMAGE.PNG', 'a.tar.gz'];
    for (const ext of ontology.nodeTypes.flatMap((type: any) => (type.rules ?? []).flatMap((rule: any) => rule.extensions ?? []))) samples.push(`dir/file.${ext}`);
    for (const file of samples) expect(resolve(file), file).toBe(defaultType(file));
    // New in ontology/1: Markdown under workflows/ (knowledge kind `workflow`).
    expect(resolve('workflows/release.md')).toBe('workflow');
  });
});

describe('rules/links.json', () => {
  const patterns: { where: string; source: string; flags?: string }[] = [];
  const collect = (value: unknown, where: string) => {
    if (Array.isArray(value)) value.forEach((item, i) => collect(item, `${where}[${i}]`));
    else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      for (const [key, item] of Object.entries(record)) {
        if ((key === 'pattern' || key === 'exclude' || key === 'allowed' || key === 'extension') && typeof item === 'string')
          patterns.push({ where: `${where}.${key}`, source: item, flags: typeof record.flags === 'string' ? record.flags : undefined });
        else collect(item, `${where}.${key}`);
      }
    }
  };
  collect(links, 'links');

  it('holds compilable expressions for every rule of links.ts', () => {
    expect(links.schema).toBe('code-graph-links/1');
    expect(patterns.length).toBeGreaterThanOrEqual(15);
    for (const { where, source, flags } of patterns) expect(() => new RegExp(source, flags), where).not.toThrow();
    for (const key of ['limits', 'extensions', 'hidden', 'traversal', 'handlers', 'strings', 'attributes', 'mentions', 'text', 'resolution', 'referenceKinds', 'graph'])
      expect(links, key).toHaveProperty(key);
    expect(links.handlers.map((handler: any) => handler.id))
      .toEqual(['markdown-link', 'code-span', 'attribute', 'css-url', 'rust-mod', 'python-import', 'comment', 'string']);
    expect(links.graph.limits).toEqual({ graph: { depth: 2, maxFiles: 100 }, focus: { depth: 2, maxFiles: 50 }, clamp: expect.any(String) });
    const tokens = Object.values<string[]>(links.referenceKinds.strings.contextTokens).flat().sort();
    const declared = /\(([^()]*)\)\(_\|\$\)$/.exec(links.strings.explicitContext.pattern)![1]!.split('|').sort();
    expect(tokens).toEqual(declared);
  });

  it('reproduces the explicit-context and mention expressions on samples', () => {
    const context = new RegExp(links.strings.explicitContext.pattern);
    expect(['import_statement', 'preproc_include', 'require_once_expression', 'module', 'source_file'].every(type => context.test(type))).toBe(true);
    expect(context.test('assignment')).toBe(false);
    const mention = new RegExp(links.mentions.pattern, links.mentions.flags);
    expect([...'See docs/guide.md and `./a/b.ts`, not https://x.org.'.matchAll(mention)].map(match => match[1])).toEqual(['docs/guide.md', './a/b.ts']);
  });
});

describe('code-graph fixtures', () => {
  const base = 'tests/fixtures/code-graph';
  const fixtures = readdirSync(path.join(root, base)).filter(name => existsSync(path.join(root, base, name, 'fixture.json'))).sort();
  const listFiles = (dir: string, prefix = ''): string[] => readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap(entry => {
    const file = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(dir, file) : [file];
  }).sort();
  const hidden = (file: string) => file.split('/').some(part => part.startsWith('.') && !links.hidden.allowedSegments.includes(part));
  const language = (file: string) => {
    const name = path.posix.basename(file);
    const dot = name.lastIndexOf('.');
    return dot > 0 ? links.extensions[name.slice(dot + 1).toLowerCase()] as string | undefined : undefined;
  };

  it('covers the fifteen required languages', () => {
    expect(fixtures).toEqual(['c', 'cpp', 'cs', 'css', 'go', 'html', 'java', 'js', 'md', 'php', 'py', 'rb', 'rs', 'ts', 'yaml']);
  });

  it.each(fixtures)('%s: manifest, expected graph and analyses conform', fixture => {
    const dir = path.join(root, base, fixture);
    const manifest = readJson(`${base}/${fixture}/fixture.json`);
    expect(check('fixtureManifest', manifest)).toBe('');
    expect(manifest.language).toBe(fixture);
    const files = listFiles(path.join(dir, 'repo'));
    expect(files.some(hidden), 'a hidden file is part of the fixture').toBe(true);

    const graph = readJson(`${base}/${fixture}/expected/graph.json`);
    expect(check('parityExpectation', graph)).toBe('');
    expect(graph.files).toEqual(files.filter(file => !hidden(file)));
    expect(graph.nodes.map((node: any) => node.path)).toEqual(graph.files);
    for (const pivot of manifest.focus) expect(graph.files).toContain(pivot);
    expect(graph.focus.map((result: any) => result.focus)).toEqual(manifest.focus);
    expect(graph.search.map((entry: any) => entry.query)).toEqual(manifest.search);

    const parsed = files.filter(file => !hidden(file) && language(file));
    const analyses = existsSync(path.join(dir, 'expected/analysis')) ? listFiles(path.join(dir, 'expected/analysis')) : [];
    expect(analyses).toEqual(parsed.map(file => `${file}.json`).sort());
    for (const file of parsed) {
      const expected = readJson(`${base}/${fixture}/expected/analysis/${file}.json`);
      expect(check('expectedAnalysis', expected), file).toBe('');
      const analysis = expected.analysis;
      expect(analysis.path).toBe(file);
      expect(analysis.language).toBe(language(file));
      const lines = readFileSync(path.join(dir, 'repo', file), 'utf8').replace(/\n$/, '').split('\n').length;
      const qualified = new Set(analysis.symbols.map((symbol: any) => symbol.parent ? `${symbol.parent}.${symbol.name}` : symbol.name));
      for (const symbol of analysis.symbols) {
        expect(symbol.range.start <= symbol.range.end && symbol.range.end <= lines, `${file} ${symbol.name}`).toBe(true);
      }
      for (const reference of analysis.references) {
        expect(reference.line, `${file} ${reference.to[0]}`).toBeLessThanOrEqual(lines);
        if (reference.from) expect(qualified.has(reference.from), `${file} from ${reference.from}`).toBe(true);
      }
      const symbols = analysis.symbols.map((symbol: any) => [symbol.range.start, symbol.name]);
      expect(symbols).toEqual([...symbols].sort((a: any, b: any) => a[0] - b[0] || a[1].localeCompare(b[1])));
      const order = analysis.references.map((ref: any) => [ref.line, ref.to[0], ref.kind]);
      expect(order).toEqual([...order].sort((a: any, b: any) => a[0] - b[0] || a[1].localeCompare(b[1]) || a[2].localeCompare(b[2])));
    }
  });
});
