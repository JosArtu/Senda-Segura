import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { clientBucket } from '../src/routes/auth.js';
import { loadConfig } from '../src/config.js';
import { rateLimit } from '../src/http/middleware.js';
import { createAuth } from '../src/services/auth.js';
import { RANGER, startServer } from './helpers.js';

const WRONG = 'incorrecta-123456';

describe('Límites de inicio de sesión', () => {
  let api;
  let auth;
  const build = (options) =>
    createAuth({
      db: api.db,
      clock: api.clock,
      audit: api.services.audit,
      sessionTtlMinutes: 60,
      ...options,
    });
  const fail = (clientId, username = RANGER.username) =>
    assert.rejects(auth.login(username, WRONG, { clientId }), { status: 401 });

  beforeEach(async () => {
    api = await startServer();
    await api.createStaff(RANGER, 'ranger');
  });
  afterEach(() => api.close());

  it('limita los intentos repartidos entre muchas direcciones para una cuenta', async () => {
    auth = build({ accountFailureLimit: 6 });
    for (let i = 0; i < 6; i += 1) await fail(`203.0.113.${i}`);
    // A client that already failed is refused even with the right password...
    await assert.rejects(
      auth.login(RANGER.username, RANGER.password, { clientId: '203.0.113.1' }),
      {
        status: 429,
      },
    );
    // ...but a client without failures, like the ranger's own device, still signs in.
    const session = await auth.login(RANGER.username, RANGER.password, {
      clientId: '198.51.100.7',
    });
    assert.ok(session.token);
    // The account window expires after 15 minutes.
    api.clock.advance(16 * 60_000);
    await fail('203.0.113.1');
  });

  it('nunca olvida un bloqueo activo al liberar memoria', async () => {
    auth = build({ maxTrackedClients: 3 });
    for (let i = 0; i < 5; i += 1) await fail('203.0.113.50');
    await fail('203.0.113.51', 'nadie-1');
    await fail('203.0.113.52', 'nadie-2');
    await fail('203.0.113.53', 'nadie-3');
    await fail('203.0.113.54', 'nadie-4');
    await assert.rejects(
      auth.login(RANGER.username, RANGER.password, { clientId: '203.0.113.50' }),
      { status: 429 },
    );
  });

  it('limita cuántos usuarios distintos puede probar un mismo cliente', async () => {
    auth = build({ maxEntriesPerClient: 3 });
    for (let i = 0; i < 3; i += 1) await fail('203.0.113.70', `inventado-${i}`);
    await assert.rejects(
      auth.login('inventado-9', WRONG, { clientId: '203.0.113.70' }),
      (error) => error.status === 429 && error.code === 'demasiados_intentos',
    );
    // Other clients are unaffected.
    const session = await auth.login(RANGER.username, RANGER.password, {
      clientId: '198.51.100.9',
    });
    assert.ok(session.token);
  });

  it('rechaza intentos sin contar cuando solo quedan bloqueos activos', async () => {
    auth = build({ maxTrackedClients: 2 });
    for (const client of ['203.0.113.60', '203.0.113.61']) {
      for (let i = 0; i < 5; i += 1) await fail(client, `nadie-${client}`);
    }
    await assert.rejects(
      auth.login(RANGER.username, RANGER.password, { clientId: '198.51.100.8' }),
      (error) => error.status === 429 && error.code === 'servicio_ocupado',
    );
    api.clock.advance(16 * 60_000);
    const session = await auth.login(RANGER.username, RANGER.password, {
      clientId: '198.51.100.8',
    });
    assert.ok(session.token);
  });
});

describe('Dirección del cliente', () => {
  it('agrupa IPv6 por /64 y deja IPv4 igual', () => {
    assert.equal(clientBucket('203.0.113.9'), '203.0.113.9');
    assert.equal(clientBucket('::ffff:203.0.113.9'), '203.0.113.9');
    assert.equal(clientBucket('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
    assert.equal(clientBucket('2001:db8:1:2:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64');
    assert.equal(clientBucket('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(clientBucket('::1'), '0:0:0:0::/64');
    assert.equal(clientBucket(undefined), 'desconocido');
  });

  it('el límite de solicitudes cuenta todo un /64 como un solo cliente', () => {
    const limiter = rateLimit({ max: 2, keyPrefix: 'prueba', now: () => 0 });
    const statuses = [
      '2001:db8:1:2::a',
      '2001:db8:1:2::b',
      '2001:db8:1:2::c',
      '2001:db8:9:9::1',
    ].map((ip) => {
      let result = 'ok';
      limiter({ ip }, { set() {} }, (error) => {
        if (error) result = error.status;
      });
      return result;
    });
    assert.deepEqual(statuses, ['ok', 'ok', 429, 'ok']);
  });

  it('TRUST_PROXY nunca confía en todos los saltos', () => {
    assert.equal(loadConfig({}).trustProxy, 0);
    assert.equal(loadConfig({ TRUST_PROXY: 'false' }).trustProxy, 0);
    assert.equal(loadConfig({ TRUST_PROXY: 'true' }).trustProxy, 1);
    assert.equal(loadConfig({ TRUST_PROXY: '2' }).trustProxy, 2);
    assert.throws(() => loadConfig({ TRUST_PROXY: 'todos' }));
  });
});
