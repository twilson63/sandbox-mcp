import { config } from 'dotenv';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

let loaded = false;

export function loadEnv() {
  if (loaded) return;

  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(process.cwd(), '../.env'),
    resolve(process.cwd(), '../../.env'),
  ];

  for (const path of candidates) {
    if (existsSync(path)) {
      config({ path, override: true });
      loaded = true;
      return;
    }
  }

  config({ override: true });
  loaded = true;
}
