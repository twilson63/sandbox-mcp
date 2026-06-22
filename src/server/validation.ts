export class BadRequestError extends Error {}

export function requireString(body: unknown, key: string): string {
  if (!body || typeof body !== 'object' || typeof (body as any)[key] !== 'string' || !(body as any)[key].trim()) {
    throw new BadRequestError(`Request body must include a non-empty string ${key}`);
  }

  return (body as any)[key];
}

export function optionalString(body: unknown, key: string): string | undefined {
  if (!body || typeof body !== 'object' || (body as any)[key] == null) return undefined;
  const value = (body as any)[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestError(`Request body field ${key} must be a non-empty string`);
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

export function requireStringArray(body: unknown, key: string): string[] {
  if (!body || typeof body !== 'object' || !Array.isArray((body as any)[key]) || (body as any)[key].length === 0) {
    throw new BadRequestError(`Request body must include a non-empty string array ${key}`);
  }

  const values = (body as any)[key];
  if (!values.every((value: unknown) => typeof value === 'string' && value.trim())) {
    throw new BadRequestError(`Request body field ${key} must contain only non-empty strings`);
  }
  return values;
}

export function requireFilePushArray(body: unknown, key: string): Array<{ path: string; content: string; encoding?: 'utf8' | 'base64' }> {
  if (!body || typeof body !== 'object' || !Array.isArray((body as any)[key]) || (body as any)[key].length === 0) {
    throw new BadRequestError(`Request body must include a non-empty file array ${key}`);
  }

  return (body as any)[key].map((file: unknown) => {
    if (!file || typeof file !== 'object') throw new BadRequestError(`Request body field ${key} must contain file objects`);
    const path = (file as any).path;
    const content = (file as any).content;
    const encoding = (file as any).encoding;
    if (typeof path !== 'string' || !path.trim()) throw new BadRequestError(`Each ${key} item must include a non-empty string path`);
    if (typeof content !== 'string') throw new BadRequestError(`Each ${key} item must include a string content`);
    if (encoding != null && encoding !== 'utf8' && encoding !== 'base64') throw new BadRequestError(`Each ${key} item encoding must be utf8 or base64`);
    return { path, content, encoding };
  });
}
