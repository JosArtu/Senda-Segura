import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { encodeAlertPayload } from '../src/services/loraPayload.js';
import { sampleAlert, startServer } from './helpers.js';

const SECRET = 'secreto-webhook-de-prueba';
const KEY = 'c3'.repeat(32);
const DEVICE = 'baliza-norte-01';

function uplink(alert, { fCnt = 1, fPort = 10, device = DEVICE, key } = {}) {
  return {
    end_device_ids: { device_id: device, application_ids: { application_id: 'senda-segura' } },
    received_at: '2026-11-20T14:59:30.000Z',
    uplink_message: {
      f_port: fPort,
      f_cnt: fCnt,
      frm_payload: encodeAlertPayload(alert, { key }).toString('base64'),
      rx_metadata: [{ gateway_ids: { gateway_id: 'estacion-1' }, rssi: -110 }],
    },
  };
}

function fakeFetch(status = 200) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response('{}', { status });
  };
  return { calls, impl };
}

describe('Webhook de TTN (LoRa)', () => {
  let api;
  let ttn;
  const headers = { 'X-Webhook-Secret': SECRET };

  beforeEach(async () => {
    await api?.close();
    ttn = fakeFetch();
    api = await startServer({
      env: {
        TTN_WEBHOOK_SECRET: SECRET,
        TTN_APP_ID: 'senda-segura',
        TTN_API_KEY: 'NNSXS.PRUEBA',
        TTN_REGION: 'nam1',
      },
      fetchImpl: ttn.impl,
    });
    api.services.beacons.register({ deviceId: DEVICE, name: 'Baliza norte' });
  });
  after(() => api.close());

  it('registra la alerta, la asocia a la baliza y envía el acuse por downlink', async () => {
    const alert = sampleAlert(api.clock, { profile: { phone: '3300000001' } });
    const response = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(alert, { fCnt: 7 }),
    });
    assert.equal(response.status, 201);
    assert.deepEqual(response.body, { alertId: alert.id, duplicate: false, ack: 'en_cola' });

    const row = api.db.prepare('SELECT * FROM incidents WHERE id = ?').get(alert.id);
    assert.equal(row.first_channel, 'lora');
    assert.equal(row.beacon_id, DEVICE);
    assert.equal(row.visitor_phone, '3300000001');
    assert.equal(row.latitude, alert.location.latitude);

    assert.equal(ttn.calls.length, 1);
    assert.equal(
      ttn.calls[0].url,
      `https://nam1.cloud.thethings.network/api/v3/as/applications/senda-segura/devices/${DEVICE}/down/push`,
    );
    assert.equal(ttn.calls[0].init.headers.Authorization, 'Bearer NNSXS.PRUEBA');
    const downlink = ttn.calls[0].body.downlinks[0];
    assert.equal(downlink.f_port, 11);
    const ack = Buffer.from(downlink.frm_payload, 'base64');
    assert.equal(ack.subarray(2).toString('hex'), alert.id.replace(/-/g, ''));

    const beacon = api.services.beacons.get(DEVICE);
    assert.equal(beacon.lastFrameCounter, 7);
    assert.ok(beacon.lastSeenAt);
    const receipt = api.db
      .prepare('SELECT * FROM incident_receipts WHERE incident_id = ?')
      .get(alert.id);
    assert.equal(receipt.ack_status, 'en_cola');
  });

  it('una retransmisión de la misma alerta no crea otro incidente y se vuelve a confirmar', async () => {
    const alert = sampleAlert(api.clock);
    await api.request('POST', '/api/ttn/uplink', { headers, body: uplink(alert, { fCnt: 3 }) });
    const retry = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(alert, { fCnt: 3 }),
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.duplicate, true);
    assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM incidents').get().n, 1);
    assert.equal(ttn.calls.length, 2);
  });

  it('rechaza una alerta nueva con un contador de tramas repetido', async () => {
    await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(sampleAlert(api.clock), { fCnt: 10 }),
    });
    const replay = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(sampleAlert(api.clock), { fCnt: 9 }),
    });
    assert.equal(replay.status, 409);
    const audit = api.db
      .prepare("SELECT detail FROM audit_log WHERE action = 'gateway.rejected'")
      .get();
    assert.match(audit.detail, /contador_repetido/);
  });

  it('acepta el reinicio del contador tras una nueva unión del dispositivo', async () => {
    await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(sampleAlert(api.clock), { fCnt: 50 }),
    });
    const afterRejoin = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(sampleAlert(api.clock), { fCnt: 0 }),
    });
    assert.equal(afterRejoin.status, 201);
  });

  it('completa los datos cuando la misma alerta llega después por Internet', async () => {
    const alert = sampleAlert(api.clock, { profile: { phone: '3300000001' } });
    await api.request('POST', '/api/ttn/uplink', { headers, body: uplink(alert) });
    assert.equal(
      api.db.prepare('SELECT visitor_name FROM incidents WHERE id = ?').get(alert.id).visitor_name,
      null,
    );
    const online = await api.request('POST', '/api/alerts', {
      body: { ...alert, profile: { name: 'Visitante Ficticio', phone: '3399999999' } },
    });
    assert.equal(online.status, 200);
    assert.deepEqual(online.body.alert.channels.sort(), ['internet', 'lora']);
    const row = api.db.prepare('SELECT * FROM incidents WHERE id = ?').get(alert.id);
    assert.equal(row.visitor_name, 'Visitante Ficticio');
    assert.equal(row.visitor_phone, '3300000001', 'no sobrescribe datos ya recibidos');
  });

  it('rechaza balizas no registradas o desactivadas', async () => {
    const unknown = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(sampleAlert(api.clock), { device: 'baliza-intrusa' }),
    });
    assert.equal(unknown.status, 403);
    api.services.beacons.update(DEVICE, { active: false });
    const inactive = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(sampleAlert(api.clock)),
    });
    assert.equal(inactive.status, 403);
    assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM incidents').get().n, 0);
  });

  it('exige el secreto del webhook', async () => {
    const body = uplink(sampleAlert(api.clock));
    assert.equal((await api.request('POST', '/api/ttn/uplink', { body })).status, 401);
    const wrong = await api.request('POST', '/api/ttn/uplink', {
      headers: { 'X-Webhook-Secret': 'otro' },
      body,
    });
    assert.equal(wrong.status, 401);
  });

  it('ignora mensajes que no son alertas', async () => {
    const otherPort = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(sampleAlert(api.clock), { fPort: 2 }),
    });
    assert.equal(otherPort.status, 202);
    assert.equal(otherPort.body.ignored, true);
    const joinEvent = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: { end_device_ids: { device_id: DEVICE }, join_accept: {} },
    });
    assert.equal(joinEvent.status, 202);
  });

  it('rechaza cargas útiles corruptas o con datos fuera de rango', async () => {
    const corrupt = uplink(sampleAlert(api.clock));
    corrupt.uplink_message.frm_payload = Buffer.from('basura').toString('base64');
    const response = await api.request('POST', '/api/ttn/uplink', { headers, body: corrupt });
    assert.equal(response.status, 400);

    const outOfRange = uplink(
      sampleAlert(api.clock, { location: { latitude: 95, longitude: -103.5, accuracyMeters: 5 } }),
    );
    const invalid = await api.request('POST', '/api/ttn/uplink', { headers, body: outOfRange });
    assert.equal(invalid.status, 400);
    assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM incidents').get().n, 0);
  });

  it('guarda la alerta aunque TTN no acepte el acuse', async () => {
    await api.close();
    api = await startServer({
      env: { TTN_WEBHOOK_SECRET: SECRET, TTN_APP_ID: 'senda-segura', TTN_API_KEY: 'NNSXS.PRUEBA' },
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });
    api.services.beacons.register({ deviceId: DEVICE, name: 'Baliza norte' });
    const alert = sampleAlert(api.clock);
    const response = await api.request('POST', '/api/ttn/uplink', { headers, body: uplink(alert) });
    assert.equal(response.status, 201);
    assert.equal(response.body.ack, 'fallido');
    assert.ok(api.services.incidents.exists(alert.id));
  });
});

describe('Webhook de TTN con firma de aplicación', () => {
  let api;
  before(async () => {
    api = await startServer({ env: { TTN_WEBHOOK_SECRET: SECRET, LORA_PAYLOAD_KEY: KEY } });
    api.services.beacons.register({ deviceId: DEVICE, name: 'Baliza norte' });
  });
  after(() => api.close());

  it('acepta cargas firmadas y rechaza las que no tienen firma válida', async () => {
    const headers = { 'X-Webhook-Secret': SECRET };
    const signed = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(sampleAlert(api.clock), { key: KEY, fCnt: 1 }),
    });
    assert.equal(signed.status, 201);
    assert.equal(signed.body.ack, 'no_configurado');
    const unsigned = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(sampleAlert(api.clock), { fCnt: 2 }),
    });
    assert.equal(unsigned.status, 400);
    const wrongKey = await api.request('POST', '/api/ttn/uplink', {
      headers,
      body: uplink(sampleAlert(api.clock), { key: 'd4'.repeat(32), fCnt: 3 }),
    });
    assert.equal(wrongKey.status, 400);
  });
});

describe('Webhooks sin configurar', () => {
  it('responde 503 si no hay secreto de TTN o de SMS', async () => {
    const api = await startServer();
    try {
      const ttn = await api.request('POST', '/api/ttn/uplink', {
        headers: { 'X-Webhook-Secret': 'x' },
        body: {},
      });
      assert.equal(ttn.status, 503);
      const sms = await api.request('POST', '/api/sms/inbound', {
        headers: { 'X-Webhook-Secret': 'x' },
        body: {},
      });
      assert.equal(sms.status, 503);
    } finally {
      await api.close();
    }
  });
});

describe('Respaldo por SMS', () => {
  let api;
  const headers = { 'X-Webhook-Secret': SECRET };
  before(async () => {
    api = await startServer({ env: { SMS_WEBHOOK_SECRET: SECRET } });
  });
  after(() => api.close());

  function smsBody(alert) {
    const seconds = Math.floor(Date.parse(alert.createdAt) / 1000);
    return `SENDA1 ${alert.id} ${alert.category} ${alert.location.latitude},${alert.location.longitude},8 ${seconds}`;
  }

  it('crea un incidente con el número del remitente', async () => {
    const alert = sampleAlert(api.clock);
    const response = await api.request('POST', '/api/sms/inbound', {
      headers,
      body: { from: '+52 33 0000 0002', body: smsBody(alert) },
    });
    assert.equal(response.status, 201);
    const row = api.db.prepare('SELECT * FROM incidents WHERE id = ?').get(alert.id);
    assert.equal(row.first_channel, 'sms');
    assert.equal(row.visitor_phone, '+523300000002');
  });

  it('deduplica la misma alerta recibida por Internet y por SMS', async () => {
    const alert = sampleAlert(api.clock);
    await api.request('POST', '/api/alerts', { body: alert });
    const response = await api.request('POST', '/api/sms/inbound', {
      headers,
      body: { from: '+523300000002', body: smsBody(alert) },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.duplicate, true);
    const status = await api.request('GET', `/api/alerts/${alert.id}`);
    assert.deepEqual(status.body.alert.channels.sort(), ['internet', 'sms']);
  });

  it('rechaza mensajes con otro formato sin guardar su contenido', async () => {
    const response = await api.request('POST', '/api/sms/inbound', {
      headers,
      body: { from: '+523300000002', body: 'Ayuda, estoy en el río' },
    });
    assert.equal(response.status, 400);
    const audit = api.db.prepare("SELECT detail FROM audit_log WHERE target_type = 'sms'").get();
    assert.equal(audit.detail.includes('río'), false);
  });

  it('exige el secreto del proveedor', async () => {
    const response = await api.request('POST', '/api/sms/inbound', {
      body: { from: '+523300000002', body: 'SENDA1' },
    });
    assert.equal(response.status, 401);
  });
});
