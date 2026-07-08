'use strict';

/*
 * sandbox-mcp self-serve signup.
 *
 * Security invariants (tested by grep in test/signup-ui.test.mjs):
 *  - no HTML string injection: every node is built via el()/textContent
 *  - default mode generates the keypair with WebCrypto in this browser; the
 *    private key is exported into page state for the success screen and is
 *    NEVER sent anywhere (the fetch body contains only the public JWK)
 *  - paste mode accepts a public JWK or SPKI PEM; anything that looks like a
 *    private key is refused client-side too (the server also refuses it)
 *  - no console output; no external URLs (CSP enforces)
 */

(() => {
  const app = document.getElementById('app');

  const state = {
    mode: 'generate', // 'generate' | 'paste'
    canGenerate: window.isSecureContext && !!(window.crypto && window.crypto.subtle),
  };

  // ── DOM helpers (same conventions as the admin panel) ────────────────────

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) {
      if (name === 'class') node.className = value;
      else if (name === 'text') node.textContent = value;
      else if (name.startsWith('on') && typeof value === 'function') node.addEventListener(name.slice(2), value);
      else if (value !== undefined && value !== null) node.setAttribute(name, value);
    }
    for (const child of children) {
      if (child == null) continue;
      node.append(child);
    }
    return node;
  }

  function replace(parent, ...children) {
    parent.replaceChildren(...children.filter(Boolean));
  }

  function copyButton(label, getText) {
    const button = el('button', { type: 'button', text: label });
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(getText());
        button.textContent = 'Copied ✓';
      } catch {
        button.textContent = 'Copy failed — select manually';
      }
      setTimeout(() => {
        button.textContent = label;
      }, 1600);
    });
    return button;
  }

  function slugify(value) {
    return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  }

  const PRIVATE_JWK_FIELDS = ['d', 'p', 'q', 'dp', 'dq', 'qi'];

  function parsePastedKey(raw) {
    const text = raw.trim();
    if (!text) return { error: 'Paste your public key first.' };
    if (text.includes('PRIVATE KEY')) {
      return { error: 'That is a private key — keep it to yourself. Paste only the public half (and generate a fresh pair, since this one touched your clipboard and this page).' };
    }
    if (text.includes('BEGIN PUBLIC KEY')) return { publicKey: text };
    try {
      const jwk = JSON.parse(text);
      for (const field of PRIVATE_JWK_FIELDS) {
        if (field in jwk) {
          return { error: 'That JWK contains private-key material — paste only the public half, and generate a fresh pair.' };
        }
      }
      if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
        return { error: 'Expected an ES256 public JWK: {"kty":"EC","crv":"P-256","x":"…","y":"…"} — or an SPKI PEM.' };
      }
      return { publicKey: jwk };
    } catch {
      return { error: 'That is neither valid JWK JSON nor a PEM public key.' };
    }
  }

  async function generateKeyPair() {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    return {
      publicKey: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y, alg: 'ES256' },
      privateJwk,
    };
  }

  // ── Signup form ───────────────────────────────────────────────────────────

  function renderForm(message) {
    const inviteInput = el('input', { type: 'text', id: 'invite-code', autocomplete: 'off', spellcheck: 'false', placeholder: 'inv_…' });
    const nameInput = el('input', { type: 'text', id: 'display-name', autocomplete: 'off', placeholder: 'Ada Lovelace' });
    const slugInput = el('input', { type: 'text', id: 'slug', autocomplete: 'off', spellcheck: 'false', placeholder: 'ada' });
    let slugTouched = false;
    nameInput.addEventListener('input', () => {
      if (!slugTouched) slugInput.value = slugify(nameInput.value);
    });
    slugInput.addEventListener('input', () => {
      slugTouched = true;
    });

    const pasteArea = el('textarea', {
      id: 'public-key',
      spellcheck: 'false',
      placeholder: '{"kty":"EC","crv":"P-256","x":"…","y":"…"}  or  -----BEGIN PUBLIC KEY-----…',
    });
    const errorLine = el('div', { class: 'field-error', role: 'alert' });
    const submit = el('button', { class: 'primary', type: 'submit', text: state.mode === 'generate' ? 'Generate keys & sign up' : 'Sign up' });

    const modeSwitch = state.canGenerate
      ? el('div', { class: 'mode-switch' },
          el('button', {
            type: 'button',
            class: state.mode === 'generate' ? 'on' : '',
            text: 'Generate keys here',
            onclick: () => { state.mode = 'generate'; renderForm(); },
          }),
          el('button', {
            type: 'button',
            class: state.mode === 'paste' ? 'on' : '',
            text: 'I have my own key',
            onclick: () => { state.mode = 'paste'; renderForm(); },
          }))
      : el('p', { class: 'note', text: 'In-browser key generation needs a secure context (https or localhost) — paste a public key instead.' });

    const keySection = state.mode === 'generate' && state.canGenerate
      ? el('p', { class: 'note', text: 'A fresh ES256 keypair will be generated in this browser when you submit. Your private key stays in this browser — we only ever see the public half. You download the private key on the next screen; it cannot be recovered later.' })
      : el('div', {},
          el('label', { for: 'public-key', text: 'Your ES256 public key (JWK or PEM)' }),
          pasteArea,
          el('p', { class: 'note', text: 'Public key only. If you paste a private key we refuse it and store nothing.' }));

    const form = el(
      'form',
      {
        onsubmit: async (event) => {
          event.preventDefault();
          errorLine.textContent = '';
          const inviteCode = inviteInput.value.trim();
          const displayName = nameInput.value.trim();
          const slug = slugInput.value.trim();
          if (!inviteCode || !displayName || !slug) {
            errorLine.textContent = 'Invite code, name, and slug are all required.';
            return;
          }

          let publicKey;
          let privateJwk = null;
          if (state.mode === 'generate' && state.canGenerate) {
            try {
              const pair = await generateKeyPair();
              publicKey = pair.publicKey;
              privateJwk = pair.privateJwk;
            } catch {
              errorLine.textContent = 'Key generation failed in this browser — switch to "I have my own key".';
              return;
            }
          } else {
            const parsed = parsePastedKey(pasteArea.value);
            if (parsed.error) {
              errorLine.textContent = parsed.error;
              return;
            }
            publicKey = parsed.publicKey;
          }

          submit.disabled = true;
          try {
            const response = await fetch('/signup', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ inviteCode, slug, displayName, publicKey }),
            });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) {
              errorLine.textContent = payload.error || `Signup failed (${response.status}).`;
              submit.disabled = false;
              return;
            }
            renderSuccess(payload, privateJwk);
          } catch {
            errorLine.textContent = 'Could not reach the server. Try again.';
            submit.disabled = false;
          }
        },
      },
      el('label', { for: 'invite-code', text: 'Invite code' }),
      inviteInput,
      el('label', { for: 'display-name', text: 'Display name' }),
      nameInput,
      el('label', { for: 'slug', text: 'Slug (your tenant id — lowercase, digits, hyphens)' }),
      slugInput,
      modeSwitch,
      keySection,
      errorLine,
      el('div', { class: 'form-actions' }, submit),
    );

    replace(
      app,
      el(
        'div',
        { class: 'signup-wrap' },
        message ? el('div', { class: 'banner', role: 'alert', text: message }) : null,
        el('p', { class: 'eyebrow', text: 'invite-only' }),
        el('h1', { text: 'Create your account' }),
        el('p', { class: 'lede', text: 'Redeem your invite, register a public key, and sign your own access tokens. No passwords, no secrets held by the server.' }),
        el('div', { class: 'form-card' }, form),
      ),
    );
    inviteInput.focus();
  }

  // ── Success: private-key handoff + signing recipe ─────────────────────────

  function renderSuccess(payload, privateJwk) {
    const account = payload.account;
    const recipe = (payload.signing && payload.signing[0]) || null;
    const privateText = privateJwk ? JSON.stringify(privateJwk, null, 2) : null;

    const recipeText = recipe
      ? [
          'Sign your JWTs with your PRIVATE key (ES256):',
          '',
          `  header: ${JSON.stringify(recipe.header)}`,
          `  claims: { "iss": "${recipe.claims.iss}", "sub": "${recipe.claims.sub}", "exp": <short-lived> }`,
          '',
          'Then call the API:',
          `  curl -H "Authorization: Bearer <your-jwt>" ${window.location.origin}/sandbox/status`,
          '',
          'MCP client config (Streamable HTTP):',
          '  {',
          `    "url": "${window.location.origin}/mcp",`,
          '    "headers": { "Authorization": "Bearer <your-jwt>" }',
          '  }',
        ].join('\n')
      : '';

    const downloadLink = privateText
      ? el('a', {
          class: 'button-link',
          text: 'Download private key (JWK)',
          download: `${account.slug}-es256-private.jwk.json`,
          href: URL.createObjectURL(new Blob([privateText], { type: 'application/json' })),
        })
      : null;

    replace(
      app,
      el(
        'div',
        { class: 'ticket' },
        el(
          'div',
          { class: 'ticket-head' },
          el('p', { class: 'eyebrow', text: 'account created' }),
          privateText ? el('span', { class: 'stamp', text: 'save your key now' }) : null,
        ),
        el('h1', { text: `Welcome, ${account.displayName}` }),
        el('p', { class: 'muted mono', text: `tenant: ${account.slug} · account: ${account.accountId}` }),
        privateText
          ? el(
              'div',
              {},
              el('p', { class: 'note', text: 'This private key was generated in your browser and never sent anywhere. Save it now — when you leave this page it is gone for good, and the server cannot recover it (it only knows your public key).' }),
              el('div', { class: 'secret-box' }, el('code', { class: 'wrap', text: privateText })),
              el('div', { class: 'form-actions' }, downloadLink, copyButton('Copy private key', () => privateText)),
            )
          : el('p', { class: 'note', text: 'Your public key is registered. Sign JWTs with the private key you already hold.' }),
        recipe ? el('div', { class: 'handoff-block', text: recipeText }) : null,
        recipe ? el('div', { class: 'form-actions' }, copyButton('Copy signing recipe', () => recipeText)) : null,
        el('p', { class: 'ticket-warn' },
          el('strong', { text: 'Tokens are self-signed. ' }),
          el('span', { text: 'Mint short-lived JWTs from your private key whenever you need access — there is no password to reset and no API secret to leak.' })),
      ),
    );
  }

  // ── Boot ─────────────────────────────────────────────────────────────────

  if (!state.canGenerate) state.mode = 'paste';
  renderForm();
})();
