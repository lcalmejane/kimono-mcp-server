/**
 * Mainframe, midrange and 4GL languages, by grammar id of `rules/links.json`. The native engine reads them with line
 * rules (`semantic/src/analysis/legacy`). `shared` extensions belong to another grammar too: the content decides.
 */
export interface LegacyLanguage { label: string; extensions: readonly string[]; shared?: readonly string[] }

export const LEGACY_LANGUAGES: Readonly<Record<string, LegacyLanguage>> = {
  cobol: { label: 'COBOL', extensions: ['cob', 'cbl', 'cobol', 'cpy', 'cblle', 'sqlcblle', 'pco', 'sqb'] },
  jcl: { label: 'JCL', extensions: ['jcl', 'jclinc', 'proc'], shared: ['prc'] },
  pli: { label: 'PL/I', extensions: ['pli', 'pl1'] },
  hlasm: { label: 'Mainframe assembler', extensions: ['hlasm', 'mlc', 'bal'], shared: ['asm'] },
  rexx: { label: 'REXX', extensions: ['rexx', 'rex', 'rx', 'exec'] },
  easytrieve: { label: 'Easytrieve', extensions: ['ezt', 'ezy'] },
  bms: { label: 'CICS and IMS screens', extensions: ['bms', 'mfs'] },
  ims: { label: 'IMS databases', extensions: ['dbd', 'psb'] },
  natural: { label: 'Natural', extensions: ['nsp', 'nsn', 'nss', 'nsc', 'nsh', 'nsm', 'nsl', 'nsg', 'nsa', 'nsd', 'nst', 'ns3', 'ns4', 'ns7', 'ns8'] },
  rpg: { label: 'RPG', extensions: ['rpg', 'rpgle', 'sqlrpg', 'sqlrpgle', 'rpgleinc', 'rpg36', 'rpg38'] },
  'ibmi-cl': { label: 'IBM i CL', extensions: ['clp', 'clle', 'clp38'], shared: ['cl'] },
  dds: { label: 'IBM i DDS', extensions: ['pf', 'lf', 'dspf', 'prtf', 'icff'] },
  sas: { label: 'SAS', extensions: ['sas'] },
  'informix-4gl': { label: 'Informix 4GL', extensions: ['4gl', 'per'] },
  'progress-abl': { label: 'Progress 4GL', extensions: ['p', 'w', 'i'], shared: ['cls'] },
  abap: { label: 'ABAP', extensions: ['abap'] },
  plsql: { label: 'PL/SQL', extensions: ['pks', 'pkb', 'pls', 'plsql', 'pck', 'prc', 'fnc', 'trg'] },
  powerbuilder: { label: 'PowerBuilder', extensions: ['sra', 'srw', 'sru', 'srd', 'srm', 'srf', 'srs'] },
  vb6: { label: 'Visual Basic 6', extensions: ['frm', 'vbs'], shared: ['bas', 'cls', 'ctl'] },
  xbase: { label: 'FoxPro and Clipper', extensions: ['prg'] },
};

/** Every extension above, without the dot. */
export const LEGACY_EXTENSIONS: readonly string[] = [...new Set(Object.values(LEGACY_LANGUAGES)
  .flatMap(language => [...language.extensions, ...language.shared ?? []]))].sort();

const legacyExtensions = new Set(LEGACY_EXTENSIONS);

/**
 * The signature of a symbol when it decides what a call from another file reaches: a legacy one (a JCL job or a
 * procedure, an ABAP function module), or a `static` C function. The others are left out of what files know of each other.
 */
export function decisiveSignature(file: string, signature: string | undefined): string | undefined {
  if (!signature) return undefined;
  return legacyExtensions.has(file.slice(file.lastIndexOf('.') + 1).toLowerCase()) || signature.startsWith('static ') ? signature : undefined;
}
