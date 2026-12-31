import { ApiError, download, rpc } from './api.js';
import { busy, confirmAction, field, formatSize, formatTime, h, notice, showDialog, table } from './dom.js';

const PAGE_SIZE = 100;
/** Above this, a value is offered as a download instead of being shown. */
const MAX_SHOWN_BYTES = 512 * 1024;

/** @typedef {{ key: string, version: number, format: string, contentType: string, sizeBytes: number, encrypted: boolean, encryptionMeta: object | null, metadata: object | null, deleted: boolean, updatedAt: string, updatedBy: string }} Config */
/** @typedef {{ version: number, operation: string, format: string, sizeBytes: number, encrypted: boolean, commitMessage: string | null, createdAt: string, createdBy: string }} Version */

/** @param {string} namespace @param {string} [key] */
const link = (namespace, key) => `#/configs/${namespace}${key ? `/${key}` : ''}`;

export async function namespacesView() {
  const { namespaces } = await rpc('namespace.list');
  return h(
    'section',
    {},
    h('div', { class: 'heading' }, h('h1', {}, 'Namespaces'), h('a', { class: 'button primary', href: '#/new' }, 'New config')),
    table(
      ['Namespace', 'Configs', 'Size', 'Updated'],
      namespaces.map((/** @type {any} */ item) =>
        h(
          'tr',
          {},
          h('td', {}, h('a', { href: link(item.namespace) }, item.namespace)),
          h('td', {}, item.configs, item.deleted > 0 && h('span', { class: 'muted' }, ` + ${item.deleted} deleted`)),
          h('td', {}, formatSize(item.sizeBytes)),
          h('td', {}, formatTime(item.updatedAt)),
        ),
      ),
      'Nothing is stored yet. A namespace appears with its first config.',
    ),
  );
}

/** @param {string} namespace */
export async function namespaceView(namespace) {
  const prefix = h('input', { type: 'search', placeholder: 'e.g. lessons/', spellcheck: false });
  const includeDeleted = h('input', { type: 'checkbox' });
  const message = notice();
  const list = h('div');
  let request = 0;

  const load = async () => {
    const current = ++request;
    /** @type {HTMLTableRowElement[]} */
    const rows = [];
    const more = h('button', { type: 'button', onclick: () => busy(more, loadPage, (error) => message.show(/** @type {Error} */ (error).message)) }, 'Load more');
    /** @type {string | null} */
    let cursor = null;

    async function loadPage() {
      const page = await rpc('config.list', {
        namespace,
        prefix: prefix.value.trim() || undefined,
        includeDeleted: includeDeleted.checked,
        limit: PAGE_SIZE,
        cursor: cursor ?? undefined,
      });
      if (current !== request) return; // The filter changed meanwhile.
      cursor = page.nextCursor;
      rows.push(...page.items.map((/** @type {Config} */ item) => configRow(namespace, item)));
      message.clear();
      list.replaceChildren(
        table(['Key', 'Version', 'Type', 'Size', 'Updated'], rows, prefix.value.trim() ? 'No key starts with this.' : 'No configs in this namespace.'),
        cursor ? more : '',
      );
    }
    await loadPage();
  };
  const reload = () => load().catch((error) => message.show(error.message));

  /** @type {number | undefined} */
  let timer;
  prefix.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(reload, 250);
  });
  includeDeleted.addEventListener('change', reload);
  await load();

  return h(
    'section',
    {},
    breadcrumb(['Namespaces', '#/configs']),
    h('div', { class: 'heading' }, h('h1', {}, namespace), h('a', { class: 'button primary', href: `#/new/${namespace}` }, 'New config')),
    h('div', { class: 'filters' }, field('Key starts with', prefix), h('label', { class: 'check' }, includeDeleted, 'Show deleted')),
    message.element,
    list,
  );
}

/** @param {string} namespace @param {Config} item */
function configRow(namespace, item) {
  return h(
    'tr',
    {},
    h('td', { class: 'key' }, h('a', { href: link(namespace, item.key) }, item.key)),
    h('td', {}, item.version),
    h('td', {}, badges(item)),
    h('td', {}, item.deleted ? '—' : formatSize(item.sizeBytes)),
    h('td', {}, formatTime(item.updatedAt)),
  );
}

/** @param {{ format: string, encrypted: boolean, deleted?: boolean }} item */
function badges(item) {
  if (item.deleted) return h('span', { class: 'badge danger' }, 'deleted');
  return h('span', { class: 'badges' }, h('span', { class: 'badge' }, item.format), item.encrypted && h('span', { class: 'badge ok' }, 'encrypted'));
}

/**
 * @param {string} namespace
 * @param {string} key
 * @param {() => void} refresh
 */
export async function configView(namespace, key, refresh) {
  // The first key with this prefix is the key itself. This gives its facts without the value.
  const [{ items }, { versions }, { tokens }] = await Promise.all([
    rpc('config.list', { namespace, prefix: key, includeDeleted: true, limit: 1 }),
    rpc('config.versions', { namespace, key, limit: 200 }),
    rpc('token.list'),
  ]);
  /** @type {(id: string) => string} */
  const writer = (id) => tokens.find((/** @type {{ id: string }} */ token) => token.id === id)?.name ?? id;
  /** @type {Config | undefined} */
  const config = items[0]?.key === key ? items[0] : undefined;
  const crumbs = breadcrumb(['Namespaces', '#/configs'], [namespace, link(namespace)]);
  if (!config) return h('section', {}, crumbs, h('h1', {}, key), h('p', { class: 'empty' }, 'There is no such config.'));

  const message = notice();
  /** @param {unknown} error */
  const fail = (error) => message.show(/** @type {Error} */ (error).message);

  const remove = h('button', { type: 'button', class: 'danger', onclick: () => busy(remove, async () => {
    const isSure = await confirmAction({
      title: 'Delete this config?',
      text: `Clients that sync ${namespace} will delete their copy of ${key}. Earlier versions are kept, so you can bring it back here.`,
      action: 'Delete',
    });
    if (!isSure) return;
    await rpc('config.delete', { namespace, key, expectedVersion: config.version });
    refresh();
  }, fail) }, 'Delete');

  return h(
    'section',
    {},
    crumbs,
    h('div', { class: 'heading' }, h('h1', { class: 'key' }, key), !config.deleted && h('div', { class: 'actions' }, downloadButton(namespace, config, config.version, fail), remove)),
    message.element,
    h(
      'dl',
      { class: 'facts' },
      fact('Version', config.version),
      fact('Type', badges(config)),
      !config.deleted && fact('Size', formatSize(config.sizeBytes)),
      !config.deleted && fact('Content type', config.contentType),
      fact('Updated', `${formatTime(config.updatedAt)} by ${writer(config.updatedBy)}`),
      config.metadata && fact('Metadata', h('code', {}, JSON.stringify(config.metadata))),
      config.encryptionMeta && fact('Encryption', h('code', {}, JSON.stringify(config.encryptionMeta))),
    ),
    await valueSection(namespace, config, refresh),
    h('h2', {}, 'Versions'),
    versionsTable(
      namespace,
      config,
      versions.map((/** @type {Version} */ item) => ({ ...item, createdBy: writer(item.createdBy) })),
      refresh,
      fail,
    ),
  );
}

/** @param {string} namespace @param {Config} config @param {() => void} refresh */
async function valueSection(namespace, config, refresh) {
  if (config.deleted) return h('p', { class: 'empty' }, 'This config is deleted. Restore one of its versions below to bring it back.');
  if (config.format !== 'json') return h('p', { class: 'empty' }, 'A file. Download it to see its content.');
  if (config.sizeBytes > MAX_SHOWN_BYTES) return h('p', { class: 'empty' }, 'Too large to show here. Download it instead.');

  const { value, version } = await rpc('config.get', { namespace, key: config.key });
  if (config.encrypted) {
    return h('div', {}, h('h2', {}, 'Value'), h('p', { class: 'hint' }, 'Encrypted by the client that wrote it. The server has no key, so it can be neither read nor edited here.'), pre(value));
  }

  const text = JSON.stringify(value, null, 2);
  const rows = Math.min(Math.max(text.split('\n').length + 1, 8), 28);
  const editor = h('textarea', { value: text, spellcheck: false, rows, 'aria-label': 'Value as JSON' });
  const note = h('input', { type: 'text', maxLength: 500 });
  const message = notice();
  const save = h('button', { type: 'submit', class: 'primary' }, 'Save new version');
  return h(
    'form',
    {
      onsubmit: (/** @type {Event} */ event) => {
        event.preventDefault();
        busy(save, async () => {
          await saveJson({
            namespace,
            key: config.key,
            text: editor.value,
            message: note.value,
            expectedVersion: version,
            // A write replaces these too.
            contentType: config.contentType,
            metadata: config.metadata,
          });
          refresh();
        }, (error) => message.show(saveError(error)));
      },
    },
    h('h2', {}, 'Value'),
    editor,
    field('Note (optional)', note, 'Shown in the list of versions.'),
    message.element,
    h('div', { class: 'actions' }, save),
  );
}

/**
 * @param {string} namespace
 * @param {Config} config
 * @param {Version[]} versions
 * @param {() => void} refresh
 * @param {(error: unknown) => void} fail
 */
function versionsTable(namespace, config, versions, refresh, fail) {
  return table(
    ['Version', 'Change', 'Size', 'When', 'By', 'Note', ''],
    versions.map((item) => {
      const isDeletion = item.operation === 'delete';
      const isLatest = item.version === config.version;
      const canShow = item.format === 'json' && item.sizeBytes <= MAX_SHOWN_BYTES;

      const view = h('button', { type: 'button', onclick: () => busy(view, async () => {
        const { value } = await rpc('config.get', { namespace, key: config.key, version: item.version });
        showDialog(`Version ${item.version}`, pre(value));
      }, fail) }, 'View');

      const restore = h('button', { type: 'button', onclick: () => busy(restore, async () => {
        const isSure = await confirmAction({
          title: `Restore version ${item.version}?`,
          text: item.encrypted
            ? `It becomes the new version ${config.version + 1}. If the meowstate CLI wrote this file, it will refuse the result: use "meowstate restore" there instead.`
            : `Its content becomes the new version ${config.version + 1}. No version is lost.`,
          action: 'Restore',
          isDangerous: false,
        });
        if (!isSure) return;
        await rpc('config.rollback', { namespace, key: config.key, targetVersion: item.version, expectedVersion: config.version });
        refresh();
      }, fail) }, 'Restore');

      return h(
        'tr',
        {},
        h('td', {}, item.version, isLatest && h('span', { class: 'muted' }, ' latest')),
        h('td', {}, item.operation),
        h('td', {}, isDeletion ? '—' : formatSize(item.sizeBytes)),
        h('td', {}, formatTime(item.createdAt)),
        h('td', {}, item.createdBy),
        h('td', { class: 'note' }, item.commitMessage ?? ''),
        h('td', { class: 'actions' }, !isDeletion && [canShow ? view : downloadButton(namespace, config, item.version, fail), !isLatest && restore]),
      );
    }),
    'No versions.',
  );
}

/** @param {string} [namespace] */
export async function newConfigView(namespace = '') {
  const namespaceInput = h('input', { type: 'text', value: namespace, required: true, spellcheck: false, placeholder: 'app-prod' });
  const key = h('input', { type: 'text', required: true, spellcheck: false, placeholder: 'services/api.json' });
  const editor = h('textarea', { value: '{\n  \n}', spellcheck: false, rows: 14 });
  const note = h('input', { type: 'text', maxLength: 500 });
  const message = notice();
  const save = h('button', { type: 'submit', class: 'primary' }, 'Create');
  return h(
    'section',
    {},
    breadcrumb(['Namespaces', '#/configs'], ...(namespace ? [/** @type {[string, string]} */ ([namespace, link(namespace)])] : [])),
    h('h1', {}, 'New config'),
    h(
      'form',
      {
        onsubmit: (/** @type {Event} */ event) => {
          event.preventDefault();
          busy(save, async () => {
            const target = { namespace: namespaceInput.value.trim(), key: key.value.trim() };
            await saveJson({ ...target, text: editor.value, message: note.value, expectedVersion: 0 });
            location.hash = link(target.namespace, target.key);
          }, (error) =>
            message.show(
              error instanceof ApiError && error.isConflict ? 'This key exists already, or was deleted. Open it to change or restore it.' : saveError(error),
            ));
        },
      },
      field('Namespace', namespaceInput, 'Letters, digits, ".", "_" and "-".'),
      field('Key', key, 'Can have folders, such as services/api.json.'),
      field('Value (JSON)', editor),
      field('Note (optional)', note, 'Shown in the list of versions.'),
      message.element,
      h('div', { class: 'actions' }, save),
    ),
  );
}

/** @param {{ namespace: string, key: string, text: string, message: string, expectedVersion: number, contentType?: string, metadata?: object | null }} options */
async function saveJson({ text, message, ...rest }) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`This is not valid JSON: ${/** @type {Error} */ (error).message}`);
  }
  await rpc('config.set', { ...rest, format: 'json', value, message: message.trim() || undefined });
}

/** @param {unknown} error */
function saveError(error) {
  if (error instanceof ApiError && error.isConflict) {
    return 'Someone saved another version since you opened this page. Copy your text, reload the page and try again.';
  }
  return /** @type {Error} */ (error).message;
}

/** @param {string} namespace @param {Config} config @param {number} version @param {(error: unknown) => void} fail */
function downloadButton(namespace, config, version, fail) {
  const button = h('button', { type: 'button', onclick: () => busy(button, async () => {
    const url = URL.createObjectURL(await download(namespace, config.key, version));
    h('a', { href: url, download: config.key.split('/').at(-1) }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }, fail) }, 'Download');
  return button;
}

/** @param {unknown} value */
const pre = (value) => h('pre', { tabIndex: 0 }, JSON.stringify(value, null, 2));

/** @param {string} name @param {Node | string | number} value */
const fact = (name, value) => h('div', {}, h('dt', {}, name), h('dd', {}, value));

/** @param {...[string, string]} links */
const breadcrumb = (...links) => h('nav', { class: 'breadcrumb', 'aria-label': 'Breadcrumb' }, links.map(([text, href]) => h('a', { href }, text)));
