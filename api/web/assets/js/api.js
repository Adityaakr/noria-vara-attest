// API client for the console. Every call goes to this same origin; the token never leaves it.
import { codeBlock, h, jsonView } from './dom.js';

const TOKEN_KEY = 'noria-console-token';
const listeners = new Set();

export const token = {
  get() {
    try {
      return localStorage.getItem(TOKEN_KEY) ?? '';
    } catch {
      return '';
    }
  },
  set(value) {
    try {
      if (value) localStorage.setItem(TOKEN_KEY, value);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {
      /* storage unavailable: the token lasts only for this page */
    }
    listeners.forEach((fn) => fn(value));
  },
  onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

const LAST_EVENT_KEY = 'noria-console-last-event';

/** The last event recorded from this console, to prefill the Verify view. */
export const lastEvent = {
  get() {
    try {
      return sessionStorage.getItem(LAST_EVENT_KEY) ?? '';
    } catch {
      return '';
    }
  },
  set(id) {
    try {
      sessionStorage.setItem(LAST_EVENT_KEY, id);
    } catch {
      /* ignore */
    }
  },
};

export function maskToken(value) {
  if (!value) return '';
  return `••••${value.slice(-4)}`;
}

/** Builds `/path?query` from a path template, path params and query params (empty values dropped). */
export function buildUrl(pathTemplate, pathParams = {}, query = {}) {
  const path = pathTemplate.replace(/\{(\w+)\}/g, (_, name) => encodeURIComponent(pathParams[name] ?? ''));
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  const s = qs.toString();
  return s ? `${path}?${s}` : path;
}

/**
 * Sends one request and records the full exchange for display.
 * @returns {Promise<{request, status, ok, ms, body, text, headers, error}>}
 */
export async function call(method, url, { body, headers = {}, auth = true } = {}) {
  const reqHeaders = { Accept: 'application/json', ...headers };
  const bearer = token.get();
  if (auth && bearer) reqHeaders['Authorization'] = `Bearer ${bearer}`;
  const bodyText = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body, null, 2);
  if (bodyText !== undefined) reqHeaders['Content-Type'] = 'application/json';
  const request = { method, url, headers: reqHeaders, body: bodyText, auth };
  const started = performance.now();
  try {
    const res = await fetch(url, { method, headers: reqHeaders, body: bodyText, cache: 'no-store' });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    const resHeaders = {};
    for (const name of ['content-type', 'retry-after']) {
      const v = res.headers.get(name);
      if (v) resHeaders[name] = v;
    }
    return {
      request,
      status: res.status,
      ok: res.ok,
      ms: performance.now() - started,
      body: parsed,
      text,
      headers: resHeaders,
      error: null,
    };
  } catch (err) {
    return {
      request,
      status: 0,
      ok: false,
      ms: performance.now() - started,
      body: null,
      text: '',
      headers: {},
      error: String(err?.message ?? err),
    };
  }
}

let specPromise;
/** The OpenAPI document of this bridge (cached). */
export function loadSpec() {
  specPromise ??= fetch('/openapi.json', { cache: 'no-store' }).then((r) => {
    if (!r.ok) throw new Error(`GET /openapi.json answered ${r.status}`);
    return r.json();
  });
  specPromise.catch(() => (specPromise = undefined));
  return specPromise;
}

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** A curl command for the request. The token is left as $NORIA_TOKEN so a copied command never holds it. */
export function curlFor(method, url, { body, headers = {}, auth = true } = {}) {
  const parts = ['curl -sS'];
  if (method !== 'GET') parts.push(`-X ${method}`);
  parts.push(shellQuote(new URL(url, location.origin).toString()));
  if (auth) parts.push(`-H "Authorization: Bearer $NORIA_TOKEN"`);
  for (const [k, v] of Object.entries(headers)) parts.push(`-H ${shellQuote(`${k}: ${v}`)}`);
  if (body !== undefined) {
    parts.push(`-H 'Content-Type: application/json'`);
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    parts.push(`-d ${shellQuote(text)}`);
  }
  return parts.join(' \\\n  ');
}

function statusClass(status) {
  return `http s${String(status)[0]}`;
}

export function httpStatus(status) {
  return h('span', { class: statusClass(status) }, status === 0 ? 'network error' : String(status));
}

/** Raw request and response, as sent and received. Open by default in the reference, folded in the demos. */
export function exchangeView(ex, { open = false, title = 'API call' } = {}) {
  const shownHeaders = Object.entries(ex.request.headers)
    .map(([k, v]) => `${k}: ${k === 'Authorization' ? `Bearer ${maskToken(v.slice(7))}` : v}`)
    .join('\n');
  const requestText = `${ex.request.method} ${ex.request.url} HTTP/1.1\nHost: ${location.host}\n${shownHeaders}${ex.request.body !== undefined ? `\n\n${ex.request.body}` : ''}`;
  const curl = curlFor(ex.request.method, ex.request.url, {
    body: ex.request.body,
    headers: Object.fromEntries(
      Object.entries(ex.request.headers).filter(([k]) => !['Accept', 'Authorization', 'Content-Type'].includes(k)),
    ),
    auth: ex.request.auth,
  });
  return h(
    'details',
    { class: 'exchange', open },
    h(
      'summary',
      {},
      h('strong', {}, title),
      h('span', { class: `method ${ex.request.method.toLowerCase()}` }, ex.request.method),
      h('code', {}, ex.request.url),
      httpStatus(ex.status),
      h('span', { class: 'timing' }, `${Math.round(ex.ms)} ms`),
    ),
    h(
      'div',
      { class: 'exchange-body' },
      codeBlock(requestText, { label: 'Request' }),
      h(
        'div',
        { class: 'code-label' },
        `Response · ${ex.status === 0 ? 'no response' : ex.status}${ex.headers['retry-after'] ? ` · Retry-After ${ex.headers['retry-after']}s` : ''}`,
      ),
      ex.error
        ? h('pre', { class: 'code' }, `Request failed: ${ex.error}`)
        : h(
            'div',
            { class: 'code-wrap' },
            ex.body !== null ? jsonView(ex.body) : h('pre', { class: 'code' }, ex.text || '(empty body)'),
          ),
      codeBlock(curl, { label: 'curl (export NORIA_TOKEN first)', copy: curl }),
    ),
  );
}

/** A readable one-line message for a failed exchange. */
export function describeFailure(ex) {
  if (ex.status === 0) return `Could not reach the bridge: ${ex.error}`;
  if (ex.status === 401) return 'This call needs a valid API token: use “Add API token” or “Change” at the top right.';
  const b = ex.body;
  if (b && b.code) {
    const details = Array.isArray(b.details) && b.details.length ? ` (${b.details.join('; ')})` : '';
    return `${ex.status} ${b.code}: ${b.message}${details}`;
  }
  return `The bridge answered ${ex.status}.`;
}
