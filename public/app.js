import { ApiError, rpc, session } from './api.js';
import { configView, namespacesView, namespaceView, newConfigView } from './configs.js';
import { busy, field, h, notice } from './dom.js';
import { tokensView } from './tokens.js';

const app = /** @type {HTMLElement} */ (document.getElementById('app'));
let rendering = 0;

/** Keys and namespaces have only characters that need no escaping in a URL. */
function route() {
  const [section, namespace, ...key] = location.hash.replace(/^#\/?/, '').split('/');
  return { section: section || 'configs', namespace, key: key.join('/') };
}

function openView() {
  const { section, namespace, key } = route();
  if (section === 'tokens') return tokensView();
  if (section === 'new') return newConfigView(namespace);
  if (namespace && key) return configView(namespace, key, render);
  if (namespace) return namespaceView(namespace);
  return namespacesView();
}

async function render() {
  const current = ++rendering;
  if (!session.key) {
    app.replaceChildren(loginView());
    return;
  }
  const main = h('main', { 'aria-busy': 'true' }, h('p', { class: 'empty' }, 'Loading…'));
  app.replaceChildren(header(), main);
  /** @type {Node} */
  let content;
  try {
    content = await openView();
  } catch (error) {
    if (current !== rendering) return;
    if (error instanceof ApiError && error.isLoggedOut) {
      session.end();
      app.replaceChildren(loginView('The master key is no longer accepted. Log in again.'));
      return;
    }
    content = h(
      'div',
      {},
      h('p', { class: 'notice', 'data-kind': 'error', role: 'alert' }, /** @type {Error} */ (error).message),
      h('button', { type: 'button', onclick: render }, 'Try again'),
    );
  }
  if (current !== rendering) return; // Another page was opened meanwhile.
  main.replaceChildren(content);
  main.removeAttribute('aria-busy');
}

function header() {
  const { section } = route();
  /** @param {string} href @param {string} text @param {boolean} isCurrent */
  const tab = (href, text, isCurrent) => h('a', { href, 'aria-current': isCurrent && 'page' }, text);
  return h(
    'header',
    {},
    h('a', { class: 'brand', href: '#/configs' }, h('img', { src: 'icon.svg', alt: '', width: 24, height: 24 }), 'MeowState'),
    h('nav', { 'aria-label': 'Main' }, tab('#/configs', 'Configs', section !== 'tokens'), tab('#/tokens', 'Tokens', section === 'tokens')),
    h('button', { type: 'button', onclick: () => { session.end(); render(); } }, 'Log out'),
  );
}

/** @param {string} [reason] */
function loginView(reason) {
  const key = h('input', { type: 'password', required: true, autofocus: true, autocomplete: 'current-password' });
  const message = notice();
  if (reason) message.show(reason);
  const submit = h('button', { type: 'submit', class: 'primary' }, 'Log in');
  return h(
    'main',
    { class: 'login' },
    h(
      'form',
      {
        class: 'card',
        onsubmit: (/** @type {Event} */ event) => {
          event.preventDefault();
          busy(submit, async () => {
            const given = key.value.trim();
            await rpc('token.list', {}, given); // Only a key that manages everything can do this.
            session.start(given);
            await render();
          }, (error) => {
            const code = error instanceof ApiError ? error.code : 0;
            message.show(code === 401 || code === -32003 ? 'Wrong master key.' : /** @type {Error} */ (error).message);
            key.select();
          });
        },
      },
      h('h1', {}, h('img', { src: 'icon.svg', alt: '', width: 32, height: 32 }), 'MeowState'),
      field('Admin master key', key, 'Kept in this tab until you log out or close it.'),
      message.element,
      submit,
    ),
  );
}

window.addEventListener('hashchange', render);
render();
