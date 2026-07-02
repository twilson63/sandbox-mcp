// tsc compiles only *.ts; static admin-panel assets must travel to dist/
// alongside the compiled server so `new URL('./adminUi/...', import.meta.url)`
// resolves identically under dev (tsx, from src/) and production (dist/).
import { cpSync } from 'node:fs';

cpSync(
  new URL('../src/server/adminUi/', import.meta.url),
  new URL('../dist/server/adminUi/', import.meta.url),
  { recursive: true },
);
