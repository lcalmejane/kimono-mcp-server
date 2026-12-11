import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ONTOLOGY, Ontology, RETRIEVAL_TYPES, TERM_TYPE, ancestors, descendants, isA, knowledgeKind, retrievalType, retrievalTypeFilter, subtypes, typeOf,
  type OntologyRegistry,
} from '../src/ontology.js';
import { classify } from '../src/knowledge.js';
import { RETRIEVAL_PROPERTIES, selection, structureType } from '../src/retrieval.js';
import { TypeResolver, defaultType, defaultTypes } from '../src/structure-types.js';

const registry = JSON.parse(readFileSync('schemas/ontology.default.json', 'utf8')) as OntologyRegistry;
const legacy = JSON.parse(readFileSync('tests/fixtures/ontology/legacy-types.json', 'utf8')).rows as Array<[string, string, string, string]>;
const NEW_WORKFLOW = /(^|\/)workflows\//;

describe('ontology/1 registry', () => {
  it('embeds a byte-for-byte copy of schemas/ontology.default.json', () => {
    expect(readFileSync('src/ontology.default.json', 'utf8')).toBe(readFileSync('schemas/ontology.default.json', 'utf8'));
  });

  it('walks the is_a tree', () => {
    expect(DEFAULT_ONTOLOGY.root).toBe('default');
    expect(DEFAULT_ONTOLOGY.fallback).toBe('file');
    expect(ancestors('concept')).toEqual(['aikido', 'documents', 'file', 'default']);
    expect(ancestors('method')).toEqual(['function', 'symbol', 'default']);
    expect(ancestors('default')).toEqual([]);
    expect(isA('ts', 'code')).toBe(true);
    expect(isA('ts', 'ts')).toBe(true);
    expect(isA('ts', 'documents')).toBe(false);
    expect(isA('unknown', 'unknown')).toBe(false);
    expect(subtypes('aikido')).toEqual(['agent', 'concept', 'technique', 'use_case', 'hard_point', 'command', 'skill', 'workflow']);
    expect(descendants('class')).toEqual(['class', 'struct', 'interface', 'trait', 'enum']);
    expect(descendants('class', false)).not.toContain('class');
    expect(descendants('unknown')).toEqual([]);
    expect(DEFAULT_ONTOLOGY.edgeTypes().map(edge => edge.id)).toContain('is_a');
  });

  it('maps the legacy vocabularies to registry types', () => {
    expect(DEFAULT_ONTOLOGY.legacyValues('retrieval.type'))
      .toEqual(['agent', 'concept', 'technique', 'use_case', 'hard_point', 'markdown', 'script', 'config', 'file']);
    expect(DEFAULT_ONTOLOGY.legacyTypes('knowledge.kind', 'skill')).toEqual(['skill']);
    expect(DEFAULT_ONTOLOGY.legacyTypes('retrieval.type', 'config')).toEqual(['json', 'yaml', 'toml']);
    expect(DEFAULT_ONTOLOGY.legacyTypes('structure.type', 'ts')).toEqual(['ts']);
    expect(DEFAULT_ONTOLOGY.legacyTypes('structure.type', 'nope')).toBeUndefined();
  });

  it('evaluates rules by priority, then registry order, with the fallback last', () => {
    expect(typeOf('agents/README.md')).toBe('readme');
    expect(typeOf('.github/workflows/notes.md')).toBe('ci');
    expect(typeOf('agents/workflows/x.md')).toBe('agent');
    expect(typeOf('workflows/release.md')).toBe('workflow');
    expect(typeOf('workflows/release.yml')).toBe('yaml');
    expect(typeOf('model.obj')).toBe('model3d');
    expect(typeOf('noextension')).toBe('file');
  });

  it('applies head rules only with a head, read lazily', async () => {
    const custom = structuredClone(registry);
    custom.nodeTypes.push({ id: 'openapi', label: 'OpenAPI', parent: 'yaml', rules: [{ priority: 150, extensions: ['yaml'], head: '^openapi:' }] });
    const ontology = new Ontology(custom);
    expect(ontology.typeOf('api.yaml')).toBe('yaml');
    expect(ontology.typeOf('api.yaml', 'openapi: 3.1.0\n')).toBe('openapi');
    let reads = 0;
    expect(await ontology.resolveType('api.yaml', async () => { reads++; return 'openapi: 3.1.0'; })).toBe('openapi');
    expect(await ontology.resolveType('a.ts', async () => { reads++; return 'openapi: 3.1.0'; })).toBe('ts');
    expect(reads).toBe(1);
    expect(ontology.group('openapi')).toBe('config');
  });

  it('rejects broken registries', () => {
    const orphan = structuredClone(registry);
    orphan.nodeTypes.push({ id: 'orphan', label: 'Orphan', parent: 'missing' });
    expect(() => new Ontology(orphan)).toThrow(/unknown parent/);
    const duplicate = structuredClone(registry);
    duplicate.nodeTypes.push({ id: 'ts', label: 'Again', parent: 'code' });
    expect(() => new Ontology(duplicate)).toThrow(/Duplicate/);
    const cycle = structuredClone(registry);
    cycle.nodeTypes.find(node => node.id === 'code')!.parent = 'ts';
    expect(() => new Ontology(cycle)).toThrow(/cycle/);
    const badRegex = structuredClone(registry);
    badRegex.nodeTypes.find(node => node.id === 'ts')!.rules = [{ priority: 1, namePattern: '(' }];
    expect(() => new Ontology(badRegex)).toThrow(/invalid regex/);
  });
});

describe('compatibility views', () => {
  it('types every legacy sample like the pre-O0 classifiers, workflow Markdown aside', () => {
    expect(legacy.length).toBeGreaterThan(3000);
    for (const [file, structure, kind, retrieval] of legacy) {
      expect(defaultType(file), file).toBe(NEW_WORKFLOW.test(file) && structure === 'md' ? 'workflow' : structure);
      expect(classify(file), file).toBe(kind);
      expect(knowledgeKind(file), file).toBe(kind);
      expect(structureType(file), file).toBe(retrieval);
      expect(retrievalType(file), file).toBe(retrieval);
    }
    expect(defaultType('workflows/release.md')).toBe('workflow');
  });

  it('keeps the structure legend, with workflow added', () => {
    const types = defaultTypes();
    expect(types.get('workflow')).toEqual({ label: 'Workflow', group: 'aikido' });
    expect(types.get('file')).toEqual({ label: 'File', group: 'other' });
    expect(types.has('documents')).toBe(false);
    expect(types.has('method')).toBe(false);
    expect(new TypeResolver().info('ts')).toEqual({ label: 'TypeScript', group: 'code' });
  });

  it('accepts the same filter values, plus workflow', () => {
    expect(RETRIEVAL_TYPES).toEqual(['agent', 'concept', 'technique', 'use_case', 'hard_point', 'markdown', 'script', 'config', 'file', 'workflow']);
    expect(RETRIEVAL_PROPERTIES.type.enum).toEqual([...RETRIEVAL_TYPES]);
    expect(() => retrievalTypeFilter('ts')).toThrow('Invalid structure type');
    expect(() => selection({ type: 'code' })).toThrow('Invalid structure type');
  });

  it('filters legacy values exactly as before', () => {
    for (const value of RETRIEVAL_TYPES.filter(value => value !== 'workflow')) {
      const filter = retrievalTypeFilter(value);
      for (const [file, , , retrieval] of legacy) expect(filter(file), `${value} ${file}`).toBe(retrieval === value);
    }
  });

  it('filters workflow and the sub-types of a registry type', () => {
    const workflow = retrievalTypeFilter('workflow');
    expect(workflow('workflows/release.md')).toBe(true);
    expect(workflow('.aikido/workflows/x.mdx')).toBe(true);
    expect(workflow('workflows/release.yml')).toBe(false);
    expect(workflow('.github/workflows/ci.md')).toBe(false);
    const custom = structuredClone(registry);
    custom.nodeTypes.push({ id: 'glossary', label: 'Glossary', parent: 'concept', rules: [{ priority: 300, extensions: ['md'], namePattern: '^glossaire' }] });
    const ontology = new Ontology(custom);
    const concept = retrievalTypeFilter('concept', ontology);
    expect(concept('docs/glossaire-projet.md')).toBe(true);
    expect(concept('.aikido/gen/concepts/a.md')).toBe(true);
    expect(concept('docs/a.md')).toBe(false);
    const file = retrievalTypeFilter('file', ontology);
    expect(file('docs/glossaire-projet.md')).toBe(false);
  });

  it('lets a registry sub-type of a knowledge kind reach that kind', () => {
    const custom = structuredClone(registry);
    custom.nodeTypes.push({ id: 'playbook', label: 'Playbook', parent: 'workflow', rules: [{ priority: 300, namePattern: '\\.playbook\\.ya?ml$' }] });
    const ontology = new Ontology(custom);
    expect(knowledgeKind('ops/deploy.playbook.yml', ontology)).toBe('workflow');
    expect(knowledgeKind('ops/deploy.yml', ontology)).toBe('knowledge');
  });
});

describe('concept edges (O1, O2)', () => {
  it('types glossary concepts as term and checks edge ends against the registry', () => {
    expect(DEFAULT_ONTOLOGY.has(TERM_TYPE)).toBe(true);
    expect(DEFAULT_ONTOLOGY.edgeType('see_also')?.to).toEqual([TERM_TYPE]);
    expect(DEFAULT_ONTOLOGY.allowsEdge('is_a', TERM_TYPE, TERM_TYPE)).toBe(true);
    expect(DEFAULT_ONTOLOGY.allowsEdge('mentions', 'method', TERM_TYPE)).toBe(true);
    expect(DEFAULT_ONTOLOGY.allowsEdge('mentions', TERM_TYPE, 'method')).toBe(false);
    expect(DEFAULT_ONTOLOGY.allowsEdge('unknown', TERM_TYPE, TERM_TYPE)).toBe(false);
  });
});
