#!/usr/bin/env node
import { randomUUID } from 'node:crypto';

import { DaytonaSandboxProvider } from '../dist/sandbox/daytonaProvider.js';

const missing = [];
if (process.env.CHECKPOINT_SMOKE_LIVE !== 'true') missing.push('CHECKPOINT_SMOKE_LIVE=true');
if (!process.env.DAYTONA_API_KEY) missing.push('DAYTONA_API_KEY');

if (missing.length > 0) {
  console.log(`checkpoint smoke skipped; missing env vars: ${missing.join(', ')}`);
  process.exit(0);
}

const suffix = randomUUID().slice(0, 8);
const tenantId = `smoke-${suffix}`;
const source = `source-${suffix}`;
const target = `resumed-${suffix}`;
const provider = new DaytonaSandboxProvider();

try {
  const sourceContext = { tenantId, sandboxName: source };
  const targetContext = { tenantId, sandboxName: target };
  const started = await provider.start(sourceContext);
  if (started.state !== 'running') throw new Error(`source start failed: ${started.error ?? started.state}`);

  const created = await provider.createCheckpoint(sourceContext, { name: `smoke-${suffix}` });
  if (created.checkpoint.state !== 'ready') throw new Error(`checkpoint not ready: ${created.checkpoint.error ?? created.checkpoint.state}`);

  const resumed = await provider.resumeCheckpoint(sourceContext, { checkpointId: created.checkpoint.id, sandbox: target });
  if (resumed.state !== 'running') throw new Error(`resume failed: ${resumed.error ?? resumed.state}`);

  await provider.destroy(targetContext).catch(() => undefined);
  await provider.destroy(sourceContext).catch(() => undefined);
  console.log(JSON.stringify({ ok: true, source, target, checkpointId: created.checkpoint.id }, null, 2));
} catch (error) {
  await provider.destroy({ tenantId, sandboxName: target }).catch(() => undefined);
  await provider.destroy({ tenantId, sandboxName: source }).catch(() => undefined);
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
