import { randomUUID } from 'node:crypto';

import { z } from 'zod';

export const capabilitySchema = z.object({
  maxSandboxes: z.number().int().positive().optional(),
  persistenceAllowed: z.boolean().optional(),
  customImagesAllowed: z.boolean().optional(),
}).passthrough();

export type CapabilitySet = z.infer<typeof capabilitySchema>;

export const accountStatusSchema = z.enum(['active', 'disabled']);
export type AccountStatus = z.infer<typeof accountStatusSchema>;

export const keyStatusSchema = z.enum(['active', 'disabled', 'revoked']);
export type KeyStatus = z.infer<typeof keyStatusSchema>;

export const managedAccountSchema = z.object({
  accountId: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$|^[a-z0-9]$/, 'slug must be lowercase letters, digits, or hyphens'),
  displayName: z.string().min(1),
  status: accountStatusSchema,
  capabilities: capabilitySchema.default({}),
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

export const managedStoreSchema = z.object({
  version: z.literal(1),
  accounts: z.array(managedAccountSchema).default([]),
  keys: z.array(managedApiKeySchema).default([]),
});
export type ManagedStoreFile = z.infer<typeof managedStoreSchema>;

export type CreateManagedAccountInput = {
  slug: string;
  displayName: string;
  capabilities?: CapabilitySet;
  status?: AccountStatus;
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

export function createManagedAccountRecord(input: CreateManagedAccountInput, now = new Date().toISOString()): ManagedAccount {
  return managedAccountSchema.parse({
    accountId: randomUUID(),
    slug: input.slug,
    displayName: input.displayName,
    status: input.status ?? 'active',
    capabilities: input.capabilities ?? {},
    createdAt: now,
    updatedAt: now,
  });
}
