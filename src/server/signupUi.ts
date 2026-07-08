import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';

/**
 * Serves the public signup page at GET /signup (+ its js/css). Same
 * zero-build pattern as the admin panel (src/server/adminUi.ts): assets are
 * secret-free static files, read once relative to this module, served with
 * the same strict security headers. Only served when SIGNUP_ENABLED is on —
 * otherwise the caller falls through to the ordinary 404 path so a disabled
 * deployment is byte-for-byte identical to one without the feature.
 *
 * The page generates the visitor's keypair in the browser (WebCrypto ECDSA
 * P-256); the private key never transits the network. CSP stays 'self'-only —
 * WebCrypto needs no relaxation.
 */

const ASSETS: Record<string, { file: string; contentType: string }> = {
  '/signup': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/signup/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/signup/app.js': { file: 'app.js', contentType: 'text/javascript; charset=utf-8' },
  '/signup/style.css': { file: 'style.css', contentType: 'text/css; charset=utf-8' },
};

const CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export function createSignupUiHandler() {
  const cache = new Map<string, Buffer>();

  function loadAsset(file: string): Buffer | null {
    const cached = cache.get(file);
    if (cached) return cached;
    try {
      const content = readFileSync(new URL(`./signupUi/${file}`, import.meta.url));
      cache.set(file, content);
      return content;
    } catch {
      return null;
    }
  }

  return function handleSignupUiRequest(method: string, pathname: string, response: ServerResponse): void {
    const asset = ASSETS[pathname];
    const content = asset ? loadAsset(asset.file) : null;
    if (!asset || !content) {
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
