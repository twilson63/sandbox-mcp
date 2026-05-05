export class BadRequestError extends Error {}

export function requireString(body: unknown, key: string): string {
  if (!body || typeof body !== 'object' || typeof (body as any)[key] !== 'string' || !(body as any)[key].trim()) {
    throw new BadRequestError(`Request body must include a non-empty string ${key}`);
  }

  return (body as any)[key];
}

export function optionalPositiveInt(body: unknown, key: string): number | undefined {
  if (!body || typeof body !== 'object' || (body as any)[key] == null) return undefined;
  const value = (body as any)[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new BadRequestError(`Request body field ${key} must be a positive integer`);
  }

  return value;
}
