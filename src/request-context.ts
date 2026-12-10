import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { currentPrincipal } from './principal.js';

/**
 * Per-request context set by the HTTP transport (K0b, bound sessions). Same model as `x-kimono-principal`:
 * - `connection`: fingerprint of the bearer token, the owner of a work session when no principal is given (local mode);
 * - `workSession`: label of the work session the request is bound to (`x-kimono-work-session`);
 * - `tools`: tool profile requested by the client (`x-kimono-tools`), which can only restrict the server profile.
 */
export interface RequestContext {
  connection?: string;
  workSession?: string;
  tools?: ToolProfile;
}
export type ToolProfile = 'agent' | 'full';

const contexts = new AsyncLocalStorage<RequestContext>();
const LABEL = /^[\w.:-]{1,128}$/;

export function withRequestContext<T>(context: RequestContext, action: () => T): T {
  return contexts.run(context, action);
}
export function currentRequestContext(): RequestContext {
  return contexts.getStore() ?? {};
}

/** `x-kimono-work-session`: a work session label (`begin` with `session` and `workRoot`); invalid values are refused. */
export function parseWorkSessionHeader(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !LABEL.test(value)) throw new Error('Invalid work session header');
  return value;
}

/** `x-kimono-tools`: `agent` or `full`. */
export function parseToolsHeader(value: unknown): ToolProfile | undefined {
  if (value === undefined) return undefined;
  if (value !== 'agent' && value !== 'full') throw new Error('Invalid tools header');
  return value;
}

/** Server profile (`KIMONO_TOOLS`, default full), restricted by the request header: a client never widens it. */
export function toolProfile(): ToolProfile {
  const configured = process.env.KIMONO_TOOLS || 'full';
  if (configured !== 'agent' && configured !== 'full') throw new Error('KIMONO_TOOLS must be agent or full');
  return configured === 'agent' || currentRequestContext().tools === 'agent' ? 'agent' : 'full';
}

/** Short, non-reversible fingerprint (call journal, connection identity). */
export function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/**
 * Identity that owns a work session (D-13): the trusted principal, else the connection token fingerprint; undefined
 * in-process and on stdio, where one client owns the server.
 */
export function currentIdentity(): string | undefined {
  const principal = currentPrincipal();
  if (principal !== undefined) return `principal:${principal}`;
  const connection = currentRequestContext().connection;
  return connection === undefined ? undefined : `connection:${connection}`;
}

/** Refusal of a work session that belongs to another principal (HTTP 403 at the transport, `forbidden` in tools). */
export class ForbiddenError extends Error {
  readonly code = 'forbidden';
  readonly status = 403;
  constructor(message: string) {
    super(`403 Forbidden: ${message}`);
    this.name = 'ForbiddenError';
  }
}
