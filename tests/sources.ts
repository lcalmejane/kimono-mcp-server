/** Same numbers for the same seed: a failure is replayed by its seed. */
export function randomFrom(seed: number) {
  let state = seed;
  const below = (limit: number) => {
    state = state + 0x6d2b79f5 | 0;
    let value = Math.imul(state ^ state >>> 15, 1 | state);
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value;
    return ((value ^ value >>> 14) >>> 0) % limit;
  };
  return { below, pick: <T>(items: readonly T[]): T => items[below(items.length)]! };
}

type Source = (name: string, uses: readonly string[]) => string;
const each = (uses: readonly string[], line: (name: string) => string) => uses.map(line).join('');
const cobol: Source = (name, uses) => `       IDENTIFICATION DIVISION.\n       PROGRAM-ID. ${name}.\n       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n`
  + `${uses[0] ? `       COPY ${uses[0]}.\n` : ''}       PROCEDURE DIVISION.\n       MAIN-PARA.\n${each(uses, use => `           CALL '${use}' USING A.\n           PERFORM ${use}.\n`)}           GOBACK.\n`;

/** One small source per language, by the extension of its file: it defines `name` and uses other names. */
export const sources: Record<string, Source> = {
  py: (name, uses) => `${each(uses, use => `from ${use} import ${use}\n`)}\ndef ${name}():\n    pass\n${each(uses, use => `    ${use}()\n`)}`,
  ts: (name, uses) => `${each(uses, use => `import { ${use} } from './${use}.js';\n`)}export function ${name}() {\n${each(uses, use => `  ${use}();\n`)}}\nexport class ${name}Box { run() { this.run(); } }\n`,
  js: (name, uses) => `${each(uses, use => `const ${use} = require('./${use}');\n`)}module.exports = function ${name}() {\n${each(uses, use => `  ${use}();\n`)}};\n`,
  go: (name, uses) => `package main\n\nfunc ${name}() {\n${each(uses, use => `\t${use}()\n`)}}\n`,
  java: (name, uses) => `class ${name} {\n  void run() {\n${each(uses, use => `    new ${use}().run();\n`)}  }\n}\n`,
  cs: (name, uses) => `namespace App {\n  class ${name} {\n    void Run() {\n${each(uses, use => `      new ${use}().Run();\n`)}    }\n  }\n}\n`,
  c: (name, uses) => `${each(uses, use => `#include "${use}.h"\n`)}int ${name}(void) {\n${each(uses, use => `  ${use}();\n`)}  return 0;\n}\n`,
  h: (name, uses) => `${each(uses, use => `#include "${use}.h"\n`)}int ${name}(void);\n`,
  rs: (name, uses) => `${each(uses, use => `mod ${use};\nuse ${use}::${use};\n`)}pub fn ${name}() {\n${each(uses, use => `    ${use}();\n`)}}\n`,
  rb: (name, uses) => `${each(uses, use => `require_relative '${use}'\n`)}def ${name}\n${each(uses, use => `  ${use}()\n`)}end\n`,
  php: (name, uses) => `<?php\n${each(uses, use => `require '${use}.php';\n`)}function ${name}() {\n${each(uses, use => `  ${use}();\n`)}}\n`,
  swift: (name, uses) => `func ${name}() {\n${each(uses, use => `  ${use}()\n`)}}\n`,
  kt: (name, uses) => `fun ${name}() {\n${each(uses, use => `  ${use}()\n`)}}\n`,
  css: (name, uses) => `${each(uses, use => `@import "${use}.css";\n`)}.${name} { background: url(${name}.png) }\n`,
  html: (name, uses) => `<h1>${name}</h1>\n${each(uses, use => `<a href="${use}.html">${use}</a>\n`)}<script>${name}()</script>\n`,
  md: (name, uses) => `# ${name}\n${each(uses, use => `[${use}](${use}.md)\n`)}`,
  json: (name, uses) => `{ "name": "${name}"${each(uses, use => `, "${use}": "./${use}.json"`)} }\n`,
  yaml: (name, uses) => `name: ${name}\n${each(uses, use => `${use}: ./${use}.yaml\n`)}`,
  sh: (name, uses) => `${name}() {\n${each(uses, use => `  . ./${use}.sh\n  ${use}\n`)}  :\n}\n`,
  sql: (name, uses) => `CREATE TABLE ${name} (id INT);\n${each(uses, use => `INSERT INTO ${use} SELECT * FROM ${name};\n`)}`,
  cbl: cobol,
  cpy: name => `       01 ${name}.\n          05 ${name}-ID PIC 9(9).\n`,
  jcl: (name, uses) => `//${name}  JOB\n${each(uses, use => `//S${use} EXEC PGM=${use}\n//P${use} EXEC ${use}\n`)}`,
  prc: (name, uses) => `//${name}  PROC\n${each(uses, use => `//S${use} EXEC PGM=${use}\n`)}`,
  pli: (name, uses) => ` ${name}: PROC OPTIONS(MAIN);\n${each(uses, use => ` %INCLUDE ${use};\n CALL ${use};\n`)} END ${name};\n`,
  asm: (name, uses) => `${name.padEnd(8)} CSECT\n${each(uses, use => `         CALL  ${use}\n         COPY  ${use}\n`)}         END\n`,
  rexx: (name, uses) => `/* REXX */\n${name}:\n${each(uses, use => `CALL ${use}\n`)}RETURN\n`,
  NSP: (name, uses) => `DEFINE DATA LOCAL USING ${name}\nEND-DEFINE\n${each(uses, use => `CALLNAT '${use}'\nPERFORM ${use}\n`)}DEFINE SUBROUTINE ${name}\nEND-SUBROUTINE\nEND\n`,
  rpgle: (name, uses) => `**free\ndcl-proc ${name} export;\n${each(uses, use => `  /copy qsrc,${use}\n  callp ${use}();\n`)}end-proc;\n`,
  clle: (name, uses) => `PGM\n${each(uses, use => `CALL PGM(${use})\n`)}ENDPGM\n`,
  sas: (name, uses) => `%macro ${name};\n${each(uses, use => `%${use};\n%include "${use}.sas";\n`)}%mend ${name};\n`,
  abap: (name, uses) => `REPORT ${name}.\n${each(uses, use => `CALL FUNCTION '${use}'.\nPERFORM ${use}.\nINCLUDE ${use}.\n`)}FORM ${name}.\nENDFORM.\n`,
  pkb: (name, uses) => `CREATE OR REPLACE PACKAGE BODY ${name} AS\nPROCEDURE run IS\nBEGIN\n${each(uses, use => `  ${use}.run;\n`)}END;\nEND;\n/\n`,
  p: (name, uses) => `${each(uses, use => `{${use}.i}\nRUN ${use}.p.\nRUN ${use}.\n`)}PROCEDURE ${name}:\nEND PROCEDURE.\n`,
  '4gl': (name, uses) => `MAIN\n${each(uses, use => `  CALL ${use}()\n`)}END MAIN\nFUNCTION ${name}()\nEND FUNCTION\n`,
  bas: (name, uses) => `Sub ${name}()\n${each(uses, use => `  Call ${use}\n`)}End Sub\n`,
  prg: (name, uses) => `PROCEDURE ${name}\n${each(uses, use => `DO ${use}\n`)}RETURN\n`,
};
