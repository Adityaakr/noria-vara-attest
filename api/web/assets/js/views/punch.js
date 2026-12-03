// "Record a punch": builds a saveevent body, sends it async, and follows it to finality.
import { call, describeFailure, exchangeView, lastEvent, loadSpec, token } from '../api.js';
import { externalLink, formatTime, h, hashView, jsonView, kv, mount, notice } from '../dom.js';
import {
  DEMO_TENANT,
  EVENT_TYPES,
  buildEvent,
  freshTimeEntryId,
  localInputToUtc,
  mainnetGuard,
  nowLocalInput,
} from '../sample.js';

const POLL_MS = 2_000;
const POLL_LIMIT_MS = 5 * 60_000;

function input(name, label, value, attrs = {}) {
  const id = `punch-${name}`;
  return h(
    'label',
    { class: 'field', for: id },
    h('span', {}, label),
    h('input', { id, name, value, autocomplete: 'off', spellcheck: 'false', ...attrs }),
  );
}

function timeline(row, lastState) {
  const order = ['pending', 'confirmed', 'finalized'];
  const failed = row?.status === 'failed';
  const reached = row ? order.indexOf(failed ? lastState : row.status) : -1;
  const steps = [
    [
      'Accepted by the bridge',
      row?.event_id ? `event ${row.event_id.slice(0, 8)}… stored, hash computed` : 'validating and hashing',
    ],
    [
      'Included in a block',
      row?.chain?.block_number ? `block #${row.chain.block_number}` : 'voucher-paid message sent to the program',
    ],
    ['Finalized', row?.finalized_at ? formatTime(row.finalized_at) : 'final once GRANDPA finalizes the block'],
  ];
  return h(
    'ol',
    { class: 'timeline', 'aria-label': 'Progress' },
    steps.map(([title, sub], i) => {
      const cls = i <= reached ? 'done' : i === reached + 1 ? (failed ? 'failed' : 'active') : '';
      const sr = { done: ' (done)', active: ' (in progress)', failed: ' (failed)' }[cls];
      return h(
        'li',
        { class: cls },
        h('span', { class: 'dot', 'aria-hidden': 'true' }, cls === 'done' ? '✓' : cls === 'failed' ? '×' : ''),
        h(
          'div',
          {},
          h('div', { class: 't-title' }, title, sr ? h('span', { class: 'sr-only' }, sr) : null),
          h('div', { class: 't-sub' }, sub),
        ),
      );
    }),
  );
}

function resultCard(row) {
  const chain = row.chain ?? {};
  return h(
    'div',
    { class: 'stack' },
    kv([
      ['Status', h('span', { class: `badge ${row.status}`, id: 'punch-status' }, row.status)],
      ['Event id', hashView(row.event_id)],
      ['Idempotency key', h('code', { id: 'punch-key' }, row.idempotency_key)],
      ['Payload hash', hashView(row.payload_hash)],
      ['Block', chain.block_number ? h('span', { id: 'punch-block' }, `#${chain.block_number}`) : null],
      ['Block hash', chain.block_hash ? hashView(chain.block_hash) : null],
      ['Extrinsic', chain.extrinsic_hash ? hashView(chain.extrinsic_hash) : null],
      ['Gear message', chain.message_id ? hashView(chain.message_id) : null],
      [
        'Explorer',
        chain.explorer_url
          ? h(
              'span',
              { id: 'punch-explorer' },
              externalLink(
                chain.explorer_url,
                chain.explorer_url.includes('subscan') ? 'View on Subscan' : 'View in block explorer',
              ),
            )
          : null,
      ],
      ['Attempts', row.attempts !== undefined ? String(row.attempts) : null],
      row.error ? ['Last error', h('span', {}, `${row.error.code}: ${row.error.message ?? ''}`)] : null,
    ]),
    h(
      'div',
      { class: 'row' },
      h('a', { class: 'btn btn-primary', href: `#/verify/${row.event_id}`, id: 'punch-verify' }, 'Verify on chain →'),
      h('a', { class: 'btn', href: `#/events/${row.event_id}` }, 'Event details'),
    ),
  );
}

export function renderPunch(main, _args, ctx) {
  let alive = true;
  let run = 0;
  const guardSlot = h('div');
  let guard = mainnetGuard(undefined);

  const typeSelect = h(
    'select',
    { id: 'punch-event_type', name: 'event_type' },
    EVENT_TYPES.map(([v, l]) => h('option', { value: v }, `${l} (${v})`)),
  );
  const form = h(
    'form',
    { class: 'card', id: 'punch-form', 'aria-labelledby': 'punch-form-title', novalidate: true },
    h('div', { class: 'card-head' }, h('h2', { id: 'punch-form-title' }, 'Punch details')),
    h(
      'div',
      { class: 'form-grid' },
      input('tenant_id', 'Tenant', DEMO_TENANT, { required: true, maxlength: 256 }),
      input('user_id', 'Employee user id', '441', { required: true }),
      input('display_name', 'Employee name', 'María López', { required: true, maxlength: 512 }),
      input('employee_number', 'Employee number', '1042'),
      h('label', { class: 'field', for: 'punch-event_type' }, h('span', {}, 'Event type'), typeSelect),
      input('occurred_at', 'Time (your local time)', nowLocalInput(), {
        type: 'datetime-local',
        step: '1',
        required: true,
      }),
      input('device_code', 'Device code', 'CONSOLE-01'),
    ),
    h(
      'p',
      { class: 'faint' },
      'A new ',
      h('code', {}, 'time_entry_id'),
      ' and idempotency key (',
      h('code', {}, 'console:hr:time_entry:…:v1'),
      ') are made for every punch, so console punches never collide with NorIA’s keys.',
    ),
    guardSlot,
    h(
      'div',
      { class: 'form-actions' },
      h('button', { type: 'submit', class: 'btn btn-primary', id: 'punch-submit' }, 'Record punch'),
      h(
        'span',
        { class: 'faint' },
        'Sent with ',
        h('code', {}, 'Prefer: respond-async'),
        ', then followed with ',
        h('code', {}, 'GET /v1/events/{id}'),
        '.',
      ),
    ),
  );
  const preview = h('div');
  const progress = h('div', { class: 'stack', id: 'punch-progress', 'aria-live': 'polite' });

  let timeEntryId = freshTimeEntryId();
  function currentBody() {
    const val = (n) => form.querySelector(`[name="${n}"]`).value.trim();
    return buildEvent({
      tenantId: val('tenant_id'),
      userId: val('user_id'),
      displayName: val('display_name'),
      employeeNumber: val('employee_number'),
      eventType: val('event_type'),
      occurredAt: localInputToUtc(val('occurred_at')),
      deviceCode: val('device_code'),
      timeEntryId,
    });
  }
  /** After a send the preview shows the body that was sent; the next edit or send gets a new key. */
  let sent = false;
  const previewTitle = h('h2', { id: 'punch-body-title' }, 'Request body');
  const updatePreview = () => {
    if (sent) {
      timeEntryId = freshTimeEntryId();
      sent = false;
    }
    previewTitle.textContent = 'Request body';
    mount(preview, jsonView(currentBody()));
  };
  form.addEventListener('input', updatePreview);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const mine = ++run;
    const stale = () => !alive || mine !== run;
    if (!token.get()) {
      mount(
        progress,
        notice(
          'warn',
          'Recording a punch needs an API token. ',
          h(
            'button',
            { type: 'button', class: 'btn btn-sm btn-primary', onclick: ctx.openTokenDialog },
            'Add API token',
          ),
        ),
      );
      return;
    }
    const blocked = guard.blocked();
    if (blocked) {
      mount(progress, notice('warn', blocked));
      return;
    }
    if (sent) updatePreview();
    const body = currentBody();
    mount(preview, jsonView(body));
    previewTitle.textContent = 'Request body sent';
    for (const el of form.elements) el.disabled = true;
    mount(progress, h('div', { class: 'card' }, timeline(null, null)));
    progress.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const ex = await call('POST', '/v1/saveevent', { body, headers: { Prefer: 'respond-async' } });
    // The next punch gets a new key, whatever happened to this one.
    sent = true;
    for (const el of form.elements) el.disabled = false;
    if (stale()) return;
    if (!ex.ok) {
      mount(
        progress,
        h('div', { class: 'card stack' }, notice('err', describeFailure(ex)), exchangeView(ex, { open: true })),
      );
      return;
    }
    const saved = ex.body;
    lastEvent.set(saved.event_id);
    const exchanges = [ex];
    let row = saved;
    let lastState = saved.status;
    let pollFailure = null;
    const started = Date.now();

    const draw = () => {
      const state = row.status;
      if (state !== 'failed') lastState = state;
      mount(
        progress,
        h(
          'div',
          { class: 'card stack' },
          h(
            'div',
            { class: 'card-head' },
            h('h2', {}, 'Your punch'),
            h('span', { class: 'spacer' }),
            state === 'finalized'
              ? h('span', { class: 'badge finalized' }, 'finalized')
              : state === 'failed'
                ? h('span', { class: 'badge failed' }, 'failed')
                : h('span', { class: 'badge pending' }, 'waiting for the chain'),
          ),
          pollFailure ? notice('err', `Could not read the event: ${pollFailure}`) : null,
          timeline(row, lastState),
          resultCard(row),
          exchanges.map((x, i) => exchangeView(x, { title: i === 0 ? 'Submit' : 'Latest poll' })),
        ),
      );
    };
    draw();

    while (row.status !== 'finalized' && row.status !== 'failed' && Date.now() - started < POLL_LIMIT_MS) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      if (stale()) return;
      const poll = await call('GET', `/v1/events/${saved.event_id}`);
      if (stale()) return;
      exchanges[1] = poll;
      pollFailure = poll.ok ? null : describeFailure(poll);
      if (poll.ok) row = poll.body;
      draw();
    }
    if (row.status !== 'finalized' && row.status !== 'failed') {
      progress.prepend(
        notice(
          'warn',
          pollFailure
            ? 'Stopped checking after 5 minutes because the event could not be read. Check it later in Events.'
            : 'Still not final after 5 minutes. The bridge keeps retrying; check the event later in Events.',
        ),
      );
    }
  });

  mount(
    main,
    h(
      'div',
      { class: 'page-head' },
      h('div', { class: 'eyebrow' }, 'POST /v1/saveevent'),
      h('h1', {}, 'Record a punch'),
      h(
        'p',
        {},
        'Fill in a clock event the way NorIA would send it. The console builds a valid saveevent body, sends it, and shows it moving from pending to finalized, with the block, extrinsic and explorer link.',
      ),
    ),
    h(
      'div',
      { class: 'split' },
      h('div', { class: 'stack' }, form, progress),
      h(
        'section',
        { class: 'card', 'aria-labelledby': 'punch-body-title' },
        h('div', { class: 'card-head' }, previewTitle, h('span', { class: 'faint' }, 'hashed as RFC 8785 JSON')),
        preview,
      ),
    ),
  );
  updatePreview();
  if (!token.get())
    progress.appendChild(
      notice('info', 'You can fill in the form and see the request body now. Sending it needs an API token.'),
    );

  loadSpec()
    .then((spec) => {
      guard = mainnetGuard(spec['x-bridge']?.vara_network);
      if (guard.el) mount(guardSlot, guard.el);
    })
    .catch(() => undefined);

  return () => {
    alive = false;
  };
}
