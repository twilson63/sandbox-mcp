#!/usr/bin/env node
import { config } from 'dotenv';

config({ path: '.env', override: true });

const baseUrl = process.env.SMOKE_TEST_BASE_URL
  ?? process.env.SCOUT_APP_URL
  ?? (process.env.SCOUT_SUBDOMAIN ? `https://${process.env.SCOUT_SUBDOMAIN}.scoutos.live` : null)
  ?? (process.env.SCOUTOS_LIVE_SUBDOMAIN ? `https://${process.env.SCOUTOS_LIVE_SUBDOMAIN}.scoutos.live` : null);

if (!baseUrl) {
  console.error('Missing SMOKE_TEST_BASE_URL, SCOUT_APP_URL, SCOUT_SUBDOMAIN, or SCOUTOS_LIVE_SUBDOMAIN');
  process.exit(1);
}

const bearerToken = process.env.SMOKE_TEST_API_KEY
  ?? process.env.SANDBOX_API_KEYS?.split(',').map((value) => value.trim()).filter(Boolean)[0]
  ?? extractFirstJsonKey(process.env.SANDBOX_API_KEYS_JSON);

if (!bearerToken) {
  console.error('Missing SMOKE_TEST_API_KEY, SANDBOX_API_KEYS, or SANDBOX_API_KEYS_JSON');
  process.exit(1);
}

console.log(`Smoke testing ${baseUrl}`);

const health = await fetchJson(`${baseUrl}/health`);
console.log('GET /health ->', health.status, JSON.stringify(health.body));
if (health.status !== 200) {
  fail('Health check failed');
}

if (!health.body || health.body.ok !== true) {
  fail('Health payload did not report ok=true');
}

const authHeaders = {
  Authorization: `Bearer ${bearerToken}`,
  'Content-Type': 'application/json',
};

const sandboxStart = await fetchJson(`${baseUrl}/sandbox/start`, {
  method: 'POST',
  headers: authHeaders,
  body: JSON.stringify({ sandbox: 'smoke-test' }),
});
console.log('POST /sandbox/start ->', sandboxStart.status, JSON.stringify(sandboxStart.body));
if (sandboxStart.status !== 200) {
  fail('Sandbox start failed');
}

if (!sandboxStart.body || typeof sandboxStart.body.provider !== 'string') {
  fail('Sandbox start response was missing expected fields');
}

const sandboxStatus = await fetchJson(`${baseUrl}/sandbox/status?sandbox=smoke-test`, {
  headers: { Authorization: `Bearer ${bearerToken}` },
});
console.log('GET /sandbox/status ->', sandboxStatus.status, JSON.stringify(sandboxStatus.body));
if (sandboxStatus.status !== 200) {
  fail('Authenticated sandbox status check failed');
}

if (!sandboxStatus.body || typeof sandboxStatus.body.provider !== 'string') {
  fail('Sandbox status response was missing expected fields');
}

const listFiles = await fetchJson(`${baseUrl}/sandbox/list-files`, {
  method: 'POST',
  headers: authHeaders,
  body: JSON.stringify({ sandbox: 'smoke-test', path: '.' }),
});
console.log('POST /sandbox/list-files ->', listFiles.status, JSON.stringify(listFiles.body));
if (listFiles.status !== 200) {
  fail('Sandbox file listing failed');
}

if (!listFiles.body || !Array.isArray(listFiles.body.files)) {
  fail('Sandbox file listing response was missing files array');
}

const runCommand = await fetchJson(`${baseUrl}/sandbox/run-command`, {
  method: 'POST',
  headers: authHeaders,
  body: JSON.stringify({ sandbox: 'smoke-test', command: 'pwd' }),
});
console.log('POST /sandbox/run-command ->', runCommand.status, JSON.stringify(runCommand.body));
if (runCommand.status !== 200) {
  fail('Sandbox command execution failed');
}

if (!runCommand.body || typeof runCommand.body.exitCode !== 'number') {
  fail('Sandbox command response was missing exitCode');
}

console.log('Smoke test passed.');

function extractFirstJsonKey(value) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed[0] && typeof parsed[0].key === 'string' && parsed[0].key) {
      return parsed[0].key;
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchJson(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

function fail(message) {
  console.error(`SMOKE TEST FAILED: ${message}`);
  process.exit(1);
}
