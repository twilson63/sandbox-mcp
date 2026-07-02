import { config } from 'dotenv';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

let loaded = false;

export function loadEnv() {
  if (loaded) return;
  loaded = true;

  // Only the cwd .env is considered, and real environment variables always
  // win over .env values — a deployed service must never have its injected
  // env overridden by a stray dotfile.
  const path = resolve(process.cwd(), '.env');
  if (existsSync(path)) {
    config({ path, override: false });
  }
}
