export type SnapshotConfig = {
  allowedSnapshots: string[];
  defaultSnapshot?: string;
};

export function parseSnapshotConfig(env: Record<string, string | undefined> = process.env): SnapshotConfig {
  const allowedRaw = env.SANDBOX_ALLOWED_SNAPSHOTS?.trim();
  const defaultSnapshot = normalizeSnapshotName(env.SANDBOX_DEFAULT_SNAPSHOT, 'SANDBOX_DEFAULT_SNAPSHOT');
  const allowedSnapshots = allowedRaw ? parseAllowedSnapshots(allowedRaw) : [];

  if (defaultSnapshot && allowedSnapshots.length > 0 && !allowedSnapshots.includes(defaultSnapshot)) {
    throw new Error('SANDBOX_DEFAULT_SNAPSHOT must be included in SANDBOX_ALLOWED_SNAPSHOTS');
  }

  return {
    allowedSnapshots: allowedSnapshots.length > 0 ? allowedSnapshots : defaultSnapshot ? [defaultSnapshot] : [],
    ...(defaultSnapshot ? { defaultSnapshot } : {}),
  };
}

function parseAllowedSnapshots(value: string): string[] {
  const seen = new Set<string>();
  const snapshots: string[] = [];

  for (const rawEntry of value.split(',')) {
    const snapshot = normalizeSnapshotName(rawEntry, 'SANDBOX_ALLOWED_SNAPSHOTS');
    if (!snapshot) {
      throw new Error('SANDBOX_ALLOWED_SNAPSHOTS must contain only non-empty snapshot names');
    }
    if (seen.has(snapshot)) {
      throw new Error(`SANDBOX_ALLOWED_SNAPSHOTS contains duplicate snapshot: ${snapshot}`);
    }
    seen.add(snapshot);
    snapshots.push(snapshot);
  }

  return snapshots;
}

function normalizeSnapshotName(value: string | undefined, field: string): string | undefined {
  if (value == null) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/\s/.test(trimmed)) {
    throw new Error(`${field} snapshot names must not contain whitespace`);
  }
  return trimmed;
}
