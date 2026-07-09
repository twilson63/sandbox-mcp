import type { IncomingMessage } from 'node:http';

export class BadRequestError extends Error {}
export class PayloadTooLargeError extends Error {}

/** Default request-body cap for the data plane and MCP (file pushes are legitimate). */
export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
/** Default request-body cap for the management API (JWKs and slugs are tiny). */
export const DEFAULT_MANAGEMENT_MAX_BODY_BYTES = 256 * 1024;

/** Field-size bounds. Body size is capped separately by readJsonBody. */
export const MAX_PATH_LENGTH = 4096;
export const MAX_NAME_LENGTH = 256;
export const MAX_COMMAND_LENGTH = 64 * 1024;
export const MAX_ARRAY_ENTRIES = 200;
export const MAX_PUSH_FILES = 100;

// ─── Sandbox command env injection (X-Sandbox-Env-* headers) ─────────────────

/**
 * Raise the per-request total-header ceiling (Node default 16 KiB) so the env
 * caps below are actually reachable — otherwise the HTTP parser rejects an
 * oversized header before our validation runs. Wired into createServer.
 */
export const SANDBOX_MAX_HEADER_BYTES = 32 * 1024;
export const MAX_ENV_VARS = 32;
export const MAX_ENV_NAME_LENGTH = 128;
export const MAX_ENV_VALUE_BYTES = 8 * 1024;
export const MAX_ENV_TOTAL_BYTES = 24 * 1024;

const ENV_HEADER_PREFIX = 'x-sandbox-env-';
const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Env var names a client may NOT set — process/interpreter/linker hijack vars
 * and our own infra prefixes. Pure defense-in-depth: the caller already runs
 * arbitrary code in its own tenant-isolated sandbox, and the injected env
 * lands in the remote sandbox process (not this server), so this does not
 * shield the server's own credentials — it just keeps a client from quietly
 * altering how its own command runs. Matched on the normalized uppercase name.
 */
const ENV_BLOCKLIST_EXACT = new Set([
  'PATH', 'HOME', 'SHELL', 'USER', 'LOGNAME', 'PWD', 'OLDPWD', 'IFS', 'ENV',
  'BASH_ENV', 'PROMPT_COMMAND', 'PS1', 'PS2', 'PS4', 'NODE_OPTIONS',
  'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'PERL5LIB', 'PERL5OPT',
  'RUBYOPT', 'RUBYLIB', 'GEM_PATH', 'GEM_HOME',
]);
const ENV_BLOCKLIST_PREFIXES = ['LD_', 'DYLD_', 'DAYTONA_', 'SANDBOX_', 'SMCP_'];

function isBlockedEnvName(name: string): boolean {
  if (ENV_BLOCKLIST_EXACT.has(name)) return true;
  return ENV_BLOCKLIST_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Parse `X-Sandbox-Env-<NAME>: <value>` headers into an env map for a single
 * command execution. Takes `request.rawHeaders` (flat [name, value, …]
 * preserving each occurrence and original case) rather than the merged
 * `request.headers`, so duplicate and case-variant names are detectable
 * instead of silently `", "`-joined into a corrupted secret.
 *
 * The `<NAME>` suffix is uppercased to derive the env var name (env names are
 * conventionally uppercase). Values are used verbatim. Returns undefined when
 * no matching header is present; throws BadRequestError on any violation, with
 * a message that cites the name only — never the value.
 *
 * SECURITY: the returned values are secrets. They must never be logged,
 * persisted, checkpointed, or echoed. See parseSandboxEnvHeaders callers.
 */
export function parseSandboxEnvHeaders(rawHeaders: readonly string[]): Record<string, string> | undefined {
  const entries: Array<[string, string]> = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    entries.push([rawHeaders[i], rawHeaders[i + 1]]);
  }
  return parseSandboxEnvEntries(entries);
}

/**
 * MCP variant: parse `X-Sandbox-Env-*` from a headers RECORD (the shape the
 * MCP transport exposes to tool handlers as `extra.requestInfo.headers`). The
 * record has already been through the web `Headers` API, which lowercases
 * names and `", "`-merges duplicate names — so, unlike the REST rawHeaders
 * path, duplicate/case-variant collisions cannot be detected here (a merged
 * value would carry the join). Every other property (uppercase normalization,
 * blocklist, limits, no-leak) is identical because both share the core below.
 *
 * SECURITY: same as parseSandboxEnvHeaders — the returned values are secrets.
 */
export function parseSandboxEnvHeadersFromRecord(
  headers: Record<string, string | string[] | undefined> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const entries: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value == null) continue;
    entries.push([name, Array.isArray(value) ? value.join(', ') : value]);
  }
  return parseSandboxEnvEntries(entries);
}

/**
 * Shared validation core over `[headerName, value]` entries. `headerName` may
 * be any case; the prefix check is case-insensitive and the `<NAME>` suffix is
 * uppercased. Used by both the REST (rawHeaders) and MCP (record) adapters so
 * the blocklist/limits/normalization are provably identical across planes.
 */
function parseSandboxEnvEntries(entries: ReadonlyArray<readonly [string, string]>): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  let count = 0;
  let totalBytes = 0;

  for (const [headerNameRaw, value] of entries) {
    const headerName = headerNameRaw.toLowerCase();
    if (!headerName.startsWith(ENV_HEADER_PREFIX)) continue;

    const suffix = headerNameRaw.slice(ENV_HEADER_PREFIX.length);

    if (!suffix) {
      throw new BadRequestError('Env header name is empty; use X-Sandbox-Env-<NAME>');
    }
    const name = suffix.toUpperCase();
    if (name.length > MAX_ENV_NAME_LENGTH) {
      throw new BadRequestError(`Env var name exceeds the ${MAX_ENV_NAME_LENGTH}-character limit`);
    }
    if (!ENV_NAME_PATTERN.test(name)) {
      throw new BadRequestError(`Env var name ${name} is invalid; use letters, digits, and underscore (not starting with a digit)`);
    }
    if (isBlockedEnvName(name)) {
      throw new BadRequestError(`Env var ${name} is not allowed`);
    }
    if (Object.prototype.hasOwnProperty.call(env, name)) {
      throw new BadRequestError(`Env var ${name} is set more than once`);
    }
    const valueBytes = Buffer.byteLength(value, 'utf8');
    if (valueBytes > MAX_ENV_VALUE_BYTES) {
      throw new BadRequestError(`Env var ${name} value exceeds the ${MAX_ENV_VALUE_BYTES}-byte limit`);
    }

    count += 1;
    if (count > MAX_ENV_VARS) {
      throw new BadRequestError(`Too many env vars; at most ${MAX_ENV_VARS} are allowed`);
    }
    totalBytes += Buffer.byteLength(name, 'utf8') + valueBytes;
    if (totalBytes > MAX_ENV_TOTAL_BYTES) {
      throw new BadRequestError(`Env vars exceed the ${MAX_ENV_TOTAL_BYTES}-byte total limit`);
    }

    env[name] = value;
  }

  return count > 0 ? env : undefined;
}

/**
 * Read and parse a JSON request body, bounded by `maxBytes`. The declared
 * Content-Length is checked up front, and streamed bytes are counted as they
 * arrive — Content-Length can lie, so both checks are required.
 */
export async function readJsonBody(request: IncomingMessage, options: { maxBytes: number }): Promise<unknown> {
  const { maxBytes } = options;
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PayloadTooLargeError(`Request body exceeds the ${maxBytes}-byte limit`);
  }

  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += buffer.length;
    if (received > maxBytes) {
      // Stop consuming and let the caller answer 413; Node closes the
      // connection after an early response when the request wasn't drained.
      request.pause();
      throw new PayloadTooLargeError(`Request body exceeds the ${maxBytes}-byte limit`);
    }
    chunks.push(buffer);
  }

  if (chunks.length === 0) return undefined;

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;

  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequestError('Request body must be valid JSON');
  }
}

export function resolveMaxBodyBytes(raw: string | undefined, fallback: number): number {
  const value = raw?.trim() ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function requireString(body: unknown, key: string, maxLength = DEFAULT_MAX_BODY_BYTES): string {
  if (!body || typeof body !== 'object' || typeof (body as any)[key] !== 'string' || !(body as any)[key].trim()) {
    throw new BadRequestError(`Request body must include a non-empty string ${key}`);
  }
  const value = (body as any)[key];
  if (value.length > maxLength) {
    throw new BadRequestError(`Request body field ${key} exceeds the ${maxLength}-character limit`);
  }
  return value;
}

export function optionalString(body: unknown, key: string, maxLength = MAX_NAME_LENGTH): string | undefined {
  if (!body || typeof body !== 'object' || (body as any)[key] == null) return undefined;
  const value = (body as any)[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestError(`Request body field ${key} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw new BadRequestError(`Request body field ${key} exceeds the ${maxLength}-character limit`);
  }
  return value.trim();
}

export function optionalPositiveInt(body: unknown, key: string): number | undefined {
  if (!body || typeof body !== 'object' || (body as any)[key] == null) return undefined;
  const value = (body as any)[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new BadRequestError(`Request body field ${key} must be a positive integer`);
  }

  return value;
}

export function optionalEncoding(body: unknown, key: string): 'utf8' | 'base64' | undefined {
  if (!body || typeof body !== 'object' || (body as any)[key] == null) return undefined;
  const value = (body as any)[key];
  if (value !== 'utf8' && value !== 'base64') {
    throw new BadRequestError(`Request body field ${key} must be utf8 or base64`);
  }
  return value;
}

export function requireStringArray(body: unknown, key: string, maxEntries = MAX_ARRAY_ENTRIES): string[] {
  if (!body || typeof body !== 'object' || !Array.isArray((body as any)[key]) || (body as any)[key].length === 0) {
    throw new BadRequestError(`Request body must include a non-empty string array ${key}`);
  }

  const values = (body as any)[key];
  if (values.length > maxEntries) {
    throw new BadRequestError(`Request body field ${key} exceeds the ${maxEntries}-entry limit`);
  }
  if (!values.every((value: unknown) => typeof value === 'string' && value.trim() && value.length <= MAX_PATH_LENGTH)) {
    throw new BadRequestError(`Request body field ${key} must contain only non-empty strings of at most ${MAX_PATH_LENGTH} characters`);
  }
  return values;
}

export function requireFilePushArray(body: unknown, key: string, maxFiles = MAX_PUSH_FILES): Array<{ path: string; content: string; encoding?: 'utf8' | 'base64' }> {
  if (!body || typeof body !== 'object' || !Array.isArray((body as any)[key]) || (body as any)[key].length === 0) {
    throw new BadRequestError(`Request body must include a non-empty file array ${key}`);
  }

  if ((body as any)[key].length > maxFiles) {
    throw new BadRequestError(`Request body field ${key} exceeds the ${maxFiles}-file limit`);
  }

  return (body as any)[key].map((file: unknown) => {
    if (!file || typeof file !== 'object') throw new BadRequestError(`Request body field ${key} must contain file objects`);
    const path = (file as any).path;
    const content = (file as any).content;
    const encoding = (file as any).encoding;
    if (typeof path !== 'string' || !path.trim() || path.length > MAX_PATH_LENGTH) {
      throw new BadRequestError(`Each ${key} item must include a non-empty string path of at most ${MAX_PATH_LENGTH} characters`);
    }
    if (typeof content !== 'string') throw new BadRequestError(`Each ${key} item must include a string content`);
    if (encoding != null && encoding !== 'utf8' && encoding !== 'base64') throw new BadRequestError(`Each ${key} item encoding must be utf8 or base64`);
    return { path, content, encoding };
  });
}
