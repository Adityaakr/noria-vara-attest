import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ChainConnection, ChainUnreachableError, openWithRetry, type ConnectionOptions } from '../src/connection.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A network the fake clients talk through. Like the polkadot provider on Node's WebSocket, a client
 * that lost its connection stays broken after the network is back: only a new client works.
 */
function network() {
  const net = {
    up: true,
    opens: 0,
    openAttemptsAt: [] as number[],
    /** New clients open but never answer a probe (the node drops them right after the handshake). */
    stillborn: false,
    clients: [] as { id: number; broken: boolean; closed: boolean; disconnect(): Promise<void> }[],
    async open() {
      net.openAttemptsAt.push(Date.now());
      if (!net.up) throw new ChainUnreachableError('getaddrinfo ENOTFOUND rpc.example');
      net.opens += 1;
      const client = {
        id: net.opens,
        broken: net.stillborn,
        closed: false,
        async disconnect() {
          client.closed = true;
        },
      };
      net.clients.push(client);
      return client;
    },
    async probe(client: { broken: boolean; closed: boolean }) {
      if (!net.up) client.broken = true;
      if (client.broken || client.closed) throw new Error('WebSocket is not connected');
    },
  };
  return net;
}

const fast: ConnectionOptions = {
  probeIntervalMs: 10,
  probeTimeoutMs: 50,
  reconnectAfterMs: 60,
  openTimeoutMs: 50,
  backoffMinMs: 20,
  backoffMaxMs: 40,
};

async function until(cond: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(5);
  }
}

describe('ChainConnection', () => {
  it('rebuilds a client that stays broken after an outage, and reports health', async () => {
    const net = network();
    const conn = await ChainConnection.create(net.open, net.probe, fast);
    const reconnected: number[] = [];
    let recovered = 0;
    conn.onReconnect((api) => reconnected.push(api.id));
    conn.onRecover(() => (recovered += 1));
    conn.start();
    try {
      const first = conn.api;
      await sleep(30);
      assert.equal(conn.health().connected, true);

      net.up = false; // outage, longer than reconnectAfterMs
      await until(() => !conn.health().connected);
      assert.ok(conn.health().unhealthy_since);
      await sleep(200);
      assert.equal(conn.api, first, 'no new client while the node is unreachable');
      const lastError = conn.health().last_error;
      assert.ok(lastError, 'an outage is reported');
      assert.doesNotMatch(lastError, /rpc\.example|ENOTFOUND/, 'the RPC host stays out of the health report');

      net.up = true; // the first client is still broken; only a rebuild helps
      await until(() => conn.health().connected);
      assert.notEqual(conn.api, first);
      assert.equal(first.closed, true, 'the old client is closed');
      assert.deepEqual(reconnected, [conn.api.id]);
      assert.equal(recovered, 1);
      const health = conn.health();
      assert.equal(health.reconnects, 1);
      assert.equal(health.unhealthy_since, null);
      assert.equal(health.last_error, null);
    } finally {
      await conn.stop();
    }
  });

  it('leaves a blip shorter than reconnectAfterMs to the provider', async () => {
    const net = network();
    const conn = await ChainConnection.create(net.open, net.probe, { ...fast, reconnectAfterMs: 10_000 });
    let recovered = 0;
    conn.onRecover(() => (recovered += 1));
    conn.start();
    try {
      net.up = false;
      await until(() => !conn.health().connected);
      net.up = true;
      net.clients[0]!.broken = false; // the provider reconnected on its own
      await until(() => conn.health().connected);
      assert.equal(conn.health().reconnects, 0);
      assert.equal(net.opens, 1);
      assert.equal(recovered, 1, 'recovery is reported even without a rebuild');
    } finally {
      await conn.stop();
    }
  });

  it('backs off between failed rebuild attempts, up to backoffMaxMs', async () => {
    const net = network();
    const conn = await ChainConnection.create(net.open, net.probe, fast);
    conn.start();
    try {
      net.up = false;
      net.openAttemptsAt.length = 0;
      await sleep(600);
      const at = net.openAttemptsAt;
      assert.ok(at.length >= 3, `expected several attempts, got ${at.length}`);
      // Without backoff there would be one attempt per probe (every 10 ms); with it, gaps reach 40 ms.
      assert.ok(at.length <= 20, `expected backoff, got ${at.length} attempts in 600 ms`);
      const gaps = at.slice(1).map((t, i) => t - at[i]!);
      assert.ok(Math.max(...gaps) >= 35, `gaps ${gaps.join(',')}`);
      assert.ok(Math.max(...gaps) < 200, `gaps ${gaps.join(',')}`);
    } finally {
      await conn.stop();
    }
  });

  it('backs off between rebuilds when new clients open but fail their probe', async () => {
    const net = network();
    const conn = await ChainConnection.create(net.open, net.probe, fast);
    conn.start();
    try {
      net.up = false;
      await until(() => !conn.health().connected);
      net.stillborn = true;
      net.up = true;
      net.openAttemptsAt.length = 0;
      await sleep(400);
      const at = net.openAttemptsAt;
      assert.ok(at.length >= 2, `expected several rebuilds, got ${at.length}`);
      // Without backoff every failed probe of a new client starts the next rebuild at once.
      assert.ok(at.length <= 20, `expected backoff, got ${at.length} rebuilds in 400 ms`);
      assert.equal(conn.health().connected, false);

      net.stillborn = false;
      await until(() => conn.health().connected);
    } finally {
      await conn.stop();
    }
  });

  it('makes one attempt for the first connection and reports its failure', async () => {
    const net = network();
    net.up = false;
    await assert.rejects(ChainConnection.create(net.open, net.probe, fast), /ENOTFOUND/);
    assert.equal(net.openAttemptsAt.length, 1);
  });

  it('openWithRetry repeats a failing first connection until the node answers', async () => {
    const net = network();
    net.up = false;
    setTimeout(() => (net.up = true), 100);
    const conn = await openWithRetry(() => ChainConnection.create(net.open, net.probe, fast), fast);
    assert.ok(net.openAttemptsAt.length >= 2);
    assert.equal(conn.api.id, 1);
    await conn.stop();
    assert.equal(conn.api.closed, true);
  });

  it('openWithRetry does not retry an error that is not an unreachable node', async () => {
    let attempts = 0;
    const open = async (): Promise<never> => {
      attempts += 1;
      throw new Error('idl/noria_attest.idl: unexpected token');
    };
    await assert.rejects(openWithRetry(open, fast), /unexpected token/);
    assert.equal(attempts, 1);
  });
});
