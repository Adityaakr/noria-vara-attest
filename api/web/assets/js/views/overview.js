import { call, describeFailure, loadSpec, token } from '../api.js';
import { externalLink, formatNumber, h, hashView, mount, notice, spinner } from '../dom.js';

/** Measured cost of one event once the program log is large (README, "Deployment notes"). */
const VARA_PER_EVENT = 0.33;
/** The chain keeps this much in the voucher; it cannot pay for messages. */
const EXISTENTIAL_DEPOSIT_VARA = 1;
const BLOCK_SECONDS = 3;

function node(x, y, w, hgt, title, sub, cls = '') {
  return h(
    'g',
    { class: `node ${cls}` },
    h('rect', { x, y, width: w, height: hgt, rx: 12 }),
    h('text', { x: x + w / 2, y: y + hgt / 2 - 4, 'text-anchor': 'middle', class: 'node-title' }, title),
    h('text', { x: x + w / 2, y: y + hgt / 2 + 15, 'text-anchor': 'middle', class: 'node-sub' }, sub),
  );
}

/** A horizontal arrow from x1 to x2 at height y; its label sits above (forward) or below (back) the line. */
function arrow(x1, x2, y, label, { step = '', back = false, labelX = (x1 + x2) / 2 } = {}) {
  const dir = x2 > x1 ? 1 : -1;
  const textY = back ? y + 19 : y - 9;
  const stepX = labelX - label.length * 3.3 - 12;
  return h(
    'g',
    {},
    h('line', { x1, y1: y, x2: x2 - dir * 7, y2: y, class: `edge${back ? ' back' : ''}` }),
    h('polygon', {
      points: `${x2},${y} ${x2 - dir * 8},${y - 4.5} ${x2 - dir * 8},${y + 4.5}`,
      class: `arrow${back ? ' back' : ''}`,
    }),
    step ? h('circle', { cx: stepX, cy: textY - 4, r: 8, class: 'step' }) : null,
    step ? h('text', { x: stepX, y: textY, 'text-anchor': 'middle', class: 'step-text' }, step) : null,
    h('text', { x: labelX, y: textY, 'text-anchor': 'middle', class: 'edge-label' }, label),
  );
}

function flowDiagram() {
  return h(
    'figure',
    {
      class: 'flow',
      role: 'img',
      'aria-label':
        'NorIA posts each event to the bridge API, which hashes and stores it and sends a voucher-paid message to the NoriaAttest program on Vara. Verification reads the record back from program state.',
    },
    h(
      'svg',
      { viewBox: '-4 0 848 172', xmlns: 'http://www.w3.org/2000/svg', 'aria-hidden': 'true' },
      node(0, 84, 180, 78, 'NorIA ERP', 'clock-ins · breaks · clock-outs'),
      node(330, 84, 180, 78, 'Bridge API', 'validate · hash · store'),
      node(660, 84, 180, 78, 'NoriaAttest program', 'on Vara · append-only', 'chain'),
      node(565, 4, 160, 52, 'Gas voucher', 'project-funded, pays gas'),
      h('line', { x1: 645, y1: 56, x2: 645, y2: 108, class: 'edge back' }),
      arrow(180, 330, 112, 'POST /v1/saveevent', { step: '1', labelX: 262 }),
      arrow(510, 660, 112, 'RecordTimeEvent', { step: '2', labelX: 588 }),
      arrow(660, 510, 140, 'verify: read state', { step: '3', back: true, labelX: 597 }),
      arrow(330, 180, 140, 'block · Subscan link', { back: true }),
    ),
  );
}

function metric(label, value, sub, id) {
  return h(
    'div',
    { class: 'metric', id },
    h('span', { class: 'metric-label' }, label),
    h('span', { class: 'metric-value' }, value),
    sub ? h('span', { class: 'metric-sub' }, sub) : null,
  );
}

function toNumber(v) {
  const n = Number(v);
  return v === null || v === undefined || Number.isNaN(n) ? null : n;
}

function renderStatus(el, status, health, ctx) {
  if (!token.get()) {
    mount(
      el,
      h(
        'div',
        { class: 'grid grid-4' },
        metric(
          'API',
          health?.ok ? 'Online' : 'Unreachable',
          health?.ok ? 'GET /health answered 200' : 'GET /health failed',
          'm-health',
        ),
      ),
      h(
        'div',
        { class: 'notice info', role: 'note' },
        h('span', { class: 'notice-icon', 'aria-hidden': 'true' }, 'i'),
        h(
          'div',
          {},
          'Chain head, records and gas funding come from ',
          h('code', {}, 'GET /v1/status'),
          ', which needs an API token. ',
          h(
            'button',
            { type: 'button', class: 'btn btn-sm btn-primary', onclick: ctx.openTokenDialog },
            'Add API token',
          ),
        ),
      ),
    );
    return;
  }
  if (!status.ok) {
    mount(el, notice('err', describeFailure(status)));
    return;
  }
  const s = status.body;
  const f = s.funding ?? {};
  const chainUp = !s.status_error && s.finalized_block !== undefined;
  const voucher = toNumber(f.voucher_balance_vara);
  const issuer = toNumber(f.issuer_balance_vara);
  const reserve = toNumber(f.issuer_reserve_vara);
  const mode = s.gas_payment_mode;
  const voucherUsable = mode === 'voucher' ? Math.max(0, (voucher ?? 0) - EXISTENTIAL_DEPOSIT_VARA) : 0;
  const eventsLeft =
    !mode || issuer === null || reserve === null
      ? null
      : s.accepting_events
        ? Math.floor((voucherUsable + Math.max(0, issuer - reserve)) / VARA_PER_EVENT)
        : 0;
  const q = s.queue ?? {};
  const pending = (q.queued ?? 0) + (q.submitting ?? 0);
  const expiresIn = f.voucher_expires_at_block && f.current_block ? f.voucher_expires_at_block - f.current_block : null;

  mount(
    el,
    h(
      'div',
      { class: 'grid grid-4' },
      metric(
        'Chain',
        chainUp ? 'Connected' : 'Unavailable',
        chainUp ? `best #${formatNumber(s.best_block)}` : (s.status_error ?? 'no chain data'),
        'm-chain',
      ),
      metric(
        'Finalized head',
        chainUp ? `#${formatNumber(s.finalized_block)}` : '—',
        'latest final block',
        'm-finalized',
      ),
      metric('Records on chain', chainUp ? formatNumber(s.program_records) : '—', 'stored in the program', 'm-records'),
      metric(
        'Accepting events',
        s.accepting_events ? 'Yes' : 'No',
        s.accepting_events ? 'gas funding available' : 'funding exhausted',
        'm-accepting',
      ),
      metric(
        mode === 'voucher' ? 'Voucher balance' : 'Gas mode',
        mode === 'voucher' ? `${voucher ?? '—'} VARA` : mode ? 'direct' : '—',
        !mode
          ? 'not known: chain data unavailable'
          : mode !== 'voucher'
            ? 'issuer pays directly'
            : expiresIn !== null
              ? `expires in ${formatNumber(expiresIn)} blocks (~${Math.max(0, Math.round((expiresIn * BLOCK_SECONDS) / 86400))} days)`
              : 'expiry not known yet',
        'm-voucher',
      ),
      metric('Issuer balance', issuer === null ? '—' : `${issuer} VARA`, 'project-funded wallet', 'm-issuer'),
      metric(
        'Estimated events left',
        eventsLeft === null ? '—' : `≈ ${formatNumber(eventsLeft)}`,
        eventsLeft === null
          ? 'not known: chain data unavailable'
          : !s.accepting_events
            ? 'funding exhausted'
            : mode === 'voucher'
              ? `voucher above its ${EXISTENTIAL_DEPOSIT_VARA} VARA deposit plus issuer above its reserve, at ~${VARA_PER_EVENT} VARA per event`
              : `issuer above its reserve, at ~${VARA_PER_EVENT} VARA per event`,
        'm-left',
      ),
      metric(
        'Queue',
        `${formatNumber(q.finalized ?? 0)} final`,
        `${pending} pending · ${q.failed ?? 0} failed · ${s.inflight ?? 0} in flight`,
        'm-queue',
      ),
    ),
    f.exhausted || f.low_balance
      ? notice(
          f.exhausted ? 'err' : 'warn',
          f.exhausted
            ? 'Gas funding is exhausted: new events are refused until the issuer wallet is topped up.'
            : 'Gas funding is low: top up the issuer wallet soon.',
          f.last_error ? ` (${f.last_error})` : '',
        )
      : null,
    h('p', { class: 'faint' }, `Updated ${new Date().toLocaleTimeString()} · refreshes every 15 s`),
  );
}

export function renderOverview(main, _args, ctx) {
  const statusEl = h(
    'div',
    { class: 'stack', id: 'live-status', 'aria-live': 'polite' },
    spinner('Loading live status'),
  );
  const factsEl = h('div', { class: 'facts' }, h('div', { class: 'skeleton' }));

  mount(
    main,
    h(
      'section',
      { class: 'hero', 'aria-labelledby': 'hero-title' },
      h(
        'div',
        {},
        h('div', { class: 'eyebrow' }, 'NorIA HR time events · Vara network'),
        h('h1', { id: 'hero-title' }, 'Every punch, anchored on chain and checkable by anyone.'),
        h(
          'p',
          { class: 'lead' },
          'NorIA sends each clock-in, break and clock-out to this bridge. The bridge hashes the event, stores it, and records the hash in a small Gear program on Vara with a message paid by a project-funded gas voucher. Employees and NorIA never hold VARA or keys. Later, anyone can read the record back from the chain and compare hashes.',
        ),
      ),
      factsEl,
    ),
    h(
      'section',
      { class: 'card', 'aria-labelledby': 'flow-title' },
      h('div', { class: 'card-head' }, h('h2', { id: 'flow-title' }, 'How it works')),
      flowDiagram(),
    ),
    h(
      'section',
      { class: 'card', 'aria-labelledby': 'status-title' },
      h(
        'div',
        { class: 'card-head' },
        h('h2', { id: 'status-title' }, 'Live status'),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn btn-sm', id: 'status-refresh', onclick: () => refresh() }, 'Refresh'),
      ),
      statusEl,
    ),
    h(
      'div',
      { class: 'grid grid-2' },
      h(
        'section',
        { class: 'card', 'aria-labelledby': 'onchain-title' },
        h('h2', { id: 'onchain-title' }, 'What goes on chain'),
        h(
          'p',
          { class: 'muted' },
          'Only these fields per event. Names, employee numbers and devices stay in NorIA and the bridge index.',
        ),
        h(
          'ul',
          { class: 'onchain-list' },
          [
            ['idempotency_key', 'the event’s unique key from NorIA'],
            ['payload_hash', 'SHA-256 of the RFC 8785 canonical JSON body'],
            ['occurred_at_unix', 'when the punch happened'],
            ['employee_id_hash', 'keyed hash: groups per employee, reveals no one'],
            ['event_type_code', 'kind × 256 + type, e.g. 259 = time_punch + break_start'],
          ].map(([k, v]) =>
            h(
              'li',
              {},
              h('span', { class: 'tick', 'aria-hidden': 'true' }, '✓'),
              h('span', {}, h('code', {}, k), ' — ', v),
            ),
          ),
        ),
      ),
      h(
        'section',
        { class: 'card', 'aria-labelledby': 'guarantees-title' },
        h('h2', { id: 'guarantees-title' }, 'Guarantees'),
        h(
          'ul',
          { class: 'onchain-list' },
          [
            'Append-only: records are never changed or deleted.',
            'Idempotent at three levels: NorIA key, bridge database, and the program itself.',
            'Same key with a different payload is refused (409), on chain and in the bridge.',
            'Verification reads program state at a finalized block, not the bridge’s database.',
          ].map((t) => h('li', {}, h('span', { class: 'tick', 'aria-hidden': 'true' }, '✓'), h('span', {}, t))),
        ),
      ),
    ),
    h('h2', { class: 'sr-only' }, 'Next steps'),
    h(
      'div',
      { class: 'quick-links' },
      h(
        'a',
        { class: 'quick', href: '#/punch' },
        h('strong', {}, 'Record a punch →'),
        h('span', {}, 'Send an event and watch it go from pending to finalized.'),
      ),
      h(
        'a',
        { class: 'quick', href: '#/events' },
        h('strong', {}, 'Browse events →'),
        h('span', {}, 'Filter by employee, tenant, status or date.'),
      ),
      h(
        'a',
        { class: 'quick', href: '#/verify' },
        h('strong', {}, 'Verify an event →'),
        h('span', {}, 'Compare the on-chain hash with a fresh one.'),
      ),
    ),
  );

  loadSpec()
    .then((spec) => {
      const b = spec['x-bridge'] ?? {};
      mount(
        factsEl,
        h(
          'div',
          { class: 'fact', id: 'fact-network' },
          h('div', { class: 'fact-label' }, 'Network'),
          h(
            'span',
            { class: `badge ${b.vara_network === 'mainnet' ? 'ok' : 'info'}` },
            `Vara ${b.vara_network ?? 'unknown'}`,
          ),
        ),
        h(
          'div',
          { class: 'fact', id: 'fact-program' },
          h('div', { class: 'fact-label' }, 'Program id'),
          hashView(b.program_id),
          b.program_explorer_url
            ? h('div', {}, externalLink(b.program_explorer_url, 'View on Subscan'))
            : h('div', { class: 'faint' }, 'local node: no public explorer'),
        ),
        h(
          'div',
          { class: 'fact' },
          h('div', { class: 'fact-label' }, 'API base URL'),
          hashView(location.origin, { full: true }),
          h(
            'div',
            {},
            h('a', { href: '#/reference' }, 'API reference'),
            ' · ',
            h('a', { href: '/openapi.json', target: '_blank', rel: 'noopener' }, 'OpenAPI'),
          ),
        ),
      );
    })
    .catch((err) => mount(factsEl, notice('err', `Could not load /openapi.json: ${err.message}`)));

  let timer;
  let alive = true;
  async function refresh() {
    const [health, status] = await Promise.all([
      call('GET', '/health', { auth: false }),
      token.get() ? call('GET', '/v1/status') : Promise.resolve(null),
    ]);
    if (alive) renderStatus(statusEl, status, health, ctx);
  }
  refresh();
  timer = setInterval(refresh, 15_000);
  return () => {
    alive = false;
    clearInterval(timer);
  };
}
