// Auditor view of GET /v1/events/{id}/verify: the verdict, the two hashes side by side, and each check.
import { call, describeFailure, exchangeView, lastEvent, token } from '../api.js';
import { externalLink, h, hashView, kv, mount, notice, prose, spinner } from '../dom.js';

const CHECK_LABELS = {
  stored_hash_matches_payload: 'Stored hash matches the stored payload',
  onchain_record_found: 'Record found in program state',
  chain_hash_matches_payload: 'On-chain hash matches the payload',
  employee_id_hash_matches: 'Employee id hash matches',
  event_type_code_matches: 'Event type code matches',
  occurred_at_matches: 'Event time matches',
  anchored_block_matches_gear_height: 'Anchoring block matches Gear’s block counter',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hashRow(label, value, match) {
  return h(
    'div',
    { class: 'hash-row' },
    h('span', { class: 'label' }, label),
    value ? h('code', {}, value) : h('span', { class: 'faint' }, 'not on chain'),
    match === null ? h('span') : h('span', { class: `match ${match ? 'yes' : 'no'}` }, match ? '✓ match' : '× differs'),
  );
}

function result(v) {
  const hashesMatch = v.payload_hash_on_chain !== null && v.payload_hash_on_chain === v.payload_hash_recomputed;
  const failed = Object.entries(v.checks ?? {}).filter(([, ok]) => !ok).length;
  return h(
    'div',
    { class: 'stack' },
    h(
      'div',
      { class: `verdict ${v.valid ? 'valid' : 'invalid'}`, id: 'verify-verdict', role: 'status' },
      h('span', { class: 'verdict-icon', 'aria-hidden': 'true' }, v.valid ? '✓' : '×'),
      h(
        'div',
        {},
        h('h2', {}, v.valid ? 'Valid' : 'Not valid'),
        h(
          'p',
          {},
          v.valid
            ? `The record in the Vara program matches this event. Checked at finalized block #${v.checked_at_block?.number}.`
            : `${failed} of ${Object.keys(v.checks ?? {}).length} checks failed.`,
        ),
      ),
    ),
    h(
      'section',
      { class: 'card', 'aria-labelledby': 'verify-hashes' },
      h('div', { class: 'card-head' }, h('h2', { id: 'verify-hashes' }, 'Payload hash')),
      h(
        'div',
        { class: 'hash-compare' },
        hashRow('On chain', v.payload_hash_on_chain, hashesMatch),
        hashRow('Recomputed now', v.payload_hash_recomputed, hashesMatch),
      ),
      h(
        'p',
        { class: 'faint' },
        'Recomputed: SHA-256 of the stored payload as RFC 8785 canonical JSON. On chain: read from the program with the Sails query Attest/GetRecord.',
      ),
    ),
    h(
      'div',
      { class: 'grid grid-2' },
      h(
        'section',
        { class: 'card', 'aria-labelledby': 'verify-anchor' },
        h('div', { class: 'card-head' }, h('h2', { id: 'verify-anchor' }, 'Anchoring')),
        kv([
          [
            'Anchored block',
            v.anchored_at_block !== null ? h('span', { id: 'verify-block' }, `#${v.anchored_at_block}`) : null,
          ],
          ['Gear block height', v.gear_block_height !== null ? String(v.gear_block_height) : null],
          ['State root', v.program_state_root ? hashView(v.program_state_root) : null],
          [
            'Checked at',
            v.checked_at_block
              ? h('span', {}, `#${v.checked_at_block.number} `, hashView(v.checked_at_block.hash))
              : null,
          ],
          ['Program', hashView(v.program_id)],
          ['Network', v.vara_network],
          [
            'Explorer',
            v.explorer_url
              ? h(
                  'span',
                  { id: 'verify-explorer' },
                  externalLink(
                    v.explorer_url,
                    v.explorer_url.includes('subscan') ? 'View extrinsic on Subscan' : 'View in block explorer',
                  ),
                )
              : null,
          ],
        ]),
      ),
      h(
        'section',
        { class: 'card', 'aria-labelledby': 'verify-checks' },
        h('div', { class: 'card-head' }, h('h2', { id: 'verify-checks' }, 'Checks')),
        h(
          'ul',
          { class: 'checks' },
          Object.entries(v.checks ?? {}).map(([name, ok]) =>
            h(
              'li',
              {},
              h('span', { class: ok ? 'yes' : 'no', 'aria-hidden': 'true' }, ok ? '✓' : '×'),
              h('span', {}, CHECK_LABELS[name] ?? name, h('span', { class: 'sr-only' }, ok ? ' passed' : ' failed')),
            ),
          ),
        ),
      ),
    ),
    v.notes
      ? h(
          'section',
          { class: 'card', 'aria-labelledby': 'verify-notes' },
          h('h2', { id: 'verify-notes' }, 'Notes'),
          prose(v.notes),
        )
      : null,
  );
}

export function renderVerify(main, args, ctx) {
  let alive = true;
  let runs = 0;
  const out = h('div', { class: 'stack', id: 'verify-out', 'aria-live': 'polite' });
  const input = h('input', {
    id: 'verify-id',
    name: 'event_id',
    placeholder: 'event_id, e.g. 4f4a0764-4e59-47b6-8064-13085081af28',
    autocomplete: 'off',
    spellcheck: 'false',
    value: args[0] ?? lastEvent.get(),
  });

  async function run(id) {
    const mine = ++runs;
    if (!token.get()) {
      mount(
        out,
        notice(
          'info',
          'Verifying needs an API token. ',
          h(
            'button',
            { type: 'button', class: 'btn btn-sm btn-primary', onclick: ctx.openTokenDialog },
            'Add API token',
          ),
        ),
      );
      return;
    }
    if (!UUID.test(id)) {
      mount(out, notice('warn', 'Enter an event_id (a UUID). You can find one in Events.'));
      return;
    }
    mount(out, spinner('Reading the program state at the latest finalized block'));
    const ex = await call('GET', `/v1/events/${encodeURIComponent(id)}/verify`);
    if (!alive || mine !== runs) return;
    if (!ex.ok) {
      mount(out, notice('err', describeFailure(ex)), exchangeView(ex, { open: true }));
      return;
    }
    mount(out, result(ex.body), exchangeView(ex));
  }

  const form = h(
    'form',
    {
      class: 'card',
      onsubmit: (e) => {
        e.preventDefault();
        const id = input.value.trim();
        if (location.hash !== `#/verify/${id}` && UUID.test(id)) history.replaceState(null, '', `#/verify/${id}`);
        run(id);
      },
    },
    h(
      'div',
      { class: 'row' },
      h('label', { class: 'field', for: 'verify-id' }, h('span', {}, 'Event id')),
      h('span', { class: 'spacer' }),
    ),
    h(
      'div',
      { class: 'row' },
      h('div', { class: 'field', id: 'verify-input-wrap' }, input),
      h('button', { type: 'submit', class: 'btn btn-primary', id: 'verify-submit' }, 'Verify'),
    ),
  );

  mount(
    main,
    h(
      'div',
      { class: 'page-head' },
      h('div', { class: 'eyebrow' }, 'GET /v1/events/{event_id}/verify'),
      h('h1', {}, 'Verify an event'),
      h(
        'p',
        {},
        'Reads the record straight from the Vara program state at the latest finalized block and compares it with a fresh hash of the stored payload. Nothing here trusts the bridge’s database alone.',
      ),
    ),
    form,
    out,
  );
  if (args[0]) run(args[0]);
  return () => {
    alive = false;
  };
}
