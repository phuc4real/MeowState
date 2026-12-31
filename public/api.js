const STORAGE_KEY = 'meowstate.masterKey';

export class ApiError extends Error {
  /** @param {string} message @param {number} code HTTP status or JSON-RPC error code */
  constructor(message, code) {
    super(message);
    this.code = code;
  }

  get isLoggedOut() {
    return this.code === 401;
  }

  get isConflict() {
    return this.code === -32009;
  }
}

/** The key stays in this tab: a reload keeps it, closing the tab forgets it. */
export const session = {
  get key() {
    return sessionStorage.getItem(STORAGE_KEY);
  },
  /** @param {string} key */
  start(key) {
    sessionStorage.setItem(STORAGE_KEY, key);
  },
  end() {
    sessionStorage.removeItem(STORAGE_KEY);
  },
};

/** @param {string} path @param {RequestInit} init @param {string | null} key */
async function send(path, init, key) {
  // Anything else cannot be sent in a header, so it is not a key either.
  if (!key || !/^[\x21-\x7e]+$/.test(key)) throw new ApiError('Wrong master key', 401);
  let response;
  try {
    response = await fetch(path, { ...init, headers: { ...init.headers, Authorization: `Bearer ${key}` } });
  } catch {
    throw new ApiError('Cannot reach the server. Check your connection and try again.', 0);
  }
  if (response.ok) return response;
  const body = await response.json().catch(() => null);
  throw new ApiError(body?.error?.message ?? `The server answered ${response.status}`, response.status);
}

/**
 * JSON-RPC instead of the REST paths, because a key can itself end with "/versions".
 *
 * @param {string} method
 * @param {object} [params]
 * @param {string | null} [key]
 * @returns {Promise<any>}
 */
export async function rpc(method, params = {}, key = session.key) {
  const response = await send(
    '/rpc',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    },
    key,
  );
  const { result, error } = await response.json();
  if (error) throw new ApiError(error.message, error.code);
  return result;
}

/** @param {string} namespace @param {string} key @param {number} version */
export async function download(namespace, key, version) {
  const response = await send(`/v1/configs/${namespace}/${key}/versions/${version}?raw=true`, {}, session.key);
  return response.blob();
}
