/**
 * TCP proxy between the bridge and a Vara node that can simulate network outages (used by
 * scripts/e2e-local.sh for the reconnect check).
 *
 * Environment: PROXY_PORT (where the bridge connects), TARGET_HOST (127.0.0.1), TARGET_PORT (the
 * node's RPC port), CONTROL_PORT (HTTP control).
 *
 * Modes, set with `POST http://127.0.0.1:$CONTROL_PORT/mode/<mode>`:
 *   forward    pass traffic through (default)
 *   refuse     close every connection, open or new (like a DNS failure or a refused connection)
 *   blackhole  open connections go silent and new ones hang (like a dead link without resets)
 * Leaving `refuse` or `blackhole` closes the connections that were open during the outage.
 */
import { createServer as createHttpServer } from 'node:http';
import net from 'node:net';

type Mode = 'forward' | 'refuse' | 'blackhole';

const PROXY_PORT = Number(process.env['PROXY_PORT'] ?? 9950);
const TARGET_HOST = process.env['TARGET_HOST'] ?? '127.0.0.1';
const TARGET_PORT = Number(process.env['TARGET_PORT'] ?? 9944);
const CONTROL_PORT = Number(process.env['CONTROL_PORT'] ?? 9951);

let mode: Mode = 'forward';
const pairs = new Set<{ client: net.Socket; upstream: net.Socket | null }>();

function close(pair: { client: net.Socket; upstream: net.Socket | null }) {
  pair.client.destroy();
  pair.upstream?.destroy();
  pairs.delete(pair);
}

const proxy = net.createServer((client) => {
  const pair: { client: net.Socket; upstream: net.Socket | null } = { client, upstream: null };
  pairs.add(pair);
  client.on('error', () => close(pair));
  client.on('close', () => close(pair));
  if (mode === 'refuse') return close(pair);
  if (mode === 'blackhole') return client.pause(); // accept and never answer
  const upstream = net.connect(TARGET_PORT, TARGET_HOST);
  pair.upstream = upstream;
  upstream.on('error', () => close(pair));
  upstream.on('close', () => close(pair));
  client.pipe(upstream);
  upstream.pipe(client);
});

function setMode(next: Mode) {
  const previous = mode;
  mode = next;
  if (next === 'refuse' || (next === 'forward' && previous !== 'forward')) {
    for (const pair of [...pairs]) close(pair);
  } else if (next === 'blackhole') {
    for (const { client, upstream } of pairs) {
      client.unpipe();
      upstream?.unpipe();
      client.pause();
      upstream?.pause();
    }
  }
  console.log(JSON.stringify({ ts: new Date().toISOString(), msg: 'proxy mode', mode: next, previous }));
}

const control = createHttpServer((req, res) => {
  const match = /^\/mode\/(forward|refuse|blackhole)$/.exec(req.url ?? '');
  if (req.method === 'POST' && match) {
    setMode(match[1] as Mode);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ mode }));
  } else if (req.method === 'GET' && req.url === '/mode') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ mode }));
  } else {
    res.writeHead(404).end();
  }
});

proxy.listen(PROXY_PORT, '127.0.0.1', () =>
  control.listen(CONTROL_PORT, '127.0.0.1', () =>
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        msg: 'proxy listening',
        proxy_port: PROXY_PORT,
        target: `${TARGET_HOST}:${TARGET_PORT}`,
        control_port: CONTROL_PORT,
      }),
    ),
  ),
);
