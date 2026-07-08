// tsc compiles only *.ts; static assets (admin panel, signup page) must
// travel to dist/ alongside the compiled server so
// `new URL('./adminUi/...', import.meta.url)` resolves identically under dev
// (tsx, from src/) and production (dist/).
import { cpSync } from 'node:fs';

for (const dir of ['adminUi', 'signupUi']) {
  cpSync(
    new URL(`../src/server/${dir}/`, import.meta.url),
    new URL(`../dist/server/${dir}/`, import.meta.url),
    { recursive: true },
  );
}
