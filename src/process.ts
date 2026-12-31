import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const children = new Set<ChildProcess>();

export function registerChild(child: ChildProcess): void {
  children.add(child);
  child.once('close', () => children.delete(child));
}

export function terminateChildren(): void {
  for (const child of children) child.kill('SIGKILL');
}

/** The child crashed, or was stopped by a limit (time, output): the same request cut in parts may go through. */
export class ProcessDied extends Error {}

/** Whether a failure of `runProcess` comes from a child that died, not from a refused request or a missing program. */
export function processDied(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) if (cause instanceof ProcessDied) return true;
  return false;
}

export async function runProcess(
  executable: string,
  args: string[],
  cwd: string,
  allowedExitCodes: number[] = [0],
  timeout = 120_000,
  onStderr?: (chunk: string) => void,
  environment: NodeJS.ProcessEnv = process.env,
  maxBuffer = 4 * 1024 * 1024,
  streamStderr = false,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const redact = (value: string) => environment.KIMONO_GIT_TOKEN
    ? value.replaceAll(environment.KIMONO_GIT_TOKEN, '[REDACTED]') : value;
  try {
    if (streamStderr) {
      const result = await streamingProcess(executable, args, cwd, environment, timeout, maxBuffer, allowedExitCodes, onStderr, signal);
      return { ...result, stdout: redact(result.stdout), stderr: redact(result.stderr) };
    }
    const execution = execute(executable, args, {
      cwd, timeout, maxBuffer,
      env: { ...environment, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' },
    });
    registerChild(execution.child);
    if (onStderr) execution.child.stderr?.on('data', (chunk: Buffer) => onStderr(chunk.toString()));
    const result = await execution;
    return { stdout: redact(result.stdout), stderr: redact(result.stderr), exitCode: 0 };
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'number'
      && allowedExitCodes.includes(error.code) && 'stdout' in error && 'stderr' in error
      && typeof error.stdout === 'string' && typeof error.stderr === 'string') {
      return { stdout: redact(error.stdout), stderr: redact(error.stderr), exitCode: error.code };
    }

    throw new Error(`${executable} failed: ${redact(error instanceof Error ? error.message : String(error))}`, { cause: error });
  }
}

function streamingProcess(
  executable: string, args: string[], cwd: string, environment: NodeJS.ProcessEnv,
  timeout: number, maxBuffer: number, allowedExitCodes: number[], onStderr?: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env: {
      ...environment, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true',
    }, stdio: ['ignore', 'pipe', 'pipe'] });
    registerChild(child);
    let stdout = '', stderr = '', bytes = 0;
    let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop(new ProcessDied(`Process timed out after ${timeout} ms`)), timeout);
    timer.unref();
    const aborted = () => stop(new Error('Process cancelled'));
    if (signal?.aborted) aborted(); else signal?.addEventListener('abort', aborted, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBuffer) stop(new ProcessDied('Process stdout exceeded maxBuffer'));
      else stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      // Progress is consumed live; retain only a bounded diagnostic tail.
      stderr = (stderr + chunk).slice(-64 * 1024);
      onStderr?.(chunk);
    });
    child.once('error', error => { failure ??= error; });
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      if (failure) reject(new Error(`${failure.message}\n${stderr}`, { cause: failure }));
      else if (code === null || !allowedExitCodes.includes(code)) {
        // Our programs report a refused request with 1; a signal or another code is a crash.
        reject(new (code === 1 ? Error : ProcessDied)(`Process exited with ${code ?? exitSignal}\n${stderr}`));
      }
      else resolve({ stdout, stderr, exitCode: code });
    });
  });
}
