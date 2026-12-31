import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it } from 'vitest';
import { RAG_EXTENSIONS, RAG_FILENAMES } from '../src/corpus-config.js';
import { isCodeSource } from '../src/embedding-models.js';
import { LEGACY_LANGUAGES } from '../src/legacy-languages.js';
import { analyzeFiles } from '../src/semantic.js';
import { nativeAnalyzer } from './native-env.js';

const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const links = await readJson('rules/links.json');
const ontology = await readJson('schemas/ontology.default.json');
const typed = new Map<string, string>(ontology.nodeTypes.flatMap((type: any) => (type.rules ?? [])
  .filter((rule: any) => !rule.head).flatMap((rule: any) => (rule.extensions ?? []).map((extension: string) => [extension, type.id]))));

describe('mainframe, midrange and 4GL languages', () => {
  it('gives every extension a corpus entry, a reader, a type and the code profile', () => {
    for (const [id, { extensions, shared = [] }] of Object.entries(LEGACY_LANGUAGES)) {
      for (const extension of extensions) {
        expect(links.extensions[extension], extension).toBe(id);
        expect(typed.get(extension), extension).toBe(id.replaceAll('-', '_'));
      }
      for (const extension of [...extensions, ...shared]) {
        expect(links.extensions, extension).toHaveProperty(extension);
        expect(RAG_EXTENSIONS, extension).toContain(`.${extension}`);
        expect(isCodeSource(`src/A.${extension.toUpperCase()}`), extension).toBe(true);
      }
    }
  });

  it('indexes languages usual in a modernization project as code', () => {
    const kit = ['ada', 'adb', 'ads', 'asm', 's', 'c++', 'cbl', 'cob', 'cpy', 'f', 'f90', 'f95', 'for', 'pas', 'vb', 'groovy', 'tcl',
      'glsl', 'vert', 'frag', 'hlsl', 'wgsl', 'lua', 'pl', 'r', 'm', 'mm', 'fs', 'erl', 'ex', 'dart', 'jl'];
    for (const extension of kit) {
      expect(RAG_EXTENSIONS, extension).toContain(`.${extension}`);
      expect(isCodeSource(`a.${extension}`), extension).toBe(true);
    }
    for (const name of ['meson.build', 'SConstruct', 'LICENCE', 'COPYING']) expect(RAG_FILENAMES).toContain(name);
  });
});

const savedBinary = process.env.KIMONO_SEMANTIC_BIN;
afterEach(() => { if (savedBinary === undefined) delete process.env.KIMONO_SEMANTIC_BIN; else process.env.KIMONO_SEMANTIC_BIN = savedBinary; });

describe.runIf(!!nativeAnalyzer)('native analysis', () => {
  const expectContract = async (analyses: Array<{ path: string }>) => {
    const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true });
    const schema = await readJson('schemas/code-graph-1.schema.json');
    ajv.addSchema(schema);
    const validate = ajv.getSchema(`${schema.$id}#/$defs/fileAnalysis`)!;
    for (const analysis of analyses) expect(validate(analysis), `${analysis.path} ${ajv.errorsText(validate.errors)}`).toBe(true);
  };

  it('follows a job into COBOL and Natural, within the code-graph contract', async () => {
    process.env.KIMONO_SEMANTIC_BIN = nativeAnalyzer;
    const analyses = await analyzeFiles([
      { path: 'jcl/PAYJOB.jcl', content: '//PAYJOB   JOB (ACCT)\n//STEP010  EXEC PGM=PAYROLL\n' },
      { path: 'cobol/PAYROLL.cbl', content: "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PAYROLL.\n       PROCEDURE DIVISION.\n       MAIN-PARA.\n           CALL 'EMPLIST'.\n           GOBACK.\n" },
      { path: 'nat/EMPLIST.nsp', content: 'PERFORM #SHOW\nDEFINE SUBROUTINE #SHOW\nWRITE 1\nEND-SUBROUTINE\nEND\n' },
    ], { cwd: process.cwd() });
    await expectContract(analyses);
    expect(analyses.map(analysis => analysis.language)).toEqual(['jcl', 'cobol', 'natural']);
    expect(analyses.flatMap(analysis => analysis.references.map(reference => reference.to[0]))).toEqual([
      'cobol/PAYROLL.cbl#PAYROLL', 'nat/EMPLIST.nsp#EMPLIST', 'nat/EMPLIST.nsp#EMPLIST.#SHOW',
    ]);
  });

  it('tells the programs of an ambiguous name from the names no file answers', async () => {
    process.env.KIMONO_SEMANTIC_BIN = nativeAnalyzer;
    const program = (name: string, body = '') => `       IDENTIFICATION DIVISION.\n       PROGRAM-ID. ${name}.\n       PROCEDURE DIVISION.\n${body}           GOBACK.\n`;
    const analyses = await analyzeFiles([
      { path: 'c/MAIN.cbl', content: program('MAIN', "           CALL 'TAX'.\n           CALL 'PAY#1'.\n           COPY 'EMPREC'.\n") },
      { path: 'a/TAX.cbl', content: program('TAX') }, { path: 'b/TAX.cbl', content: program('TAX') }, { path: 'c/PAY#1.cbl', content: program('PAY#1') },
    ], { cwd: process.cwd() });
    await expectContract(analyses);
    const main = analyses.find(analysis => analysis.path === 'c/MAIN.cbl')!;
    expect(main.references.filter(reference => reference.kind === 'call').map(({ to, confidence }) => [to, confidence]))
      .toEqual([[['a/TAX.cbl#TAX'], 'name'], [['b/TAX.cbl#TAX'], 'name']]);
    expect(main.unknown).toEqual(['EMPREC', 'PAY#1']);
  });
});
