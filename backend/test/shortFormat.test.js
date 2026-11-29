import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, describe, it } from 'node:test';

import {
  decodeShortAlertPayload,
  encodeShortAckPayload,
  encodeShortAlertPayload,
  partialIdFor,
  PayloadError,
  SHORT_GRID,
  SHORT_LENGTH,
  shortIdOf,
} from '../src/services/loraPayload.js';
import { sampleAlert, startServer } from './helpers.js';

const SECRET = 'secreto-webhook-de-prueba';
const DEVICE = 'baliza-norte-01';
const RECEIVED = Date.parse('2026-11-20T15:00:00.000Z');

// Distance in meters between two nearby points (equirectangular approximation).
function meters(a, b) {
  const lat = ((a.latitude + b.latitude) / 2) * (Math.PI / 180);
  const dx = (b.longitude - a.longitude) * 111_320 * Math.cos(lat);
  const dy = (b.latitude - a.latitude) * 110_574;
  return Math.hypot(dx, dy);
}

function shortAlert(overrides = {}) {
  return {
    id: randomUUID(),
    category: 'lost',
    createdAt: new Date(RECEIVED - 3 * 60_000).toISOString(),
    location: { latitude: 20.651234, longitude: -103.543612, accuracyMeters: 9 },
    profile: { phone: '3300000001' },
    ...overrides,
  };
}

describe('Formato corto LoRa (codificación)', () => {
  it('cabe en 11 bytes y conserva categoría, ubicación, precisión y antigüedad', () => {
    const original = shortAlert();
    const payload = encodeShortAlertPayload(original, { sentAt: new Date(RECEIVED).toISOString() });
    assert.equal(payload.length, SHORT_LENGTH);
    const { shortId, alert } = decodeShortAlertPayload(payload, { receivedAt: RECEIVED });
    assert.equal(shortId, shortIdOf(original.id));
    assert.equal(alert.category, 'lost');
    assert.equal(alert.createdAt, original.createdAt);
    assert.equal(alert.location.accuracyMeters, 9);
    assert.ok(meters(original.location, alert.location) < 0.5);
    assert.equal(alert.profile, null);
  });

  it('el error de cuantización es menor a 1 m en toda la cuadrícula', () => {
    for (let i = 0; i <= 20; i += 1) {
      const location = {
        latitude:
          SHORT_GRID.minLatitude + ((SHORT_GRID.maxLatitude - SHORT_GRID.minLatitude) * i) / 20,
        longitude:
          SHORT_GRID.minLongitude + ((SHORT_GRID.maxLongitude - SHORT_GRID.minLongitude) * i) / 20,
        accuracyMeters: 5,
      };
      const { alert } = decodeShortAlertPayload(encodeShortAlertPayload(shortAlert({ location })), {
        receivedAt: RECEIVED,
      });
      assert.ok(meters(location, alert.location) < 1, `punto ${i}`);
    }
  });

  it('coincide con el vector de referencia documentado para el firmware', () => {
    const alert = {
      id: '1b4e28ba-2fa1-4d3b-9c2e-0a1b2c3d4e5f',
      category: 'injury',
      createdAt: '2026-11-20T14:57:00.000Z',
      location: { latitude: 20.6512, longitude: -103.5436, accuracyMeters: 8 },
    };
    const payload = encodeShortAlertPayload(alert, { sentAt: '2026-11-20T15:00:00.000Z' });
    assert.equal(payload.toString('hex'), '111b4e28ba754a90e40803');
    assert.equal(encodeShortAckPayload('1b4e28ba').toString('hex'), '01011b4e28ba');
    const noFix = encodeShortAlertPayload(
      { ...alert, category: 'lost', location: null },
      { sentAt: '2026-11-20T14:57:00.000Z' },
    );
    assert.equal(noFix.toString('hex'), '161b4e28baffffffffff00');
  });

  it('representa la falta de GPS y la precisión desconocida sin inventar valores', () => {
    const { alert } = decodeShortAlertPayload(
      encodeShortAlertPayload(shortAlert({ location: null })),
      { receivedAt: RECEIVED },
    );
    assert.equal(alert.location, null);
    const unknown = decodeShortAlertPayload(
      encodeShortAlertPayload(
        shortAlert({ location: { latitude: 20.6, longitude: -103.5, accuracyMeters: null } }),
      ),
      { receivedAt: RECEIVED },
    );
    assert.equal(unknown.alert.location.accuracyMeters, null);
  });

  it('satura la precisión en 254 m y la antigüedad en 255 minutos', () => {
    const original = shortAlert({
      createdAt: new Date(RECEIVED - 10 * 60 * 60_000).toISOString(),
      location: { latitude: 20.6, longitude: -103.5, accuracyMeters: 900 },
    });
    const payload = encodeShortAlertPayload(original, { sentAt: new Date(RECEIVED).toISOString() });
    assert.equal(payload[9], 254);
    assert.equal(payload[10], 255);
  });

  it('no codifica ubicaciones fuera de la cuadrícula', () => {
    assert.throws(
      () =>
        encodeShortAlertPayload(
          shortAlert({ location: { latitude: 19.43, longitude: -99.13, accuracyMeters: 5 } }),
        ),
      PayloadError,
    );
  });

  it('rechaza longitud, versión, bit reservado, categoría e indicador de GPS inválidos', () => {
    const payload = encodeShortAlertPayload(shortAlert());
    const decode = (bytes) => decodeShortAlertPayload(bytes, { receivedAt: RECEIVED });
    assert.throws(() => decode(payload.subarray(0, 10)), /Longitud/);
    const variant = (index, value) => {
      const copy = Buffer.from(payload);
      copy[index] = value;
      return copy;
    };
    assert.throws(() => decode(variant(0, 0x22)), /Versión/);
    assert.throws(() => decode(variant(0, 0x1a)), /reservado/);
    assert.throws(() => decode(variant(0, 0x10)), /Categoría/);
    assert.throws(() => decode(variant(0, 0x16)), /indicador de GPS/);
    const latitudeWithoutFlag = Buffer.from(payload);
    latitudeWithoutFlag.writeUInt16BE(0xffff, 5);
    assert.throws(() => decode(latitudeWithoutFlag), /indicador de GPS/);
  });
});

function shortUplink(payload, { fCnt = 1, receivedAt = '2026-11-20T15:00:00.000Z' } = {}) {
  return {
    end_device_ids: { device_id: DEVICE, application_ids: { application_id: 'senda-segura' } },
    received_at: receivedAt,
    uplink_message: {
      f_port: 12,
      f_cnt: fCnt,
      frm_payload: payload.toString('base64'),
      received_at: receivedAt,
    },
  };
}

function fakeFetch() {
  const calls = [];
  return {
    calls,
    impl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response('{}', { status: 200 });
    },
  };
}

describe('Formato corto LoRa (webhook de TTN)', () => {
  let api;
  let ttn;
  const headers = { 'X-Webhook-Secret': SECRET };
  const sendShort = (alert, options) =>
    api.request('POST', '/api/ttn/uplink', {
      headers,
      body: shortUplink(
        encodeShortAlertPayload(alert, { sentAt: new Date(api.clock.now()).toISOString() }),
        options,
      ),
    });

  beforeEach(async () => {
    await api?.close();
    ttn = fakeFetch();
    api = await startServer({
      env: {
        TTN_WEBHOOK_SECRET: SECRET,
        TTN_APP_ID: 'senda-segura',
        TTN_API_KEY: 'NNSXS.PRUEBA',
      },
      fetchImpl: ttn.impl,
    });
    api.services.beacons.register({ deviceId: DEVICE, name: 'Baliza norte' });
  });
  after(() => api.close());

  it('crea un incidente provisional y responde con un acuse corto', async () => {
    const alert = sampleAlert(api.clock, { category: 'lost' });
    const response = await sendShort(alert, { fCnt: 3 });
    assert.equal(response.status, 201);
    const partialId = partialIdFor(shortIdOf(alert.id));
    assert.deepEqual(response.body, {
      alertId: partialId,
      duplicate: false,
      ack: 'en_cola',
      format: 'corto',
    });

    const row = api.db.prepare('SELECT * FROM incidents WHERE id = ?').get(partialId);
    assert.equal(row.first_channel, 'lora');
    assert.equal(row.beacon_id, DEVICE);
    assert.equal(row.visitor_phone, null);
    assert.equal(row.alert_created_at, alert.createdAt);
    assert.ok(meters(alert.location, { latitude: row.latitude, longitude: row.longitude }) < 1);

    const downlink = ttn.calls[0].body.downlinks[0];
    assert.equal(downlink.f_port, 11);
    assert.equal(
      Buffer.from(downlink.frm_payload, 'base64').toString('hex'),
      `0101${shortIdOf(alert.id)}`,
    );
  });

  it('los reintentos del formato corto no duplican el incidente', async () => {
    const alert = sampleAlert(api.clock);
    assert.equal((await sendShort(alert, { fCnt: 1 })).status, 201);
    const retry = await sendShort(alert, { fCnt: 2 });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.duplicate, true);
    assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM incidents').get().n, 1);
  });

  it('la alerta completa por Internet adopta el incidente provisional', async () => {
    const alert = sampleAlert(api.clock);
    await sendShort(alert, { fCnt: 1 });
    const partialId = partialIdFor(shortIdOf(alert.id));

    const before = await api.request('GET', `/api/alerts/${alert.id}`);
    assert.equal(before.status, 200);
    assert.equal(before.body.alert.id, alert.id);
    assert.equal(before.body.alert.delivery, 'confirmado');
    assert.deepEqual(before.body.alert.channels, ['lora']);

    const response = await api.request('POST', '/api/alerts', { body: alert });
    assert.equal(response.status, 200);
    assert.equal(response.body.duplicate, true);
    assert.deepEqual(response.body.alert.channels, ['lora', 'internet']);

    assert.equal(api.db.prepare('SELECT * FROM incidents WHERE id = ?').get(partialId), undefined);
    const row = api.db.prepare('SELECT * FROM incidents WHERE id = ?').get(alert.id);
    assert.equal(row.visitor_phone, '3300000001');
    assert.equal(row.visitor_name, 'Visitante Ficticio');
    assert.equal(row.alert_created_at, alert.createdAt);
    const history = api.db
      .prepare('SELECT COUNT(*) AS n FROM incident_history WHERE incident_id = ?')
      .get(alert.id);
    assert.equal(history.n, 1);
    const adoption = api.db
      .prepare(`SELECT target_id, detail FROM audit_log WHERE action = 'incident.adopt_partial'`)
      .get();
    assert.equal(adoption.target_id, alert.id);
    assert.match(adoption.detail, new RegExp(partialId));
    assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM incidents').get().n, 1);
  });

  it('si la alerta completa llegó antes, el formato corto se une a ella', async () => {
    const alert = sampleAlert(api.clock);
    await api.request('POST', '/api/alerts', { body: alert });
    const response = await sendShort(alert, { fCnt: 1 });
    assert.equal(response.status, 200);
    assert.equal(response.body.alertId, alert.id);
    assert.equal(response.body.duplicate, true);
    assert.equal(Buffer.from(ttn.calls[0].body.downlinks[0].frm_payload, 'base64').length, 6);
    assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM incidents').get().n, 1);
  });

  it('no une alertas con el mismo prefijo pero otra categoría', async () => {
    const alert = sampleAlert(api.clock, { category: 'injury' });
    await api.request('POST', '/api/alerts', { body: alert });
    const response = await sendShort({ ...alert, category: 'other' }, { fCnt: 1 });
    assert.equal(response.status, 201);
    assert.equal(response.body.alertId, partialIdFor(shortIdOf(alert.id)));
    assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM incidents').get().n, 2);
  });

  it('no une alertas recibidas hace más de 24 horas', async () => {
    const alert = sampleAlert(api.clock);
    await api.request('POST', '/api/alerts', { body: alert });
    api.clock.advance(25 * 60 * 60_000);
    const response = await sendShort(
      { ...alert, createdAt: new Date(api.clock.now() - 60_000).toISOString() },
      { fCnt: 1, receivedAt: new Date(api.clock.now()).toISOString() },
    );
    assert.equal(response.status, 201);
    assert.equal(response.body.alertId, partialIdFor(shortIdOf(alert.id)));
  });

  it('usa el reloj del backend si la hora de recepción de TTN no es creíble', async () => {
    const alert = sampleAlert(api.clock);
    const response = await sendShort(alert, { fCnt: 1, receivedAt: '2030-01-01T00:00:00.000Z' });
    assert.equal(response.status, 201);
    const row = api.db.prepare('SELECT * FROM incidents WHERE id = ?').get(response.body.alertId);
    assert.equal(row.alert_created_at, alert.createdAt);
  });

  it('rechaza cargas cortas inválidas y lo registra en la auditoría', async () => {
    const response = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: shortUplink(Buffer.alloc(11)),
    });
    assert.equal(response.status, 400);
    const audit = api.db
      .prepare(`SELECT detail FROM audit_log WHERE action = 'gateway.rejected'`)
      .get();
    assert.match(audit.detail, /payload_invalido/);
  });

  it('marca el incidente provisional en la vista del panel', async () => {
    const alert = sampleAlert(api.clock);
    const { body } = await sendShort(alert, { fCnt: 1 });
    assert.equal(api.services.incidents.get(body.alertId).partialId, true);
    await api.request('POST', '/api/alerts', { body: alert });
    assert.equal(api.services.incidents.get(alert.id).partialId, false);
  });
});

describe('Formato corto con firma obligatoria', () => {
  const headers = { 'X-Webhook-Secret': SECRET };
  const env = { TTN_WEBHOOK_SECRET: SECRET, LORA_PAYLOAD_KEY: 'c3'.repeat(32) };
  const send = (api) =>
    api.request('POST', '/api/ttn/uplink', {
      headers,
      body: shortUplink(encodeShortAlertPayload(sampleAlert(api.clock))),
    });

  it('se rechaza si hay clave de firma y no se habilitó explícitamente', async () => {
    const api = await startServer({ env });
    try {
      api.services.beacons.register({ deviceId: DEVICE, name: 'Baliza norte' });
      const response = await send(api);
      assert.equal(response.status, 403);
      assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM incidents').get().n, 0);
      const audit = api.db
        .prepare(`SELECT detail FROM audit_log WHERE action = 'gateway.rejected'`)
        .get();
      assert.match(audit.detail, /formato_corto_sin_firma/);
    } finally {
      await api.close();
    }
  });

  it('se acepta con LORA_ALLOW_UNSIGNED_SHORT=true', async () => {
    const api = await startServer({ env: { ...env, LORA_ALLOW_UNSIGNED_SHORT: 'true' } });
    try {
      api.services.beacons.register({ deviceId: DEVICE, name: 'Baliza norte' });
      assert.equal((await send(api)).status, 201);
    } finally {
      await api.close();
    }
  });
});

describe('Configuración del formato corto', () => {
  it('exige puertos TTN distintos', async () => {
    await assert.rejects(startServer({ env: { TTN_SHORT_ALERT_PORT: '10' } }), /distintos/);
  });
});
