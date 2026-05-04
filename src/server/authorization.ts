import type { CapabilitySet } from '../management/types.js';

export type Scope = 'read' | 'write' | 'exec' | 'manage';

export class ForbiddenError extends Error {
  readonly statusCode = 403;
  readonly errorCode = 'forbidden';
}

export function requireScopes(grantedScopes: string[], requiredScopes: Scope | Scope[], subject = 'operation'): void {
  const required = Array.isArray(requiredScopes) ? requiredScopes : [requiredScopes];
  const missing = required.filter((scope) => !grantedScopes.includes(scope));
  if (missing.length > 0) {
    throw new ForbiddenError(`Forbidden: missing required scope${missing.length === 1 ? '' : 's'} ${missing.join(', ')} for ${subject}`);
  }
}

export function mergeCapabilities(accountCapabilities: CapabilitySet = {}, keyOverrides: CapabilitySet = {}): CapabilitySet {
  return {
    ...accountCapabilities,
    ...keyOverrides,
  };
}
