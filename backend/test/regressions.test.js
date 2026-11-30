import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { loadConfig } from '../src/config.js';
import { errorHandler } from '../src/http/errors.js';
import { encodeAlertPayload, partialIdFor } from '../src/services/loraPayload.js';
import { openStream, RANGER, sampleAlert, startServer } from './helpers.js';

const SECRET = 'secreto-webhook-de-prueba';
const DEVICE = 'baliza-norte-01';

function uplink(alert, fCnt) {
  return {
    end_device_ids: { device_id: DEVICE },
    uplink_message: {
      f_port: 10,
      f_cnt: fCnt,
      frm_payload: encodeAlertPayload(alert).toString('base64'),
    },
  };
}

describe('Regresiones de la revisión', () => {
  let api;
  afterEach(() => api?.close());

  it('el límite público no frena el webhook de TTN ni el de SMS', async () => {
    api = await startServer({
      env: {
        TTN_WEBHOOK_SECRET: SECRET,
        SMS_WEBHOOK_SECRET: SECRET,
        RATE_LIMIT_PUBLIC_PER_MINUTE: '2',
      },
    });
    api.services.beacons.register({ deviceId: DEVICE, name: 'Baliza norte' });
    const headers = { 'X-Webhook-Secret': SECRET };
    for (let i = 1; i <= 4; i += 1) {
      const response = await api.request('POST', '/api/ttn/uplink', {
        headers,
        body: uplink(sampleAlert(api.clock), i),
      });
      assert.equal(response.status, 201, `uplink ${i}`);
    }
    for (let i = 0; i < 3; i += 1) {
      const alert = sampleAlert(api.clock);
      const seconds = Math.floor(Date.parse(alert.createdAt) / 1000);
      const response = await api.request('POST', '/api/sms/inbound', {
        headers,
        body: { from: '+523300000001', body: `SENDA1 ${alert.id} lost SINGPS ${seconds}` },
      });
      assert.equal(response.status, 201, `sms ${i}`);
    }
    // Public routes keep their own limit.
    assert.equal((await api.request('GET', '/api/trails')).status, 200);
    assert.equal((await api.request('GET', '/api/trails')).status, 200);
    assert.equal((await api.request('GET', '/api/trails')).status, 429);
  });

  it('limita solo los secretos de webhook incorrectos', async () => {
    api = await startServer({
      env: { TTN_WEBHOOK_SECRET: SECRET, RATE_LIMIT_WEBHOOK_FAILURES_PER_MINUTE: '3' },
    });
    api.services.beacons.register({ deviceId: DEVICE, name: 'Baliza norte' });
    const send = (secret, fCnt) =>
      api.request('POST', '/api/ttn/uplink', {
        headers: { 'X-Webhook-Secret': secret },
        body: uplink(sampleAlert(api.clock), fCnt),
      });
    // Valid calls are never counted.
    for (let i = 1; i <= 5; i += 1) assert.equal((await send(SECRET, i)).status, 201);
    for (let i = 0; i < 3; i += 1) assert.equal((await send('incorrecto', 99)).status, 401);
    const blocked = await send('incorrecto', 99);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    // A correct secret is accepted even while that client is over the failure limit.
    assert.equal((await send(SECRET, 6)).status, 201);
  });

  it('las rutas del panel tienen su propio límite', async () => {
    api = await startServer({ env: { RATE_LIMIT_STAFF_PER_MINUTE: '2' } });
    await api.createStaff(RANGER, 'ranger');
    const token = await api.login(RANGER);
    assert.equal((await api.request('GET', '/api/staff/incidents', { token })).status, 200);
    assert.equal((await api.request('GET', '/api/auth/me', { token })).status, 200);
    assert.equal((await api.request('GET', '/api/staff/incidents', { token })).status, 429);
    // Visitor alerts are unaffected by the staff limit.
    assert.equal(
      (await api.request('POST', '/api/alerts', { body: sampleAlert(api.clock) })).status,
      201,
    );
  });

  it('rechaza identificadores provisionales fuera del formato corto', async () => {
    api = await startServer({ env: { SMS_WEBHOOK_SECRET: SECRET } });
    const id = partialIdFor('1b4e28ba');
    const internet = await api.request('POST', '/api/alerts', {
      body: sampleAlert(api.clock, { id }),
    });
    assert.equal(internet.status, 400);
    const seconds = Math.floor(api.clock.now() / 1000) - 60;
    const sms = await api.request('POST', '/api/sms/inbound', {
      headers: { 'X-Webhook-Secret': SECRET },
      body: { from: '+523300000001', body: `SENDA1 ${id} lost SINGPS ${seconds}` },
    });
    assert.equal(sms.status, 400);
    assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM incidents').get().n, 0);
  });

  it('un remitente de SMS inválido pierde el teléfono, no la alerta', async () => {
    api = await startServer({ env: { SMS_WEBHOOK_SECRET: SECRET } });
    const alert = sampleAlert(api.clock);
    const seconds = Math.floor(Date.parse(alert.createdAt) / 1000);
    const response = await api.request('POST', '/api/sms/inbound', {
      headers: { 'X-Webhook-Secret': SECRET },
      body: { from: 'OPERADOR', body: `SENDA1 ${alert.id} injury SINGPS ${seconds}` },
    });
    assert.equal(response.status, 201);
    const row = api.db.prepare('SELECT visitor_phone FROM incidents WHERE id = ?').get(alert.id);
    assert.equal(row.visitor_phone, null);
  });

  it('el stream deja de enviar incidentes en cuanto se revoca la sesión', async () => {
    api = await startServer({ heartbeatMs: 60_000 });
    await api.createStaff(RANGER, 'ranger');
    const token = await api.login(RANGER);
    const stream = await openStream(api.base, token);
    try {
      await stream.waitFor((event) => event.type === 'ready');
      await api.request('POST', '/api/auth/logout', { token });
      await api.request('POST', '/api/alerts', { body: sampleAlert(api.clock) });
      await stream.waitFor((event) => event.type === 'session-expired');
      assert.equal(
        stream.events.some((event) => event.type === 'incident.created'),
        false,
      );
    } finally {
      stream.close();
    }
  });

  it('el inicio de sesión cuenta los intentos simultáneos', async () => {
    api = await startServer({ env: { RATE_LIMIT_LOGIN_PER_MINUTE: '100' } });
    await api.createStaff(RANGER, 'ranger');
    const attempts = await Promise.all(
      Array.from({ length: 10 }, () =>
        api.request('POST', '/api/auth/login', {
          body: { username: RANGER.username, password: 'incorrecta-123456' },
        }),
      ),
    );
    const statuses = attempts.map((response) => response.status);
    assert.equal(statuses.filter((status) => status === 401).length, 5);
    assert.equal(statuses.filter((status) => status === 429).length, 5);
    const locked = await api.request('POST', '/api/auth/login', { body: RANGER });
    assert.equal(locked.status, 429);
  });

  it('no sirve paquetes de mapa con nombres inseguros para el encabezado', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'senda-mapas-'));
    try {
      mkdirSync(join(dir, 'comillas'));
      writeFileSync(join(dir, 'comillas', 'mapa nuevo;x.pmtiles'), 'x');
      writeFileSync(
        join(dir, 'comillas', 'manifest.json'),
        JSON.stringify({ version: '1', file: 'mapa nuevo;x.pmtiles' }),
      );
      api = await startServer({ env: { MAPS_DIR: dir } });
      const response = await api.request('GET', '/api/offline-maps/comillas/package');
      assert.equal(response.status, 404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Configuración y errores', () => {
  it('rechaza una región de TTN que no es un identificador de clúster', () => {
    assert.equal(loadConfig({ TTN_REGION: 'eu1' }).ttn.region, 'eu1');
    assert.throws(() => loadConfig({ TTN_REGION: 'evil.example/#' }), /TTN_REGION/);
  });

  it('exige secretos de webhook de al menos 16 caracteres', () => {
    assert.throws(() => loadConfig({ TTN_WEBHOOK_SECRET: 'corto' }), /TTN_WEBHOOK_SECRET/);
    assert.throws(() => loadConfig({ SMS_WEBHOOK_SECRET: '123' }), /SMS_WEBHOOK_SECRET/);
    assert.ok(loadConfig({ TTN_WEBHOOK_SECRET: 'x'.repeat(16) }));
  });

  it('cierra la conexión si el error ocurre tras iniciar la respuesta', () => {
    const logged = [];
    const handler = errorHandler({ error: (message) => logged.push(message) });
    let destroyed = false;
    handler(
      new Error('fallo de lectura'),
      { method: 'GET', originalUrl: '/api/x?token=secreto' },
      {
        headersSent: true,
        destroy() {
          destroyed = true;
        },
      },
      () => {},
    );
    assert.equal(destroyed, true);
    assert.equal(logged.length, 1);
    assert.doesNotMatch(logged[0], /secreto/);
  });
});
