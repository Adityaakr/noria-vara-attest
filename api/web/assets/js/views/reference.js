// API reference, rendered from /openapi.json, with a live "Send request" panel per operation.
import { buildUrl, call, curlFor, exchangeView, loadSpec, token } from '../api.js';
import { codeBlock, h, jsonView, mount, notice, prose, spinner } from '../dom.js';
import { demoExample, freshExample, mainnetGuard } from '../sample.js';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function operations(spec) {
  const ops = [];
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const method of METHODS) {
      if (item[method]) ops.push({ path, method: method.toUpperCase(), op: item[method] });
    }
  }
  return ops;
}

function resolve(spec, schema) {
  if (schema?.$ref) return spec.components.schemas[schema.$ref.split('/').pop()];
  return schema;
}

function typeLabel(schema) {
  if (!schema) return '';
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(' | ');
  const t = Array.isArray(schema.type) ? schema.type.join(' | ') : (schema.type ?? 'any');
  const range = [
    schema.minimum !== undefined ? `≥ ${schema.minimum}` : null,
    schema.maximum !== undefined ? `≤ ${schema.maximum}` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return `${t}${schema.format ? ` (${schema.format})` : ''}${range ? ` ${range}` : ''}${schema.default !== undefined ? ` · default ${schema.default}` : ''}`;
}

const isPublic = (spec, op) =>
  Array.isArray(op.security) ? op.security.length === 0 : (spec.security ?? []).length === 0;

function paramsTable(params) {
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      {},
      h(
        'thead',
        {},
        h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'In'), h('th', {}, 'Type'), h('th', {}, 'Description')),
      ),
      h(
        'tbody',
        {},
        params.map((p) =>
          h(
            'tr',
            {},
            h('td', {}, h('code', {}, p.name), p.required ? h('span', { class: 'faint' }, ' required') : null),
            h('td', { class: 'muted' }, p.in),
            h('td', { class: 'mono muted' }, typeLabel(p.schema)),
            h('td', {}, prose(p.description)),
          ),
        ),
      ),
    ),
  );
}

function responsesView(spec, op) {
  return h(
    'div',
    { class: 'responses' },
    Object.entries(op.responses ?? {}).map(([code, res]) => {
      const content = res.content?.['application/json'];
      const examples = content?.examples
        ? Object.values(content.examples).map((e) => [e.summary, e.value])
        : content?.example !== undefined
          ? [[null, content.example]]
          : [];
      const firstLine = String(res.description ?? '')
        .split('\n')[0]
        .replace(/`/g, '');
      const schemaName = content?.schema?.$ref?.split('/').pop();
      return h(
        'details',
        { class: 'response' },
        h('summary', {}, h('span', { class: `http s${code[0]}` }, code), h('span', { class: 'muted' }, firstLine)),
        h(
          'div',
          { class: 'response-body' },
          h('div', { class: 'response-desc' }, prose(res.description)),
          schemaName ? h('div', { class: 'faint' }, 'Schema: ', h('code', {}, schemaName)) : null,
          res.headers
            ? h(
                'div',
                { class: 'faint' },
                'Headers: ',
                Object.keys(res.headers).map((k) => h('code', {}, k)),
              )
            : null,
          examples.map(([name, value]) =>
            h('div', {}, name && examples.length > 1 ? h('div', { class: 'code-label' }, name) : null, jsonView(value)),
          ),
        ),
      );
    }),
  );
}

function tryPanel(spec, { path, method, op }) {
  const network = spec['x-bridge']?.vara_network;
  const params = op.parameters ?? [];
  const inputs = {};
  const fields = params.map((p) => {
    const id = `try-${op.operationId}-${p.name}`;
    let input;
    if (p.schema?.enum) {
      input = h(
        'select',
        { id, name: p.name },
        h('option', { value: '' }, p.required ? 'Choose…' : '(not set)'),
        p.schema.enum.map((v) => h('option', { value: v }, v)),
      );
    } else {
      input = h('input', {
        id,
        name: p.name,
        type: 'text',
        placeholder: p.example !== undefined ? String(p.example) : p.in === 'query' ? 'optional' : '',
        spellcheck: 'false',
        autocomplete: 'off',
      });
    }
    inputs[p.name] = { input, param: p };
    return h('label', { class: 'field', for: id }, h('span', {}, p.name, p.required ? ' *' : ''), input);
  });

  const reqBody = op.requestBody?.content?.['application/json'];
  let bodyArea = null;
  if (reqBody) {
    const example = op.operationId === 'saveEvent' ? demoExample(reqBody.example) : reqBody.example;
    bodyArea = h('textarea', {
      id: `try-${op.operationId}-body`,
      rows: 16,
      spellcheck: 'false',
      'aria-label': 'Request body (JSON)',
    });
    bodyArea.value = JSON.stringify(example, null, 2);
  }

  const guard = method === 'POST' ? mainnetGuard(network) : null;
  const out = h('div', { class: 'stack', 'aria-live': 'polite' });
  const needsToken = !isPublic(spec, op);

  function collect() {
    const pathParams = {};
    const query = {};
    const headers = {};
    for (const { input, param } of Object.values(inputs)) {
      const v = input.value.trim();
      if (param.in === 'path') pathParams[param.name] = v;
      else if (param.in === 'query') query[param.name] = v;
      else if (param.in === 'header' && v) headers[param.name] = v;
    }
    return { url: buildUrl(path, pathParams, query), headers, pathParams };
  }

  async function send(e) {
    e.preventDefault();
    const { url, headers, pathParams } = collect();
    const missing = params.filter((p) => p.in === 'path' && !pathParams[p.name]);
    if (missing.length) {
      mount(out, notice('warn', `Fill in ${missing.map((p) => p.name).join(', ')} first.`));
      return;
    }
    if (needsToken && !token.get()) {
      mount(
        out,
        notice(
          'warn',
          'This endpoint needs an API token. Add one with the “Add API token” button at the top, then send again.',
        ),
      );
      return;
    }
    const blocked = guard?.blocked();
    if (blocked) {
      mount(out, notice('warn', blocked));
      return;
    }
    let body;
    if (bodyArea) {
      try {
        body = JSON.stringify(JSON.parse(bodyArea.value));
      } catch (err) {
        mount(out, notice('err', `The body is not valid JSON: ${err.message}`));
        return;
      }
    }
    button.disabled = true;
    mount(
      out,
      spinner(
        method === 'POST' ? 'Waiting for the chain… (up to 30 s; add Prefer: respond-async to skip)' : 'Sending…',
      ),
    );
    const ex = await call(method, url, { body, headers, auth: needsToken });
    button.disabled = false;
    mount(out, exchangeView(ex, { open: true, title: 'Response' }));
    if (bodyArea && op.operationId === 'saveEvent' && ex.ok) {
      // Next send gets a new key, so it records a new event instead of repeating this one.
      const next = freshExample(JSON.parse(bodyArea.value));
      bodyArea.value = JSON.stringify(next, null, 2);
    }
  }

  const button = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Send request');
  const curlBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn',
      onclick: () => {
        const { url, headers } = collect();
        let body;
        if (bodyArea) {
          try {
            body = JSON.stringify(JSON.parse(bodyArea.value));
          } catch {
            body = bodyArea.value;
          }
        }
        const curl = curlFor(method, url, { body, headers, auth: needsToken });
        mount(out, codeBlock(curl, { label: 'curl (export NORIA_TOKEN first)', copy: curl }));
      },
    },
    'Show curl',
  );

  return h(
    'form',
    { class: 'try', onsubmit: send, 'aria-label': `Try ${method} ${path}` },
    h(
      'div',
      { class: 'try-title' },
      h('span', { 'aria-hidden': 'true' }, '▶'),
      'Try it against this bridge',
      needsToken ? h('span', { class: 'lock' }, '🔒 needs token') : h('span', { class: 'lock' }, 'public'),
    ),
    fields.length ? h('div', { class: 'form-grid' }, fields) : null,
    bodyArea
      ? h(
          'div',
          { class: 'field' },
          h(
            'span',
            {},
            'Request body',
            op.operationId === 'saveEvent'
              ? h('small', {}, ' · spec example under the demo tenant, with a fresh idempotency key')
              : null,
          ),
          bodyArea,
        )
      : null,
    guard?.el,
    h('div', { class: 'form-actions' }, button, curlBtn),
    out,
  );
}

function operationCard(spec, entry) {
  const { path, method, op } = entry;
  const pub = isPublic(spec, op);
  const reqBody = op.requestBody?.content?.['application/json'];
  return h(
    'section',
    { class: 'card op', id: `op-${op.operationId}`, 'aria-labelledby': `op-${op.operationId}-title` },
    h(
      'div',
      { class: 'op-head' },
      h('span', { class: `method ${method.toLowerCase()}` }, method),
      h('span', { class: 'path' }, path),
      h('span', { class: 'spacer' }),
      pub ? h('span', { class: 'badge plain' }, 'Public') : h('span', { class: 'badge plain' }, '🔒 Bearer token'),
    ),
    h('h2', { class: 'op-summary', id: `op-${op.operationId}-title` }, op.summary),
    prose(op.description),
    (op.parameters ?? []).length
      ? [h('div', { class: 'op-section-title' }, 'Parameters'), paramsTable(op.parameters)]
      : null,
    reqBody
      ? [
          h(
            'div',
            { class: 'op-section-title' },
            'Request body',
            reqBody.schema?.$ref ? h('span', { class: 'faint' }, ` · ${reqBody.schema.$ref.split('/').pop()}`) : null,
          ),
          schemaFields(spec, resolve(spec, reqBody.schema)),
          h('div', { class: 'code-label' }, 'Example'),
          jsonView(reqBody.example),
        ]
      : null,
    h('div', { class: 'op-section-title' }, 'Responses'),
    responsesView(spec, op),
    tryPanel(spec, entry),
  );
}

function schemaFields(spec, schema) {
  if (!schema?.properties) return null;
  const required = new Set(schema.required ?? []);
  return h(
    'details',
    { class: 'response' },
    h('summary', {}, h('span', { class: 'muted' }, `Fields (${Object.keys(schema.properties).length})`)),
    h(
      'div',
      { class: 'response-body' },
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Field'), h('th', {}, 'Type'), h('th', {}, 'Notes'))),
          h(
            'tbody',
            {},
            Object.entries(schema.properties).map(([name, prop]) => {
              const p = resolve(spec, prop);
              const type =
                p.const !== undefined
                  ? JSON.stringify(p.const)
                  : p.anyOf
                    ? p.anyOf.map((s) => typeLabel(s)).join(' | ')
                    : typeLabel(p);
              return h(
                'tr',
                {},
                h(
                  'td',
                  {},
                  h('code', {}, name),
                  required.has(name) ? h('span', { class: 'faint' }, ' required') : null,
                ),
                h('td', { class: 'mono muted' }, type),
                h('td', {}, prose(p.description ?? '')),
              );
            }),
          ),
        ),
      ),
    ),
  );
}

export function renderReference(main, args) {
  let alive = true;
  mount(main, spinner('Loading the OpenAPI document'));
  loadSpec()
    .then((spec) => {
      if (!alive) return;
      const ops = operations(spec);
      const tags = spec.tags ?? [];
      const byTag = tags.map((t) => ({ tag: t, ops: ops.filter((o) => (o.op.tags ?? [])[0] === t.name) }));
      mount(
        main,
        h(
          'div',
          { class: 'page-head' },
          h('div', { class: 'eyebrow' }, `OpenAPI ${spec.openapi} · v${spec.info.version}`),
          h('h1', {}, spec.info.title),
          prose(spec.info.description),
          h(
            'div',
            { class: 'row' },
            h(
              'a',
              { class: 'btn btn-sm', href: '/openapi.json', target: '_blank', rel: 'noopener' },
              'Open openapi.json ↗',
            ),
            token.get()
              ? h('span', { class: 'badge ok' }, 'Token set: requests are authenticated')
              : h('span', { class: 'badge warn' }, 'No token: only public endpoints will answer'),
          ),
        ),
        h(
          'div',
          { class: 'ref-layout' },
          h(
            'nav',
            { class: 'ref-toc', 'aria-label': 'Endpoints' },
            byTag.map(({ tag, ops: list }) => [
              h('div', { class: 'toc-tag' }, tag.name),
              list.map(({ path, method, op }) =>
                h(
                  'a',
                  { href: `#/reference/${op.operationId}` },
                  h('span', { class: `method ${method.toLowerCase()}` }, method),
                  h('span', { class: 'toc-path', title: path }, path),
                ),
              ),
            ]),
          ),
          h(
            'div',
            { class: 'stack' },
            byTag.map(({ tag, ops: list }) => [
              h('h2', { class: 'eyebrow' }, tag.name, h('span', { class: 'faint' }, ` — ${tag.description}`)),
              list.map((entry) => operationCard(spec, entry)),
            ]),
          ),
        ),
      );
      if (args[0]) document.getElementById(`op-${args[0]}`)?.scrollIntoView({ block: 'start' });
    })
    .catch((err) => {
      if (alive) mount(main, notice('err', `Could not load /openapi.json: ${err.message}`));
    });
  return () => {
    alive = false;
  };
}
