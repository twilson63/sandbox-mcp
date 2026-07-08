import { randomUUID } from 'node:crypto';

import { z } from 'zod';

export const capabilitySchema = z.object({
  maxSandboxes: z.number().int().positive().optional(),
  maxCheckpoints: z.number().int().positive().optional(),
  persistenceAllowed: z.boolean().optional(),
  customImagesAllowed: z.boolean().optional(),
}).passthrough();

export type CapabilitySet = z.infer<typeof capabilitySchema>;

export const accountStatusSchema = z.enum(['active', 'disabled']);
export type AccountStatus = z.infer<typeof accountStatusSchema>;

export const keyStatusSchema = z.enum(['active', 'disabled', 'revoked']);
export type KeyStatus = z.infer<typeof keyStatusSchema>;

/**
 * Provenance stamp for accounts created through the public signup flow (as
 * opposed to operator-provisioned via /admin/clients). Optional so every
 * pre-existing record still parses across all three store backends.
 */
export const accountSignupSchema = z.object({
  inviteId: z.string().min(1),
  redeemedAt: z.string().datetime(),
});
export type AccountSignup = z.infer<typeof accountSignupSchema>;

export const managedAccountSchema = z.object({
  accountId: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$|^[a-z0-9]$/, 'slug must be lowercase letters, digits, or hyphens'),
  displayName: z.string().min(1),
  status: accountStatusSchema,
  capabilities: capabilitySchema.default({}),
  signup: accountSignupSchema.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ManagedAccount = z.infer<typeof managedAccountSchema>;

export const managedApiKeySchema = z.object({
  keyId: z.string().min(1),
  accountId: z.string().min(1),
  name: z.string().min(1),
  keyPrefix: z.string().min(1),
  secretHash: z.string().min(1),
  status: keyStatusSchema,
  scopes: z.array(z.string().min(1)).default(['read', 'write', 'exec']),
  capabilityOverrides: capabilitySchema.default({}),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastUsedAt: z.string().datetime().nullable().default(null),
});
export type ManagedApiKeyRecord = z.infer<typeof managedApiKeySchema>;

// ─── JWT Public Key ──────────────────────────────────────────────────────────

/**
 * JWK subset used for JWT signature verification.
 *
 * Supports ES256 (EC P-256) as the primary curve. RS256 is stored as a JWK
 * object but must be enabled explicitly via a runtime flag if needed later.
 */
export const jwtPublicKeySchema = z.object({
  kty: z.string(),
  crv: z.string().optional(),
  x: z.string().optional(),
  y: z.string().optional(),
  n: z.string().optional(),
  e: z.string().optional(),
  alg: z.enum(['ES256']).default('ES256'),
});
export type JwtPublicKey = z.infer<typeof jwtPublicKeySchema>;

export const jwtKeySchema = z.object({
  keyId: z.string().min(1),
  accountId: z.string().min(1),
  name: z.string().min(1).default('default'),
  publicKey: jwtPublicKeySchema,
  status: keyStatusSchema,
  scopes: z.array(z.string().min(1)).default(['read', 'write', 'exec']),
  capabilityOverrides: capabilitySchema.default({}),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastUsedAt: z.string().datetime().nullable().default(null),
});
export type JwtKeyRecord = z.infer<typeof jwtKeySchema>;

// ─── Invite codes (self-serve signup gating) ─────────────────────────────────

export const inviteStatusSchema = z.enum(['active', 'revoked']);
export type InviteStatus = z.infer<typeof inviteStatusSchema>;

/**
 * An operator-minted invite code. The plaintext (`inv_` + 32 hex) is shown
 * exactly once at creation; only the scrypt hash and a 12-char prefix (for
 * indexed lookup, same pattern as managed API keys) are stored. "Exhausted"
 * is derived (`redemptions >= maxRedemptions`), never a stored status.
 */
export const inviteCodeSchema = z.object({
  inviteId: z.string().min(1),
  codePrefix: z.string().min(1),
  codeHash: z.string().min(1),
  note: z.string().default(''),
  status: inviteStatusSchema,
  maxRedemptions: z.number().int().positive().default(1),
  redemptions: z.number().int().min(0).default(0),
  expiresAt: z.string().datetime().nullable().default(null),
  capabilities: capabilitySchema.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastRedeemedAt: z.string().datetime().nullable().default(null),
});
export type InviteCodeRecord = z.infer<typeof inviteCodeSchema>;

export const managedStoreSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  accounts: z.array(managedAccountSchema).default([]),
  keys: z.array(managedApiKeySchema).default([]),
  jwtKeys: z.array(jwtKeySchema).default([]),
  invites: z.array(inviteCodeSchema).default([]),
});
export type ManagedStoreFile = z.infer<typeof managedStoreSchema>;

export type CreateManagedAccountInput = {
  slug: string;
  displayName: string;
  capabilities?: CapabilitySet;
  status?: AccountStatus;
  signup?: AccountSignup;
};

export type UpdateManagedAccountInput = {
  displayName?: string;
  capabilities?: CapabilitySet;
  status?: AccountStatus;
};

export type CreateManagedApiKeyInput = {
  accountId: string;
  name: string;
  scopes?: string[];
  capabilityOverrides?: CapabilitySet;
  status?: KeyStatus;
  secret?: string;
};

export type UpdateManagedApiKeyInput = {
  name?: string;
  scopes?: string[];
  capabilityOverrides?: CapabilitySet;
  status?: KeyStatus;
  lastUsedAt?: string | null;
};

export type CreatedManagedApiKey = {
  record: ManagedApiKeyRecord;
  plaintextSecret: string;
};

export type CreateManagedJwtKeyInput = {
  accountId: string;
  name?: string;
  publicKey: JwtPublicKey;
  scopes?: string[];
  capabilityOverrides?: CapabilitySet;
  status?: KeyStatus;
};

export type UpdateManagedJwtKeyInput = {
  name?: string;
  publicKey?: JwtPublicKey;
  scopes?: string[];
  capabilityOverrides?: CapabilitySet;
  status?: KeyStatus;
  lastUsedAt?: string | null;
};

export type CreatedManagedJwtKey = {
  record: JwtKeyRecord;
};

export type CreateInviteCodeInput = {
  note?: string;
  maxRedemptions?: number;
  expiresAt?: string | null;
  capabilities?: CapabilitySet;
};

export type UpdateInviteCodeInput = {
  note?: string;
  status?: InviteStatus;
};

export type CreatedInviteCode = {
  record: InviteCodeRecord;
  plaintextCode: string;
};

export type RedeemInviteResult =
  | { redeemed: true; record: InviteCodeRecord }
  | { redeemed: false; reason: 'not_found' | 'revoked' | 'expired' | 'exhausted' };

export function createManagedAccountRecord(input: CreateManagedAccountInput, now = new Date().toISOString()): ManagedAccount {
  return managedAccountSchema.parse({
    accountId: randomUUID(),
    slug: input.slug,
    displayName: input.displayName,
    status: input.status ?? 'active',
    capabilities: input.capabilities ?? {},
    signup: input.signup,
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * Build an invite record from operator input. `codePrefix`/`codeHash` are
 * supplied by the store (which generates the plaintext). `expiresAt` is
 * normalized to full `toISOString()` precision so string comparison of
 * timestamps (used by the atomic consume in the pg store) is chronologically
 * correct — mixed precision ISO strings do not compare lexicographically.
 */
export function createInviteCodeRecord(
  input: CreateInviteCodeInput & { codePrefix: string; codeHash: string },
  now = new Date().toISOString(),
): InviteCodeRecord {
  return inviteCodeSchema.parse({
    inviteId: randomUUID(),
    codePrefix: input.codePrefix,
    codeHash: input.codeHash,
    note: input.note ?? '',
    status: 'active',
    maxRedemptions: input.maxRedemptions ?? 1,
    redemptions: 0,
    expiresAt: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
    capabilities: input.capabilities,
    createdAt: now,
    updatedAt: now,
    lastRedeemedAt: null,
  });
}

export function createManagedJwtKeyRecord(
  input: CreateManagedJwtKeyInput,
  now = new Date().toISOString(),
): JwtKeyRecord {
  return jwtKeySchema.parse({
    keyId: randomUUID(),
    accountId: input.accountId,
    name: input.name ?? 'default',
    publicKey: input.publicKey,
    status: input.status ?? 'active',
    scopes: input.scopes ?? ['read', 'write', 'exec'],
    capabilityOverrides: input.capabilityOverrides ?? {},
    createdAt: now,
    updatedAt: now,
    lastUsedAt: null,
  });
}
