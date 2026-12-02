// Events: the GET /v1/events list with the spec filters and cursor paging, and one event's detail.
import { buildUrl, call, describeFailure, exchangeView, token } from '../api.js';
import { externalLink, formatTime, h, hashView, jsonView, kv, mount, notice, spinner, statusBadge } from '../dom.js';

/** Filters survive moving between the list and a detail page. */
const state = { filters: { limit: '25' }, cursors: [null], page: 0 };

const FILTERS = [
  ['status', 'Status', 'select', ['', 'pending', 'confirmed', 'finalized', 'failed']],
  ['tenant_id', 'Tenant', 'text'],
  ['employee_user_id', 'Employee user id', 'text'],
  ['time_entry_id', 'Time entry id', 'text', null, { inputmode: 'numeric' }],
  ['idempotency_key', 'Idempotency key', 'text'],
  ['from', 'From (your local day)', 'date'],
  ['to', 'To (your local day, inclusive)', 'date'],
  ['limit', 'Per page', 'select', ['10', '25', '50', '100', '200']],
];

/** The first (or last) instant of a `YYYY-MM-DD` day in the user's time zone, as a UTC datetime. */
function localDayBound(day, end) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(end ? new Date(y, m - 1, d + 1).getTime() - 1 : new Date(y, m - 1, d).getTime()).toISOString();
}

function needToken(main, ctx, what) {
  mount(
    main,
    h('div', { class: 'page-head' }, h('div', { class: 'eyebrow' }, 'GET /v1/events'), h('h1', {}, what)),
    notice(
      'info',
      'Reading events needs an API token. ',
      h('button', { type: 'button', class: 'btn btn-sm btn-primary', onclick: ctx.openTokenDialog }, 'Add API token'),
    ),
  );
}

function filterForm(onSearch) {
  const controls = FILTERS.map(([name, label, type, options, extra]) => {
    const id = `f-${name}`;
    const value = state.filters[name] ?? '';
    let control;
    if (type === 'select') {
      control = h(
        'select',
        { id, name },
        options.map((o) => h('option', { value: o, selected: o === value }, o === '' ? 'Any' : o)),
      );
    } else {
      control = h('input', { id, name, type, value, autocomplete: 'off', spellcheck: 'false', ...(extra ?? {}) });
    }
    return h('label', { class: 'field', for: id }, h('span', {}, label), control);
  });
  const form = h(
    'form',
    {
      class: 'card',
      id: 'events-filters',
      'aria-label': 'Filters',
      onsubmit: (e) => {
        e.preventDefault();
        const data = new FormData(form);
        state.filters = Object.fromEntries(
          [...data.entries()].map(([k, v]) => [k, String(v).trim()]).filter(([, v]) => v !== ''),
        );
        state.cursors = [null];
        state.page = 0;
        onSearch();
      },
    },
    h('div', { class: 'form-grid' }, controls),
    h(
      'div',
      { class: 'form-actions' },
      h('button', { type: 'submit', class: 'btn btn-primary' }, 'Search'),
      h(
        'button',
        {
          type: 'button',
          class: 'btn',
          onclick: () => {
            state.filters = { limit: state.filters.limit ?? '25' };
            state.cursors = [null];
            state.page = 0;
            for (const el of form.elements) if (el.name && el.name !== 'limit') el.value = '';
            onSearch();
          },
        },
        'Reset',
      ),
    ),
  );
  return form;
}

function eventsTable(results) {
  if (!results.length) return h('div', { class: 'empty' }, 'No events match these filters.');
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      { class: 'events-table' },
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          ['Status', 'Occurred', 'Employee', 'Type', 'Tenant', 'Idempotency key', 'Block', 'Explorer'].map((c) =>
            h('th', { scope: 'col' }, c),
          ),
        ),
      ),
      h(
        'tbody',
        {},
        results.map((r) => {
          const open = () => (location.hash = `#/events/${r.event_id}`);
          return h(
            'tr',
            {
              tabindex: '0',
              onclick: (e) => !e.target.closest('a,button') && open(),
              onkeydown: (e) => e.key === 'Enter' && open(),
              'aria-label': `Event ${r.idempotency_key}`,
            },
            h('td', {}, statusBadge(r.status)),
            h('td', {}, formatTime(r.occurred_at)),
            h('td', {}, r.employee_user_id),
            h('td', {}, h('code', {}, r.event_type)),
            h('td', { class: 'cell-ellipsis', title: r.tenant_id }, r.tenant_id),
            h('td', { class: 'mono cell-ellipsis', title: r.idempotency_key }, r.idempotency_key),
            h('td', {}, r.chain?.block_number ? `#${r.chain.block_number}` : '—'),
            h('td', {}, r.chain?.explorer_url ? externalLink(r.chain.explorer_url, 'open') : '—'),
          );
        }),
      ),
    ),
  );
}

function renderList(main, ctx) {
  if (!token.get()) return needToken(main, ctx, 'Events');
  const results = h('section', { class: 'card', 'aria-labelledby': 'events-title', 'aria-live': 'polite' });
  let alive = true;
  let run = 0;

  async function load() {
    const mine = ++run;
    mount(results, spinner('Loading events'));
    const { from, to } = state.filters;
    const query = {
      ...state.filters,
      from: from && localDayBound(from, false),
      to: to && localDayBound(to, true),
      cursor: state.cursors[state.page] ?? undefined,
    };
    const url = buildUrl('/v1/events', {}, query);
    const ex = await call('GET', url);
    if (!alive || mine !== run) return;
    if (!ex.ok) {
      mount(results, notice('err', describeFailure(ex)), exchangeView(ex));
      return;
    }
    const { results: rows, next_cursor } = ex.body;
    state.cursors[state.page + 1] = next_cursor;
    mount(
      results,
      h(
        'div',
        { class: 'card-head' },
        h('h2', { id: 'events-title' }, 'Results'),
        h('span', { class: 'faint' }, 'newest first'),
      ),
      eventsTable(rows),
      h(
        'div',
        { class: 'pager' },
        h('span', {}, `Page ${state.page + 1} · ${rows.length} shown`),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-sm',
            disabled: state.page === 0,
            onclick: () => {
              state.page -= 1;
              load();
            },
          },
          '← Previous',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-sm',
            id: 'events-next',
            disabled: !next_cursor,
            onclick: () => {
              state.page += 1;
              load();
            },
          },
          'Next →',
        ),
      ),
      exchangeView(ex),
    );
  }

  mount(
    main,
    h(
      'div',
      { class: 'page-head' },
      h('div', { class: 'eyebrow' }, 'GET /v1/events'),
      h('h1', {}, 'Events'),
      h(
        'p',
        {},
        'Every event the bridge has accepted, with its chain status. Open a row for the full record, the original payload and the on-chain fields.',
      ),
    ),
    filterForm(load),
    results,
  );
  load();
  return () => {
    alive = false;
  };
}

function renderDetail(main, id, ctx) {
  if (!token.get()) return needToken(main, ctx, 'Event');
  let alive = true;
  mount(main, spinner('Loading the event'));
  call('GET', `/v1/events/${encodeURIComponent(id)}`).then((ex) => {
    if (!alive) return;
    const head = h(
      'div',
      { class: 'page-head' },
      h('div', { class: 'eyebrow' }, 'GET /v1/events/{event_id}'),
      h('h1', {}, 'Event'),
      h('p', {}, h('a', { href: '#/events' }, '← Back to events')),
    );
    if (!ex.ok) {
      mount(main, head, notice('err', describeFailure(ex)), exchangeView(ex, { open: true }));
      return;
    }
    const e = ex.body;
    const c = e.chain ?? {};
    const o = e.onchain ?? {};
    mount(
      main,
      head,
      h(
        'div',
        { class: 'grid grid-2' },
        h(
          'section',
          { class: 'card', 'aria-labelledby': 'ev-summary' },
          h(
            'div',
            { class: 'card-head' },
            h('h2', { id: 'ev-summary' }, 'Summary'),
            h('span', { class: 'spacer' }),
            statusBadge(e.status),
          ),
          kv([
            ['Event id', hashView(e.event_id)],
            ['Idempotency key', h('code', {}, e.idempotency_key)],
            ['Tenant', e.tenant_id],
            ['Employee', e.employee_user_id],
            ['Kind / type', h('span', {}, h('code', {}, e.event_kind), ' / ', h('code', {}, e.event_type))],
            ['Occurred', formatTime(e.occurred_at)],
            ['Recorded', formatTime(e.recorded_at)],
            ['Submitted', formatTime(e.submitted_at)],
            ['Finalized', formatTime(e.finalized_at)],
            ['Attempts', String(e.attempts)],
            e.error ? ['Last error', `${e.error.code}: ${e.error.message ?? ''}`] : null,
          ]),
        ),
        h(
          'section',
          { class: 'card', 'aria-labelledby': 'ev-chain' },
          h('div', { class: 'card-head' }, h('h2', { id: 'ev-chain' }, 'On chain')),
          kv([
            ['Payload hash', hashView(e.payload_hash)],
            ['Block', c.block_number ? `#${c.block_number}` : null],
            ['Block hash', c.block_hash ? hashView(c.block_hash) : null],
            ['Extrinsic', c.extrinsic_hash ? hashView(c.extrinsic_hash) : null],
            ['Gear message', c.message_id ? hashView(c.message_id) : null],
            ['Program', hashView(c.program_id)],
            ['Record seq', o.seq !== null && o.seq !== undefined ? String(o.seq) : null],
            [
              'Gear block height',
              o.gear_block_height !== null && o.gear_block_height !== undefined ? String(o.gear_block_height) : null,
            ],
            ['Employee id hash', hashView(o.employee_id_hash)],
            ['Event type code', o.event_type_code !== undefined ? String(o.event_type_code) : null],
            [
              'Explorer',
              c.explorer_url
                ? externalLink(
                    c.explorer_url,
                    c.explorer_url.includes('subscan') ? 'View on Subscan' : 'View in block explorer',
                  )
                : null,
            ],
          ]),
          h(
            'div',
            { class: 'form-actions' },
            h('a', { class: 'btn btn-primary', href: `#/verify/${e.event_id}` }, 'Verify on chain →'),
          ),
        ),
      ),
      h(
        'section',
        { class: 'card', 'aria-labelledby': 'ev-payload' },
        h(
          'div',
          { class: 'card-head' },
          h('h2', { id: 'ev-payload' }, 'Original payload'),
          h('span', { class: 'faint' }, 'as NorIA sent it; this is what is hashed'),
        ),
        jsonView(e.payload),
      ),
      h('div', { class: 'card' }, exchangeView(ex)),
    );
  });
  return () => {
    alive = false;
  };
}

export function renderEvents(main, args, ctx) {
  return args[0] ? renderDetail(main, args[0], ctx) : renderList(main, ctx);
}
