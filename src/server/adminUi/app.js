'use strict';

/*
 * sandbox-mcp control plane panel.
 *
 * Security invariants (tested by grep in test/admin-ui.test.mjs):
 *  - no HTML string injection: every node is built via el()/textContent, so
 *    attacker-influenceable strings (slugs, names, API errors) never parse
 *    as markup
 *  - the management key lives in module state; sessionStorage only when the
 *    operator opts in; any 401 wipes both and returns to the unlock view
 *  - plaintext secrets exist only in the one-time handoff view's DOM and
 *    are dropped from state the moment the operator leaves it
 *  - no console output of response bodies; no external URLs (CSP enforces)
 */

(() => {
  const STORAGE_KEY = 'sandbox-mcp-management-key';
  const SCOPES = ['read', 'write', 'exec'];

  const state = {
    key: sessionStorage.getItem(STORAGE_KEY) || null,
    remember: !!sessionStorage.getItem(STORAGE_KEY),
    accounts: [],
    banner: null,
    view: { name: 'boot' },
  };

  const app = document.getElementById('app');
  const barState = document.getElementById('bar-state');

  // ── DOM helpers ──────────────────────────────────────────────────────────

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

  function fmtDate(iso) {
    if (!iso) return '—';
    return iso.slice(0, 10);
  }

  // ── API ──────────────────────────────────────────────────────────────────

  async function api(path, { method = 'GET', body } = {}) {
    const response = await fetch(path, {
      method,
      headers: {
        Authorization: `Bearer ${state.key}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401) {
      lock('The management key was rejected. Unlock again to continue.');
      throw new Error('unauthorized');
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload.error || `Request failed (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  // ── Session ──────────────────────────────────────────────────────────────

  function lock(message) {
    state.key = null;
    sessionStorage.removeItem(STORAGE_KEY);
    state.accounts = [];
    state.banner = message || null;
    setView({ name: 'unlock' });
  }

  function setView(view, banner) {
    state.view = view;
    if (banner !== undefined) state.banner = banner;
    render();
  }

  // ── Views ────────────────────────────────────────────────────────────────

  function render() {
    renderBar();
    const view = state.view;
    if (view.name === 'unlock' || view.name === 'boot') return renderUnlock();
    if (view.name === 'accounts') return renderAccounts();
    if (view.name === 'detail') return renderDetail(view);
    if (view.name === 'wizard') return renderWizard(view);
    if (view.name === 'handoff') return renderHandoff(view);
    if (view.name === 'invites') return renderInvites(view);
    if (view.name === 'invite-new') return renderInviteNew();
    if (view.name === 'invite-handoff') return renderInviteHandoff(view);
  }

  function renderBar() {
    if (!state.key) {
      replace(barState, el('span', { text: 'locked' }));
      return;
    }
    replace(
      barState,
      el('span', { text: 'unlocked' }),
      el('button', { class: 'ghost', text: 'Lock', onclick: () => lock() }),
    );
  }

  function banner() {
    if (!state.banner) return null;
    const isInfo = state.banner.startsWith('✓');
    return el('div', { class: isInfo ? 'banner info' : 'banner', role: 'alert', text: state.banner });
  }

  function renderUnlock() {
    const keyInput = el('input', {
      type: 'password',
      autocomplete: 'off',
      id: 'mgmt-key',
      spellcheck: 'false',
      'aria-label': 'Management key',
    });
    const rememberBox = el('input', { type: 'checkbox' });
    const errorLine = el('div', { class: 'field-error' });
    const submit = el('button', { class: 'primary', type: 'submit', text: 'Unlock' });

    const form = el(
      'form',
      {
        onsubmit: async (event) => {
          event.preventDefault();
          const key = keyInput.value.trim();
          if (!key) return;
          submit.disabled = true;
          errorLine.textContent = '';
          state.key = key;
          try {
            const payload = await api('/management/accounts');
            state.accounts = payload.accounts || [];
            if (rememberBox.checked) sessionStorage.setItem(STORAGE_KEY, key);
            setView({ name: 'accounts' }, null);
          } catch (error) {
            if (error.message !== 'unauthorized') {
              state.key = null;
              errorLine.textContent = error.status === 503
                ? 'The management store is not configured on this server.'
                : error.message;
            } else {
              errorLine.textContent = 'That key was rejected.';
            }
            submit.disabled = false;
          }
        },
      },
      el('label', { for: 'mgmt-key', text: 'Management key' }),
      keyInput,
      errorLine,
      el('label', { class: 'check' }, rememberBox, el('span', { text: 'Remember for this tab' })),
      el('div', { class: 'form-actions' }, submit),
    );

    replace(
      app,
      el(
        'div',
        { class: 'unlock-wrap' },
        banner(),
        el('p', { class: 'eyebrow', text: 'control plane' }),
        el('h1', { text: 'Unlock' }),
        el('div', { class: 'form-card' }, form),
        el('p', { class: 'unlock-note', text: 'The key stays in this tab’s memory unless you choose to remember it for the tab. Locking clears both. Issued secrets are shown exactly once and never stored by the server.' }),
      ),
    );
    keyInput.focus();
  }

  async function openAccounts(message) {
    try {
      const payload = await api('/management/accounts');
      state.accounts = payload.accounts || [];
      setView({ name: 'accounts' }, message ?? null);
    } catch (error) {
      if (error.message !== 'unauthorized') setView({ name: 'accounts' }, error.message);
    }
  }

  function renderAccounts() {
    const head = el(
      'div',
      { class: 'view-head' },
      el('div', {},
        el('p', { class: 'eyebrow', text: 'accounts' }),
        el('h1', { text: 'Tenant accounts' })),
      el('div', { class: 'row-actions' },
        el('button', { class: 'ghost', text: 'Invites', onclick: () => openInvites() }),
        el('button', { class: 'primary', text: 'New client', onclick: () => setView({ name: 'wizard', step: 1, draft: {} }, null) })),
    );

    if (state.accounts.length === 0) {
      replace(app, banner(), head, el(
        'div',
        { class: 'empty' },
        el('p', { text: 'No tenant accounts yet. Create the first client to issue a credential.' }),
        el('button', { class: 'primary', text: 'New client', onclick: () => setView({ name: 'wizard', step: 1, draft: {} }, null) }),
      ));
      return;
    }

    const rows = state.accounts.map((account) =>
      el(
        'tr',
        {
          class: 'row-link',
          tabindex: '0',
          role: 'link',
          'aria-label': `Open ${account.displayName}`,
          onclick: () => openDetail(account.accountId),
          onkeydown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              openDetail(account.accountId);
            }
          },
        },
        el('td', { class: 'mono', text: account.slug }),
        el('td', { text: account.displayName }),
        el('td', {}, statusBadge(account.status), account.signup ? el('span', { class: 'badge signup', text: 'self-signup' }) : null),
        el('td', { class: 'mono', text: capabilitySummary(account.capabilities) }),
        el('td', { class: 'num', text: fmtDate(account.createdAt) }),
      ),
    );

    replace(app, banner(), head, el(
      'table',
      {},
      el('thead', {}, el('tr', {},
        el('th', { text: 'slug' }),
        el('th', { text: 'name' }),
        el('th', { text: 'status' }),
        el('th', { text: 'capabilities' }),
        el('th', { text: 'created' }))),
      el('tbody', {}, ...rows),
    ));
  }

  function statusBadge(status) {
    return el('span', { class: `badge ${status}`, text: status });
  }

  function capabilitySummary(capabilities = {}) {
    const parts = [];
    if (capabilities.maxSandboxes) parts.push(`sbx≤${capabilities.maxSandboxes}`);
    if (capabilities.maxCheckpoints) parts.push(`ckpt≤${capabilities.maxCheckpoints}`);
    if (capabilities.persistenceAllowed) parts.push('persist');
    if (capabilities.customImagesAllowed) parts.push('images');
    return parts.length ? parts.join(' ') : '—';
  }

  async function openDetail(accountId, message) {
    try {
      const [account, keys, jwtKeys] = await Promise.all([
        api(`/management/accounts/${accountId}`),
        api(`/management/accounts/${accountId}/keys`),
        api(`/management/accounts/${accountId}/jwt-keys`),
      ]);
      setView({ name: 'detail', account, keys: keys.keys || [], jwtKeys: jwtKeys.jwtKeys || [] }, message ?? null);
    } catch (error) {
      if (error.message !== 'unauthorized') openAccounts(error.message);
    }
  }

  function renderDetail(view) {
    const { account, keys, jwtKeys } = view;
    const accountId = account.accountId;

    const toggleStatus = async () => {
      const status = account.status === 'active' ? 'disabled' : 'active';
      try {
        await api(`/management/accounts/${accountId}`, { method: 'PATCH', body: { status } });
        openDetail(accountId, `✓ Account ${status === 'active' ? 'enabled' : 'disabled'}.`);
      } catch (error) {
        if (error.message !== 'unauthorized') openDetail(accountId, error.message);
      }
    };

    const removeAccount = async () => {
      const hasCredentials = keys.length > 0 || jwtKeys.length > 0;
      const prompt = hasCredentials
        ? `Delete ${account.slug} and its ${keys.length} API key(s) and ${jwtKeys.length} JWT key(s)? Existing credentials stop working immediately.`
        : `Delete ${account.slug}?`;
      if (!window.confirm(prompt)) return;
      try {
        await api(`/management/accounts/${accountId}${hasCredentials ? '?cascade=true' : ''}`, { method: 'DELETE' });
        openAccounts(`✓ Deleted ${account.slug}.`);
      } catch (error) {
        if (error.message !== 'unauthorized') openDetail(accountId, error.message);
      }
    };

    const keyRows = keys.map((key) =>
      el(
        'tr',
        {},
        el('td', { text: key.name }),
        el('td', { class: 'mono', text: `${key.keyPrefix}…` }),
        el('td', {}, statusBadge(key.status)),
        el('td', { class: 'mono', text: (key.scopes || []).join(' ') }),
        el('td', { class: 'num', text: fmtDate(key.lastUsedAt) }),
        el('td', {}, el(
          'div',
          { class: 'row-actions' },
          el('button', {
            text: 'Rotate',
            onclick: async () => {
              if (!window.confirm(`Rotate ${key.name}? The current secret stops working immediately.`)) return;
              try {
                const rotated = await api(`/management/keys/${key.keyId}/rotate`, { method: 'POST' });
                setView({ name: 'handoff', account, record: rotated, secret: rotated.plaintextSecret, mode: 'rotated' }, null);
              } catch (error) {
                if (error.message !== 'unauthorized') openDetail(accountId, error.message);
              }
            },
          }),
          el('button', {
            text: key.status === 'active' ? 'Disable' : 'Enable',
            onclick: async () => {
              try {
                await api(`/management/keys/${key.keyId}/${key.status === 'active' ? 'disable' : 'enable'}`, { method: 'POST' });
                openDetail(accountId, `✓ Key ${key.name} ${key.status === 'active' ? 'disabled' : 'enabled'}.`);
              } catch (error) {
                if (error.message !== 'unauthorized') openDetail(accountId, error.message);
              }
            },
          }),
          el('button', {
            class: 'danger',
            text: 'Delete',
            onclick: async () => {
              if (!window.confirm(`Delete key ${key.name}? This cannot be undone.`)) return;
              try {
                await api(`/management/keys/${key.keyId}`, { method: 'DELETE' });
                openDetail(accountId, `✓ Key ${key.name} deleted.`);
              } catch (error) {
                if (error.message !== 'unauthorized') openDetail(accountId, error.message);
              }
            },
          }),
        )),
      ),
    );

    const jwtRows = jwtKeys.map((key) =>
      el(
        'tr',
        {},
        el('td', { text: key.name }),
        el('td', { class: 'mono', text: key.keyId.slice(0, 8) + '…' }),
        el('td', {}, statusBadge(key.status)),
        el('td', { class: 'mono', text: (key.scopes || []).join(' ') }),
        el('td', {}, el(
          'div',
          { class: 'row-actions' },
          el('button', {
            text: key.status === 'active' ? 'Disable' : 'Enable',
            onclick: async () => {
              try {
                await api(`/management/jwt-keys/${key.keyId}/${key.status === 'active' ? 'disable' : 'enable'}`, { method: 'POST' });
                openDetail(accountId, `✓ JWT key ${key.name} ${key.status === 'active' ? 'disabled' : 'enabled'}.`);
              } catch (error) {
                if (error.message !== 'unauthorized') openDetail(accountId, error.message);
              }
            },
          }),
          el('button', {
            class: 'danger',
            text: 'Delete',
            onclick: async () => {
              if (!window.confirm(`Delete JWT key ${key.name}?`)) return;
              try {
                await api(`/management/jwt-keys/${key.keyId}`, { method: 'DELETE' });
                openDetail(accountId, `✓ JWT key ${key.name} deleted.`);
              } catch (error) {
                if (error.message !== 'unauthorized') openDetail(accountId, error.message);
              }
            },
          }),
        )),
      ),
    );

    replace(
      app,
      banner(),
      el('button', { class: 'ghost', text: '← Accounts', onclick: () => openAccounts() }),
      el(
        'div',
        { class: 'detail-head' },
        el('h1', { text: account.displayName }),
        el('span', { class: 'slug', text: account.slug }),
        statusBadge(account.status),
      ),
      el('p', { class: 'detail-meta', text: `created ${fmtDate(account.createdAt)} · caps ${capabilitySummary(account.capabilities)} · ${account.accountId}${account.signup ? ` · self-signup via invite ${account.signup.inviteId.slice(0, 8)}… on ${fmtDate(account.signup.redeemedAt)}` : ''}` }),
      el(
        'div',
        { class: 'form-actions' },
        el('button', { text: account.status === 'active' ? 'Disable account' : 'Enable account', onclick: toggleStatus }),
        el('button', { class: 'danger', text: 'Delete account', onclick: removeAccount }),
      ),
      el(
        'div',
        { class: 'section-head' },
        el('h2', { text: 'API keys' }),
        el('button', { class: 'primary', text: 'Issue key', onclick: () => renderIssueKeyForm(view) }),
      ),
      keys.length
        ? el('table', {},
            el('thead', {}, el('tr', {},
              el('th', { text: 'name' }), el('th', { text: 'prefix' }), el('th', { text: 'status' }),
              el('th', { text: 'scopes' }), el('th', { text: 'last used' }), el('th', { text: '' }))),
            el('tbody', {}, ...keyRows))
        : el('div', { class: 'empty' }, el('p', { text: 'No API keys yet. Issue one to hand this tenant a credential.' })),
      el(
        'div',
        { class: 'section-head' },
        el('h2', { text: 'JWT signing keys' }),
        el('button', { text: 'Register public key', onclick: () => renderRegisterJwkForm(view) }),
      ),
      jwtKeys.length
        ? el('table', {},
            el('thead', {}, el('tr', {},
              el('th', { text: 'name' }), el('th', { text: 'key id' }), el('th', { text: 'status' }),
              el('th', { text: 'scopes' }), el('th', { text: '' }))),
            el('tbody', {}, ...jwtRows))
        : el('div', { class: 'empty' }, el('p', { text: 'No JWT keys. Register a client’s ES256 public key to let it self-sign short-lived tokens.' })),
    );
  }

  function scopeChecks(defaults = SCOPES) {
    const boxes = SCOPES.map((scope) => {
      const box = el('input', { type: 'checkbox' });
      box.checked = defaults.includes(scope);
      return { scope, box };
    });
    const wrap = el('div', {}, ...boxes.map(({ scope, box }) =>
      el('label', { class: 'check' }, box, el('span', { class: 'mono', text: scope }))));
    return { wrap, selected: () => boxes.filter(({ box }) => box.checked).map(({ scope }) => scope) };
  }

  function renderIssueKeyForm(detailView) {
    const { account } = detailView;
    const nameInput = el('input', { type: 'text', id: 'key-name', value: 'default', autocomplete: 'off' });
    const scopes = scopeChecks();
    const errorLine = el('div', { class: 'field-error' });

    replace(
      app,
      el('button', { class: 'ghost', text: '← Back', onclick: () => openDetail(account.accountId) }),
      el('p', { class: 'eyebrow', text: account.slug }),
      el('h1', { text: 'Issue API key' }),
      el(
        'div',
        { class: 'form-card' },
        el(
          'form',
          {
            onsubmit: async (event) => {
              event.preventDefault();
              errorLine.textContent = '';
              const selected = scopes.selected();
              if (!selected.length) {
                errorLine.textContent = 'Select at least one scope.';
                return;
              }
              try {
                const created = await api(`/management/accounts/${account.accountId}/keys`, {
                  method: 'POST',
                  body: { name: nameInput.value.trim() || 'default', scopes: selected },
                });
                setView({ name: 'handoff', account, record: created, secret: created.plaintextSecret, mode: 'created' }, null);
              } catch (error) {
                if (error.message !== 'unauthorized') errorLine.textContent = error.message;
              }
            },
          },
          el('label', { for: 'key-name', text: 'Key name' }),
          nameInput,
          el('label', { text: 'Scopes' }),
          scopes.wrap,
          errorLine,
          el('div', { class: 'form-actions' },
            el('button', { class: 'primary', type: 'submit', text: 'Issue key' }),
            el('button', { class: 'ghost', type: 'button', text: 'Cancel', onclick: () => openDetail(account.accountId) })),
        ),
      ),
    );
    nameInput.focus();
  }

  function renderRegisterJwkForm(detailView) {
    const { account } = detailView;
    const nameInput = el('input', { type: 'text', id: 'jwk-name', value: 'default', autocomplete: 'off' });
    const jwkInput = el('textarea', { id: 'jwk-json', placeholder: '{"kty":"EC","crv":"P-256","x":"...","y":"..."}', spellcheck: 'false' });
    const scopes = scopeChecks();
    const errorLine = el('div', { class: 'field-error' });

    replace(
      app,
      el('button', { class: 'ghost', text: '← Back', onclick: () => openDetail(account.accountId) }),
      el('p', { class: 'eyebrow', text: account.slug }),
      el('h1', { text: 'Register JWT public key' }),
      el(
        'div',
        { class: 'form-card' },
        el(
          'form',
          {
            onsubmit: async (event) => {
              event.preventDefault();
              errorLine.textContent = '';
              let jwk;
              try {
                jwk = JSON.parse(jwkInput.value);
              } catch {
                errorLine.textContent = 'That is not valid JSON.';
                return;
              }
              if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
                errorLine.textContent = 'Expected an ES256 public JWK: {"kty":"EC","crv":"P-256","x":"...","y":"..."}.';
                return;
              }
              try {
                await api(`/management/accounts/${account.accountId}/jwt-keys`, {
                  method: 'POST',
                  body: { name: nameInput.value.trim() || 'default', publicKey: jwk, scopes: scopes.selected() },
                });
                openDetail(account.accountId, '✓ JWT public key registered. The client signs its own tokens; nothing else to hand off.');
              } catch (error) {
                if (error.message !== 'unauthorized') errorLine.textContent = error.message;
              }
            },
          },
          el('label', { for: 'jwk-name', text: 'Key name' }),
          nameInput,
          el('label', { for: 'jwk-json', text: 'ES256 public JWK (paste from the client)' }),
          jwkInput,
          el('label', { text: 'Scopes the tokens may claim' }),
          scopes.wrap,
          errorLine,
          el('div', { class: 'form-actions' },
            el('button', { class: 'primary', type: 'submit', text: 'Register key' }),
            el('button', { class: 'ghost', type: 'button', text: 'Cancel', onclick: () => openDetail(account.accountId) })),
        ),
      ),
    );
    nameInput.focus();
  }

  // ── Invites (self-serve signup gating) ───────────────────────────────────

  function inviteState(invite) {
    if (invite.status === 'revoked') return 'revoked';
    if (invite.expiresAt && invite.expiresAt <= new Date().toISOString()) return 'expired';
    if (invite.redemptions >= invite.maxRedemptions) return 'exhausted';
    return 'active';
  }

  async function openInvites(message) {
    try {
      const payload = await api('/admin/invites');
      setView({ name: 'invites', invites: payload.invites || [] }, message ?? null);
    } catch (error) {
      if (error.message !== 'unauthorized') openAccounts(error.message);
    }
  }

  function renderInvites(view) {
    const head = el(
      'div',
      { class: 'view-head' },
      el('div', {},
        el('p', { class: 'eyebrow', text: 'invites' }),
        el('h1', { text: 'Invite codes' })),
      el('div', { class: 'row-actions' },
        el('button', { class: 'ghost', text: '← Accounts', onclick: () => openAccounts() }),
        el('button', { class: 'primary', text: 'Mint invite', onclick: () => setView({ name: 'invite-new' }, null) })),
    );

    if (view.invites.length === 0) {
      replace(app, banner(), head, el(
        'div',
        { class: 'empty' },
        el('p', { text: 'No invites yet. An invite code lets one person (or a few, if you allow multiple redemptions) sign themselves up at /signup and register their own public key — no operator handoff of secrets.' }),
        el('button', { class: 'primary', text: 'Mint the first invite', onclick: () => setView({ name: 'invite-new' }, null) }),
      ));
      return;
    }

    const rows = view.invites.map((invite) => {
      const derived = inviteState(invite);
      return el(
        'tr',
        {},
        el('td', { text: invite.note || '—' }),
        el('td', { class: 'mono', text: `${invite.codePrefix}…` }),
        el('td', {}, el('span', { class: `badge ${derived}`, text: derived })),
        el('td', { class: 'num mono', text: `${invite.redemptions}/${invite.maxRedemptions}` }),
        el('td', { class: 'num', text: invite.expiresAt ? fmtDate(invite.expiresAt) : '—' }),
        el('td', { class: 'num', text: fmtDate(invite.createdAt) }),
        el('td', {}, el(
          'div',
          { class: 'row-actions' },
          derived === 'active'
            ? el('button', {
                text: 'Revoke',
                onclick: async () => {
                  if (!window.confirm(`Revoke invite "${invite.note || invite.codePrefix + '…'}"? Nobody will be able to redeem it after this.`)) return;
                  try {
                    await api(`/admin/invites/${invite.inviteId}/revoke`, { method: 'POST' });
                    openInvites(`✓ Invite ${invite.note ? `"${invite.note}"` : invite.codePrefix + '…'} revoked.`);
                  } catch (error) {
                    if (error.message !== 'unauthorized') openInvites(error.message);
                  }
                },
              })
            : null,
          el('button', {
            class: 'danger',
            text: 'Delete',
            onclick: async () => {
              if (!window.confirm(`Delete invite "${invite.note || invite.codePrefix + '…'}"? Its redemption history disappears with it.`)) return;
              try {
                await api(`/admin/invites/${invite.inviteId}`, { method: 'DELETE' });
                openInvites('✓ Invite deleted.');
              } catch (error) {
                if (error.message !== 'unauthorized') openInvites(error.message);
              }
            },
          }),
        )),
      );
    });

    replace(app, banner(), head, el(
      'table',
      {},
      el('thead', {}, el('tr', {},
        el('th', { text: 'note' }),
        el('th', { text: 'code' }),
        el('th', { text: 'status' }),
        el('th', { text: 'used' }),
        el('th', { text: 'expires' }),
        el('th', { text: 'created' }),
        el('th', { text: '' }))),
      el('tbody', {}, ...rows),
    ));
  }

  function renderInviteNew() {
    const noteInput = el('input', { type: 'text', id: 'invite-note', autocomplete: 'off', placeholder: 'who is this for? e.g. "beta wave 1"' });
    const maxInput = el('input', { type: 'number', id: 'invite-max', min: '1', value: '1' });
    const expiresInput = el('input', { type: 'datetime-local', id: 'invite-expires' });
    const errorLine = el('div', { class: 'field-error' });

    replace(
      app,
      el('button', { class: 'ghost', text: '← Invites', onclick: () => openInvites() }),
      el('p', { class: 'eyebrow', text: 'invites' }),
      el('h1', { text: 'Mint an invite code' }),
      el(
        'div',
        { class: 'form-card' },
        el(
          'form',
          {
            onsubmit: async (event) => {
              event.preventDefault();
              errorLine.textContent = '';
              const body = {};
              if (noteInput.value.trim()) body.note = noteInput.value.trim();
              const max = Number(maxInput.value);
              if (Number.isInteger(max) && max >= 1) body.maxRedemptions = max;
              if (expiresInput.value) {
                const expires = new Date(expiresInput.value);
                if (Number.isNaN(expires.getTime())) {
                  errorLine.textContent = 'That expiry is not a valid date.';
                  return;
                }
                body.expiresAt = expires.toISOString();
              }
              try {
                const created = await api('/admin/invites', { method: 'POST', body });
                setView({ name: 'invite-handoff', invite: created, code: created.plaintextCode }, null);
              } catch (error) {
                if (error.message !== 'unauthorized') errorLine.textContent = error.message;
              }
            },
          },
          el('label', { for: 'invite-note', text: 'Note (only you see this)' }),
          noteInput,
          el('label', { for: 'invite-max', text: 'Redemptions allowed' }),
          maxInput,
          el('label', { for: 'invite-expires', text: 'Expires (blank = never)' }),
          expiresInput,
          errorLine,
          el('div', { class: 'form-actions' },
            el('button', { class: 'primary', type: 'submit', text: 'Mint invite' }),
            el('button', { class: 'ghost', type: 'button', text: 'Cancel', onclick: () => openInvites() })),
        ),
      ),
    );
    noteInput.focus();
  }

  function renderInviteHandoff(view) {
    const { invite, code } = view;
    const origin = window.location.origin;
    const block = [
      `You're invited to ${origin}`,
      '',
      `1. Open ${origin}/signup`,
      '2. Generate a keypair in the browser (or paste your own ES256 public key)',
      `3. Redeem this invite code:`,
      '',
      `  ${code}`,
      '',
      invite.maxRedemptions > 1
        ? `This code is good for ${invite.maxRedemptions} signups${invite.expiresAt ? ` until ${fmtDate(invite.expiresAt)}` : ''}.`
        : `This code is good for one signup${invite.expiresAt ? ` until ${fmtDate(invite.expiresAt)}` : ''}.`,
    ].join('\n');

    replace(
      app,
      el(
        'div',
        { class: 'ticket' },
        el(
          'div',
          { class: 'ticket-head' },
          el('p', { class: 'eyebrow', text: 'invite minted' }),
          el('span', { class: 'stamp', text: 'shown once — copy it now' }),
        ),
        el('h1', { text: invite.note || 'Invite code' }),
        el('p', { class: 'muted mono', text: `redemptions: ${invite.maxRedemptions} · expires: ${invite.expiresAt ? fmtDate(invite.expiresAt) : 'never'} · prefix: ${invite.codePrefix}…` }),
        el(
          'div',
          { class: 'secret-box' },
          el('code', { text: code }),
          copyButton('Copy code', () => code),
        ),
        el('div', { class: 'handoff-block', text: block }),
        el(
          'div',
          { class: 'form-actions' },
          copyButton('Copy invitation message', () => block),
          el('button', {
            class: 'ghost',
            text: 'Done — invite delivered',
            onclick: () => {
              view.code = null;
              openInvites('✓ Invite minted and handed off.');
            },
          }),
        ),
        el('p', { class: 'ticket-warn' },
          el('strong', { text: 'This code is shown once. ' }),
          el('span', { text: 'The server keeps only a scrypt hash — leaving this screen discards it for good. Revoke it from the invites list if it leaks.' })),
      ),
    );
  }

  // ── New-client wizard ────────────────────────────────────────────────────

  function slugify(value) {
    return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  }

  function renderWizard(view) {
    const draft = view.draft;
    const nameInput = el('input', { type: 'text', id: 'client-name', value: draft.displayName || '', autocomplete: 'off' });
    const slugInput = el('input', { type: 'text', id: 'client-slug', value: draft.slug || '', autocomplete: 'off', spellcheck: 'false' });
    let slugTouched = !!draft.slug;
    nameInput.addEventListener('input', () => {
      if (!slugTouched) slugInput.value = slugify(nameInput.value);
    });
    slugInput.addEventListener('input', () => {
      slugTouched = true;
    });

    const persistBox = el('input', { type: 'checkbox' });
    persistBox.checked = !!draft.persistenceAllowed;
    const imagesBox = el('input', { type: 'checkbox' });
    imagesBox.checked = !!draft.customImagesAllowed;
    const maxSandboxes = el('input', { type: 'number', id: 'max-sandboxes', min: '1', value: draft.maxSandboxes || '' });
    const errorLine = el('div', { class: 'field-error' });

    const keyNameInput = el('input', { type: 'text', id: 'first-key-name', value: draft.keyName || 'default', autocomplete: 'off' });
    const scopes = scopeChecks(draft.scopes || SCOPES);

    replace(
      app,
      banner(),
      el('button', { class: 'ghost', text: '← Accounts', onclick: () => openAccounts() }),
      el('p', { class: 'eyebrow', text: 'new client' }),
      el('h1', { text: 'Create a client and hand off a credential' }),
      el('div', { class: 'steps' },
        el('span', { class: 'on', text: '1 account' }),
        el('span', { text: '→' }),
        el('span', { text: '2 key' }),
        el('span', { text: '→' }),
        el('span', { text: '3 handoff' })),
      el(
        'div',
        { class: 'form-card' },
        el(
          'form',
          {
            onsubmit: async (event) => {
              event.preventDefault();
              errorLine.textContent = '';
              const displayName = nameInput.value.trim();
              const slug = slugInput.value.trim();
              if (!displayName || !slug) {
                errorLine.textContent = 'Name and slug are both required.';
                return;
              }
              const selected = scopes.selected();
              if (!selected.length) {
                errorLine.textContent = 'Select at least one scope for the first key.';
                return;
              }
              const capabilities = {};
              if (maxSandboxes.value) capabilities.maxSandboxes = Number(maxSandboxes.value);
              if (persistBox.checked) capabilities.persistenceAllowed = true;
              if (imagesBox.checked) capabilities.customImagesAllowed = true;
              try {
                const account = await api('/management/accounts', {
                  method: 'POST',
                  body: { slug, displayName, ...(Object.keys(capabilities).length ? { capabilities } : {}) },
                });
                const created = await api(`/management/accounts/${account.accountId}/keys`, {
                  method: 'POST',
                  body: { name: keyNameInput.value.trim() || 'default', scopes: selected },
                });
                setView({ name: 'handoff', account, record: created, secret: created.plaintextSecret, mode: 'created' }, null);
              } catch (error) {
                if (error.message !== 'unauthorized') errorLine.textContent = error.message;
              }
            },
          },
          el('label', { for: 'client-name', text: 'Display name' }),
          nameInput,
          el('label', { for: 'client-slug', text: 'Slug (tenant id — lowercase, digits, hyphens)' }),
          slugInput,
          el('label', { text: 'Capabilities (optional)' }),
          el('label', { class: 'check' }, persistBox, el('span', { text: 'Persistence allowed' })),
          el('label', { class: 'check' }, imagesBox, el('span', { text: 'Custom images allowed' })),
          el('label', { for: 'max-sandboxes', text: 'Max sandboxes (blank = unlimited)' }),
          maxSandboxes,
          el('label', { for: 'first-key-name', text: 'First API key — name' }),
          keyNameInput,
          el('label', { text: 'Scopes' }),
          scopes.wrap,
          errorLine,
          el('div', { class: 'form-actions' },
            el('button', { class: 'primary', type: 'submit', text: 'Create and issue key' }),
            el('button', { class: 'ghost', type: 'button', text: 'Cancel', onclick: () => openAccounts() })),
        ),
      ),
    );
    nameInput.focus();
  }

  // ── Handoff ticket (the one-time secret) ────────────────────────────────

  function handoffText(account, record, secret) {
    const origin = window.location.origin;
    return [
      `sandbox-mcp credentials — ${account.displayName} (${account.slug})`,
      '',
      `Base URL: ${origin}`,
      `API key "${record.name}" (scopes: ${(record.scopes || []).join(', ')}):`,
      '',
      `  ${secret}`,
      '',
      'Try it:',
      `  curl -H "Authorization: Bearer ${secret}" ${origin}/sandbox/status`,
      '',
      'MCP client config (Streamable HTTP):',
      '  {',
      `    "url": "${origin}/mcp",`,
      `    "headers": { "Authorization": "Bearer ${secret}" }`,
      '  }',
      '',
      'This key is shown once; the server stores only a hash.',
      'Keep it in a secret manager.',
    ].join('\n');
  }

  function copyButton(label, getText) {
    const button = el('button', { text: label });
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

  function renderHandoff(view) {
    const { account, record, secret, mode } = view;
    const block = handoffText(account, record, secret);

    replace(
      app,
      el(
        'div',
        { class: 'ticket' },
        el(
          'div',
          { class: 'ticket-head' },
          el('p', { class: 'eyebrow', text: mode === 'rotated' ? 'key rotated' : 'credential issued' }),
          el('span', { class: 'stamp', text: 'shown once' }),
        ),
        el('h1', { text: `${account.displayName} · ${record.name}` }),
        el('p', { class: 'muted mono', text: `scopes: ${(record.scopes || []).join(' ')} · prefix: ${record.keyPrefix}…` }),
        el(
          'div',
          { class: 'secret-box' },
          el('code', { text: secret }),
          copyButton('Copy key', () => secret),
        ),
        el('div', { class: 'handoff-block', text: block }),
        el(
          'div',
          { class: 'form-actions' },
          copyButton('Copy handoff message', () => block),
          el('button', {
            class: 'ghost',
            text: 'Done — secret delivered',
            onclick: () => {
              view.secret = null;
              openDetail(account.accountId, mode === 'rotated'
                ? '✓ Key rotated. The previous secret no longer works.'
                : '✓ Credential issued and handed off.');
            },
          }),
        ),
        el('p', { class: 'ticket-warn' },
          el('strong', { text: 'This secret is shown once. ' }),
          el('span', { text: 'The server keeps only a scrypt hash — leaving this screen discards it for good.' })),
      ),
    );
  }

  // ── Boot ─────────────────────────────────────────────────────────────────

  if (state.key) {
    openAccounts();
  } else {
    setView({ name: 'unlock' });
  }
})();
