import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { debug } from './diagnostics.js';

/**
 * K0b call journal: one JSON line per tool call, for measuring how agents use Kimono. It records what was called and
 * how it went, never what was asked: no query, no path read, no content. Error messages are cut to 200 characters and
 * the strings of the call arguments are masked in them.
 */
export interface CallRecord {
  ts: string;
  tool: string;
  operation?: string;
  mode?: string;
  ms: number;
  bytes: number;
  ok: boolean;
  error?: { code: string; message: string };
  session?: string;
  /** SHA-256 fingerprint of the trusted principal, never the principal itself. */
  principal?: string;
}

export const CALL_LOG_MAX_BYTES = 10 * 1024 * 1024;
/** Files kept: the current journal and two rotated ones (`.1`, `.2`). */
export const CALL_LOG_FILES = 3;
const NAME = /^[\w.:-]{1,64}$/;
/** Enum-like arguments, kept readable in error messages. */
const ENUMS = new Set(['operation', 'mode', 'detail', 'format', 'kind', 'scope', 'usage', 'policy']);

export class CallJournal {
  private queue: Promise<void> = Promise.resolve();
  constructor(readonly file: string, private readonly maxBytes = CALL_LOG_MAX_BYTES, private readonly files = CALL_LOG_FILES) {}

  /** Appends one line; failures never reach the tool call. Returns when the line is written (tests). */
  append(record: CallRecord): Promise<void> {
    const line = `${JSON.stringify(record)}\n`;
    this.queue = this.queue.then(() => this.write(line)).catch((error: unknown) => {
      debug(`Kimono call journal: ${error instanceof Error ? error.message : String(error)}`);
    });
    return this.queue;
  }

  private async write(line: string): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const size = await stat(this.file).then(info => info.size, () => 0);
    if (size > 0 && size + Buffer.byteLength(line) > this.maxBytes) await this.rotate();
    await appendFile(this.file, line, { mode: 0o600 });
  }

  private async rotate(): Promise<void> {
    await rm(`${this.file}.${this.files - 1}`, { force: true });
    for (let index = this.files - 2; index >= 1; index--) {
      await rename(`${this.file}.${index}`, `${this.file}.${index + 1}`).catch(() => undefined);
    }
    await rename(this.file, `${this.file}.1`);
  }
}

const journals = new Map<string, CallJournal>();
/**
 * Journal file from `KIMONO_CALL_LOG` (`off` disables it), else `$KIMONO_STATE_DIR/calls.jsonl`, else `calls.jsonl` in
 * the Kimono cache directory.
 */
export function callJournal(): CallJournal | undefined {
  const configured = process.env.KIMONO_CALL_LOG?.trim();
  if (configured === 'off') return undefined;
  const file = configured || path.join(process.env.KIMONO_STATE_DIR || process.env.KIMONO_CACHE_DIR || path.join(homedir(), '.cache', 'kimono'), 'calls.jsonl');
  let journal = journals.get(file);
  if (!journal) { journal = new CallJournal(file); journals.set(file, journal); }
  return journal;
}

/** Builds the line of one call: argument values are read only for the tool name, operation and mode identifiers. */
export function callRecord(call: {
  tool: string; input: Record<string, unknown>; started: number; bytes: number; error?: unknown; session?: string; principal?: string;
}, fingerprint: (value: string) => string): CallRecord {
  const word = (value: unknown) => typeof value === 'string' && NAME.test(value) ? value : undefined;
  const record: CallRecord = {
    ts: new Date(call.started).toISOString(),
    tool: word(call.tool) ?? 'invalid',
    ms: Math.max(0, Date.now() - call.started),
    bytes: call.bytes,
    ok: call.error === undefined,
  };
  const operation = word(call.input.operation);
  const mode = word(call.input.mode);
  if (operation) record.operation = operation;
  if (mode) record.mode = mode;
  if (call.error !== undefined) record.error = { code: errorCode(call.error), message: maskedMessage(call.error, call.input) };
  if (call.session !== undefined) record.session = call.session;
  if (call.principal !== undefined) record.principal = fingerprint(call.principal);
  return record;
}

function errorCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? (error as { code: unknown }).code : undefined;
  return typeof code === 'string' && NAME.test(code) ? code : 'error';
}

/** Masks every argument string (query, path, content...) and absolute paths, then cuts to 200 characters. */
function maskedMessage(error: unknown, input: Record<string, unknown>): string {
  let message = error instanceof Error ? error.message : String(error);
  const strings: string[] = [];
  const collect = (value: unknown, depth: number) => {
    if (depth > 6) return;
    if (typeof value === 'string') { if (value.length >= 3) strings.push(value); }
    else if (Array.isArray(value)) value.forEach(item => collect(item, depth + 1));
    else if (value && typeof value === 'object') Object.values(value).forEach(item => collect(item, depth + 1));
  };
  for (const [key, value] of Object.entries(input)) if (!ENUMS.has(key)) collect(value, 1);
  for (const value of strings.sort((a, b) => b.length - a.length)) message = message.split(value).join('…');
  // Any token with a path separator, absolute or relative: paths never reach the journal.
  message = message.replace(/[^\s'"`()[\]{},;]*[\\/][^\s'"`()[\]{},;]*/g, '<path>');
  return message.length > 200 ? `${message.slice(0, 199)}…` : message;
}
