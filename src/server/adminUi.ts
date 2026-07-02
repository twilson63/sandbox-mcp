import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';

/**
 * Serves the static admin panel at GET /admin/ui (+ its js/css). The assets
 * contain no secrets and no data — every data-bearing call the panel makes
 * goes to /management/* and /admin/*, which enforce the management bearer —
 * so the static files themselves are intentionally public. The panel is only
 * served when a management key is configured; otherwise 404.
 *
 * Assets are read once, relative to this module: `src/server/adminUi/` under
 * dev (tsx) and `dist/server/adminUi/` in production (copied by
 * scripts/copy-assets.mjs during the build).
 */

const ASSETS: Record<string, { file: string; contentType: string }> = {
  '/admin/ui': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/admin/ui/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/admin/ui/app.js': { file: 'app.js', contentType: 'text/javascript; charset=utf-8' },
  '/admin/ui/style.css': { file: 'style.css', contentType: 'text/css; charset=utf-8' },
};

// No inline script/style anywhere in the panel, so 'self'-only CSP holds
// without unsafe-inline. connect-src 'self' pins API calls to this origin.
const CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export function isAdminUiPath(pathname: string): boolean {
  return pathname === '/admin/ui' || pathname.startsWith('/admin/ui/');
}

export function createAdminUiHandler(options: { enabled: boolean }) {
  const cache = new Map<string, Buffer>();

  function loadAsset(file: string): Buffer | null {
    const cached = cache.get(file);
    if (cached) return cached;
    try {
      const content = readFileSync(new URL(`./adminUi/${file}`, import.meta.url));
      cache.set(file, content);
      return content;
    } catch {
      return null;
    }
  }

  return function handleAdminUiRequest(method: string, pathname: string, response: ServerResponse): void {
    const asset = ASSETS[pathname];
    if (!options.enabled || !asset) {
      response.statusCode = 404;
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      response.statusCode = 405;
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    const content = loadAsset(asset.file);
    if (!content) {
      response.statusCode = 404;
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    response.statusCode = 200;
    response.setHeader('Content-Type', asset.contentType);
    response.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Robots-Tag', 'noindex, nofollow');
    response.setHeader('Cache-Control', 'no-store');
    response.end(method === 'HEAD' ? undefined : content);
  };
}
