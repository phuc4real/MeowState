import { rpc } from './api.js';
import { busy, confirmAction, field, formatTime, h, notice, table } from './dom.js';

const DAY = 24 * 60 * 60;
/** @type {Record<string, string[]>} */
const ACCESS = { read: ['read'], write: ['read', 'write'], admin: ['admin'] };

/** @typedef {{ id: string, name: string, tokenPrefix: string, scopes: string[], namespaces: string[], createdAt: string, expiresAt: string | null, revokedAt: string | null, lastUsedAt: string | null }} Token */

export async function tokensView() {
  const list = h('div');
  const message = notice();

  const load = async () => {
    const { tokens } = await rpc('token.list');
    const isOff = (/** @type {Token} */ token) => status(token) !== 'active';
    const sorted = [...tokens].sort((a, b) => Number(isOff(a)) - Number(isOff(b)));
    list.replaceChildren(
      table(['Name', 'Token', 'Access', 'Namespaces', 'Last used', 'Expires', 'Status', ''], sorted.map(tokenRow), 'No tokens yet. Create one for each app or machine that uses MeowState.'),
    );
  };

  /** @param {Token} token */
  const tokenRow = (token) => {
    const state = status(token);
    const revoke = h('button', { type: 'button', class: 'danger', onclick: () => busy(revoke, async () => {
      const isSure = await confirmAction({
        title: `Revoke "${token.name}"?`,
        text: 'Whatever uses this token loses access at once. This cannot be undone.',
        action: 'Revoke',
      });
      if (!isSure) return;
      await rpc('token.revoke', { id: token.id });
      await load();
    }, (error) => message.show(/** @type {Error} */ (error).message)) }, 'Revoke');
    return h(
      'tr',
      { class: state === 'active' ? '' : 'off' },
      h('td', { class: 'note' }, token.name),
      h('td', {}, h('code', {}, `${token.tokenPrefix}…`)),
      h('td', {}, token.scopes.join(', ')),
      h('td', { class: 'note' }, token.namespaces.join(', ')),
      h('td', {}, formatTime(token.lastUsedAt, 'Never')),
      h('td', {}, formatTime(token.expiresAt, 'Never')),
      h('td', {}, h('span', { class: `badge ${state === 'active' ? 'ok' : 'danger'}` }, state)),
      h('td', { class: 'actions' }, state === 'active' && revoke),
    );
  };

  await load();
  return h('section', {}, h('h1', {}, 'Tokens'), createForm(load), h('h2', {}, 'All tokens'), message.element, list);
}

/** @param {Token} token */
function status(token) {
  if (token.revokedAt) return 'revoked';
  return token.expiresAt && Date.parse(token.expiresAt) <= Date.now() ? 'expired' : 'active';
}

/** @param {() => Promise<void>} onCreated */
function createForm(onCreated) {
  const name = h('input', { type: 'text', required: true, maxLength: 100, placeholder: 'laptop-cli' });
  const namespaces = h('input', { type: 'text', required: true, spellcheck: false, placeholder: 'brain, agent/*' });
  const access = h(
    'select',
    {
      onchange: () => {
        // An admin token manages tokens, which needs all namespaces.
        const isAdmin = access.value === 'admin';
        if (isAdmin) namespaces.value = '*';
        namespaces.readOnly = isAdmin;
      },
    },
    h('option', { value: 'write' }, 'Read and write'),
    h('option', { value: 'read' }, 'Read only'),
    h('option', { value: 'admin' }, 'Admin: everything, also tokens'),
  );
  const expiry = h(
    'select',
    {},
    h('option', { value: '' }, 'Never'),
    h('option', { value: 30 * DAY }, 'In 30 days'),
    h('option', { value: 90 * DAY }, 'In 90 days'),
    h('option', { value: 365 * DAY }, 'In a year'),
  );
  const message = notice();
  const result = h('div', { 'aria-live': 'polite' });
  const create = h('button', { type: 'submit', class: 'primary' }, 'Create token');

  const form = h(
    'form',
    {
      class: 'card',
      onsubmit: (/** @type {Event} */ event) => {
        event.preventDefault();
        message.clear();
        busy(create, async () => {
          const { token } = await rpc('token.create', {
            name: name.value.trim(),
            scopes: ACCESS[access.value],
            namespaces: namespaces.value.split(',').map((text) => text.trim()).filter(Boolean),
            expiresInSeconds: expiry.value ? Number(expiry.value) : undefined,
          });
          result.replaceChildren(newToken(name.value.trim(), token));
          form.reset();
          namespaces.readOnly = false;
          await onCreated();
        }, (error) => {
          const text = /** @type {Error} */ (error).message;
          message.show(text === 'Invalid params' ? 'Check the name and the namespaces: use "*", "my-namespace" or "prefix/*", separated by commas.' : text);
        });
      },
    },
    h('h2', {}, 'New token'),
    h('div', { class: 'grid' }, field('Name', name), field('Access', access), field('Namespaces', namespaces, 'Separated by commas. * means all.'), field('Expires', expiry)),
    message.element,
    h('div', { class: 'actions' }, create),
  );
  return h('div', {}, form, result);
}

/** @param {string} name @param {string} token */
function newToken(name, token) {
  const value = h('input', { type: 'text', readOnly: true, value: token, 'aria-label': 'New token', onfocus: () => value.select() });
  const copy = h('button', { type: 'button', onclick: async () => {
    try {
      await navigator.clipboard.writeText(token);
      copy.textContent = 'Copied';
    } catch {
      value.focus();
    }
  } }, 'Copy');
  return h('div', { class: 'card highlight' }, h('h2', {}, `Token for "${name}"`), h('p', {}, 'Copy it now. It is not shown again.'), h('div', { class: 'copy' }, value, copy));
}
