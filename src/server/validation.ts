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
