// Console shell: routing, theme, token control.
import { loadSpec, maskToken, token } from './api.js';
import { h, mount, notice, toast } from './dom.js';
import { renderEvents } from './views/events.js';
import { renderOverview } from './views/overview.js';
import { renderPunch } from './views/punch.js';
import { renderReference } from './views/reference.js';
import { renderVerify } from './views/verify.js';

const routes = {
  overview: { title: 'Overview', render: renderOverview },
  reference: { title: 'API reference', render: renderReference },
  punch: { title: 'Record a punch', render: renderPunch },
  events: { title: 'Events', render: renderEvents },
  verify: { title: 'Verify an event', render: renderVerify },
};

/* ---------- Theme ---------- */

const THEME_KEY = 'noria-console-theme';
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.getElementById('theme-icon').textContent = theme === 'dark' ? '☀' : '☾';
}
function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem(THEME_KEY);
  } catch {
    /* ignore */
  }
  const media = matchMedia('(prefers-color-scheme: dark)');
  applyTheme(saved ?? (media.matches ? 'dark' : 'light'));
  media.addEventListener('change', (e) => {
    let pinned = null;
    try {
      pinned = localStorage.getItem(THEME_KEY);
    } catch {
      /* ignore */
    }
    if (!pinned) applyTheme(e.matches ? 'dark' : 'light');
  });
  document.getElementById('theme-btn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      /* ignore */
    }
  });
}

/* ---------- Token ---------- */

const dialog = () => document.getElementById('token-dialog');

export function openTokenDialog() {
  const input = document.getElementById('token-input');
  input.value = '';
  dialog().showModal();
  input.focus();
}

function renderTokenControl() {
  const el = document.getElementById('token-control');
  const value = token.get();
  if (!value) {
    mount(
      el,
      h(
        'button',
        { type: 'button', class: 'btn btn-primary btn-sm', id: 'token-add', onclick: openTokenDialog },
        'Add API token',
      ),
    );
    return;
  }
  mount(
    el,
    h(
      'span',
      { class: 'token-chip', title: 'API token saved in this browser' },
      h('span', { class: 'dot', 'aria-hidden': 'true' }),
      h('span', { class: 'token-label' }, 'Token '),
      h('code', {}, maskToken(value)),
      h(
        'button',
        { type: 'button', class: 'btn btn-ghost btn-sm', onclick: openTokenDialog, title: 'Replace token' },
        'Change',
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          id: 'token-clear',
          onclick: () => {
            token.set('');
            toast('Token removed from this browser');
          },
        },
        'Clear',
      ),
    ),
  );
}

function initToken() {
  const form = document.getElementById('token-form');
  form.addEventListener('submit', (e) => {
    const submitter = e.submitter;
    if (submitter?.value !== 'save') return;
    const value = document.getElementById('token-input').value.trim();
    if (value.length < 16) {
      e.preventDefault();
      toast('A bridge token has at least 16 characters');
      return;
    }
    token.set(value);
    toast('Token saved in this browser');
  });
  document.getElementById('token-cancel').addEventListener('click', () => dialog().close());
  token.onChange(() => {
    renderTokenControl();
    route();
  });
  renderTokenControl();
}

/* ---------- Sidebar ---------- */

function initSidebar() {
  const sidebar = document.getElementById('sidebar');
  const btn = document.getElementById('menu-btn');
  const set = (open) => {
    sidebar.classList.toggle('open', open);
    btn.setAttribute('aria-expanded', String(open));
  };
  btn.addEventListener('click', () => set(!sidebar.classList.contains('open')));
  sidebar.addEventListener('click', (e) => {
    if (e.target.closest('a')) set(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') set(false);
  });

  loadSpec()
    .then((spec) => {
      const bridge = spec['x-bridge'] ?? {};
      const network = bridge.vara_network ?? 'unknown';
      mount(
        document.getElementById('sidebar-foot'),
        h(
          'div',
          { class: 'row' },
          h('span', { class: `badge ${network === 'mainnet' ? 'ok' : 'info'}` }, `Vara ${network}`),
        ),
        h(
          'div',
          { class: 'faint' },
          `API v${spec.info?.version ?? '?'} · `,
          h('a', { href: '/openapi.json', target: '_blank', rel: 'noopener' }, 'openapi.json'),
        ),
      );
    })
    .catch(() => undefined);
}

/* ---------- Router ---------- */

let cleanup = null;

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [pathPart] = raw.split('?');
  const segments = pathPart.split('/').filter(Boolean).map(decodeURIComponent);
  const name = segments[0] && routes[segments[0]] ? segments[0] : 'overview';
  return { name, args: segments.slice(1) };
}

export function route() {
  const { name, args } = parseHash();
  const def = routes[name];
  if (typeof cleanup === 'function') cleanup();
  cleanup = null;
  document.title = `${def.title} · NorIA × Vara console`;
  document.getElementById('page-title').textContent = def.title;
  for (const a of document.querySelectorAll('.nav a[data-route]')) {
    if (a.dataset.route === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  const main = document.getElementById('main');
  mount(main);
  try {
    cleanup = def.render(main, args, { openTokenDialog });
  } catch (err) {
    mount(main, notice('err', `This page failed to load: ${err?.message ?? err}`));
  }
  window.scrollTo(0, 0);
}

let lastRoute = '';
window.addEventListener('hashchange', () => {
  const { name, args } = parseHash();
  const key = `${name}/${args.join('/')}`;
  // In-page anchors in the reference use #/reference/<operationId>: scroll instead of re-rendering.
  if (name === 'reference' && lastRoute.startsWith('reference')) {
    lastRoute = key;
    document.getElementById(`op-${args[0]}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  lastRoute = key;
  route();
});

initTheme();
initToken();
initSidebar();
lastRoute = (() => {
  const { name, args } = parseHash();
  return `${name}/${args.join('/')}`;
})();
route();
