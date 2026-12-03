// Small DOM helpers. Text from the API is always set with textContent, never parsed as HTML.

/**
 * Creates an element. `attrs`: `class`, `on<event>` handlers, `dataset`, boolean and string attributes.
 * Children: nodes, strings (text), arrays, or null/false (skipped).
 */
export function h(tag, attrs = {}, ...children) {
  const svg = ['svg', 'path', 'rect', 'circle', 'text', 'g', 'line', 'polygon', 'marker', 'defs', 'tspan'].includes(
    tag,
  );
  const el = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key === 'class') el.setAttribute('class', value);
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, String(value));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(el, child);
    else if (child instanceof Node) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function mount(el, ...children) {
  clear(el);
  append(el, children);
  return el;
}

let toastTimer;
export function toast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1800);
}

export async function copyText(text, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} to clipboard`);
  } catch {
    toast('Copy failed: select the text and copy it by hand');
  }
}

export function copyButton(text, label = 'Copy', what = 'Copied') {
  return h(
    'button',
    {
      type: 'button',
      class: 'copy-btn',
      title: `Copy ${label === 'Copy' ? '' : label}`.trim(),
      onclick: () => copyText(text, what),
    },
    label,
  );
}

/** A hash or id in monospace, shortened in the middle, with a copy button. */
export function hashView(value, { full = false, link = null } = {}) {
  if (value === null || value === undefined || value === '') return h('span', { class: 'faint' }, '—');
  const text = String(value);
  const shown = full || text.length <= 22 ? text : `${text.slice(0, 12)}…${text.slice(-8)}`;
  const code = h('code', { title: text }, shown);
  return h(
    'span',
    { class: `hash${full ? ' wrap' : ''}` },
    link ? h('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, code) : code,
    copyButton(text, 'Copy', 'Value copied'),
  );
}

export function externalLink(href, text) {
  if (!href) return h('span', { class: 'faint' }, '—');
  return h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text, ' ↗');
}

export function statusBadge(status) {
  return h('span', { class: `badge ${status}` }, status);
}

export function kv(pairs) {
  return h(
    'dl',
    { class: 'kv' },
    pairs
      .filter(Boolean)
      .flatMap(([label, value]) => [h('dt', {}, label), h('dd', {}, value ?? h('span', { class: 'faint' }, '—'))]),
  );
}

export function notice(kind, ...content) {
  const icons = { warn: '!', err: '×', info: 'i' };
  return h(
    'div',
    { class: `notice ${kind}`, role: kind === 'err' ? 'alert' : null },
    h('span', { class: 'notice-icon', 'aria-hidden': 'true' }, icons[kind] ?? '•'),
    h('div', {}, ...content),
  );
}

/** Pretty JSON with token colouring, built from text nodes. */
export function jsonView(value) {
  const pre = h('pre', { class: 'code', tabindex: '0' });
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  if (typeof value === 'string') {
    pre.textContent = value;
    return pre;
  }
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) pre.appendChild(document.createTextNode(text.slice(last, m.index)));
    if (m[1]) {
      pre.appendChild(h('span', { class: m[2] ? 'k' : 's' }, m[1]));
      if (m[2]) pre.appendChild(document.createTextNode(m[2]));
    } else if (m[3]) pre.appendChild(h('span', { class: 'l' }, m[3]));
    else pre.appendChild(h('span', { class: 'n' }, m[4]));
    last = m.index + m[0].length;
  }
  if (last < text.length) pre.appendChild(document.createTextNode(text.slice(last)));
  return pre;
}

export function codeBlock(content, { copy = null, label = null } = {}) {
  const block = typeof content === 'string' ? h('pre', { class: 'code', tabindex: '0' }, content) : content;
  return h(
    'div',
    {},
    label ? h('div', { class: 'code-label' }, label) : null,
    h('div', { class: 'code-wrap' }, block, copy !== null ? copyButton(copy) : null),
  );
}

/**
 * Renders the small Markdown subset used in the OpenAPI descriptions: paragraphs and `code`.
 */
export function prose(text) {
  const wrap = h('div', { class: 'op-desc' });
  for (const para of String(text ?? '').split(/\n{2,}/)) {
    if (!para.trim()) continue;
    const p = h('p');
    para.split(/(`[^`]+`)/).forEach((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length > 1)
        p.appendChild(h('code', {}, part.slice(1, -1)));
      else if (part) p.appendChild(document.createTextNode(part));
    });
    wrap.appendChild(p);
  }
  return wrap;
}

export function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatNumber(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  return Number(n).toLocaleString();
}

export function spinner(label = 'Loading') {
  return h('span', { class: 'row muted' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), label);
}
