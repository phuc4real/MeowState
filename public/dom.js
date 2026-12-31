/** @typedef {Node | string | number | null | undefined | false} Child */

/**
 * Creates an element. Text is always set as text, never parsed as HTML: values come from other clients.
 *
 * @template {keyof HTMLElementTagNameMap} T
 * @param {T} tag
 * @param {Record<string, any>} [props] "class", "on…" listeners, properties, or attributes
 * @param {...(Child | Child[])} children
 * @returns {HTMLElementTagNameMap[T]}
 */
export function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith('on')) element.addEventListener(name.slice(2), value);
    else if (name === 'class') element.className = value;
    else if (name in element) /** @type {any} */ (element)[name] = value;
    else element.setAttribute(name, value === true ? '' : String(value));
  }
  for (const child of children.flat()) {
    if (child !== null && child !== undefined && child !== false) {
      element.append(child instanceof Node ? child : String(child));
    }
  }
  return element;
}

/**
 * @param {string} label
 * @param {HTMLElement} control
 * @param {string} [hint]
 */
export function field(label, control, hint) {
  return h('label', { class: 'field' }, h('span', { class: 'label' }, label), control, hint && h('span', { class: 'hint' }, hint));
}

/**
 * @param {string[]} headings
 * @param {HTMLTableRowElement[]} rows
 * @param {string} empty
 */
export function table(headings, rows, empty) {
  if (rows.length === 0) return h('p', { class: 'empty' }, empty);
  return h(
    'div',
    { class: 'table' },
    h('table', {}, h('thead', {}, h('tr', {}, headings.map((text) => h('th', { scope: 'col' }, text)))), h('tbody', {}, rows)),
  );
}

/** An area for the result of an action, read out by screen readers. */
export function notice() {
  const element = h('p', { class: 'notice', role: 'status', hidden: true });
  return {
    element,
    /** @param {string} text @param {'error' | 'ok'} [kind] */
    show(text, kind = 'error') {
      element.textContent = text;
      element.dataset.kind = kind;
      element.hidden = false;
    },
    clear() {
      element.hidden = true;
    },
  };
}

/**
 * Disables the button while the action runs, so that it cannot run twice.
 *
 * @param {HTMLButtonElement} button
 * @param {() => Promise<void>} action
 * @param {(error: unknown) => void} onError
 */
export async function busy(button, action, onError) {
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    onError(error);
  } finally {
    button.disabled = false;
  }
}

/**
 * @param {{ title: string, text: string, action: string, isDangerous?: boolean }} options
 * @returns {Promise<boolean>}
 */
export function confirmAction({ title, text, action, isDangerous = true }) {
  return new Promise((resolve) => {
    const dialog = h(
      'dialog',
      { onclose: () => { dialog.remove(); resolve(dialog.returnValue === 'yes'); } },
      h('h2', {}, title),
      h('p', {}, text),
      h(
        'div',
        { class: 'actions' },
        h('button', { type: 'button', autofocus: true, onclick: () => dialog.close('no') }, 'Cancel'),
        h('button', { type: 'button', class: isDangerous ? 'danger' : 'primary', onclick: () => dialog.close('yes') }, action),
      ),
    );
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** @param {string} title @param {Child} content */
export function showDialog(title, content) {
  const dialog = h(
    'dialog',
    { class: 'wide', onclose: () => dialog.remove() },
    h('h2', {}, title),
    content,
    h('div', { class: 'actions' }, h('button', { type: 'button', autofocus: true, onclick: () => dialog.close() }, 'Close')),
  );
  document.body.append(dialog);
  dialog.showModal();
}

/** @param {number} bytes */
export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** @param {string | null} iso @param {string} [none] */
export function formatTime(iso, none = '—') {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : none;
}
