import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { ADMIN, RANGER, sampleAlert, startServer } from './helpers.js';

function fakeFetch(status = 200) {
  const calls = [];
  return {
    calls,
    impl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response('{}', { status });
    },
  };
}

describe('Administración de balizas y downlinks', () => {
  let api;
  let adminToken;
  let ttn;
  before(async () => {
    ttn = fakeFetch();
    api = await startServer({
      env: { TTN_APP_ID: 'senda-segura', TTN_API_KEY: 'NNSXS.PRUEBA' },
      fetchImpl: ttn.impl,
    });
    await api.createStaff(ADMIN, 'admin');
    await api.createStaff(RANGER, 'ranger');
    adminToken = await api.login(ADMIN);
  });
  after(() => api.close());

  it('registra, lista y actualiza balizas', async () => {
    const created = await api.request('POST', '/api/admin/beacons', {
      token: adminToken,
      body: { deviceId: 'baliza-sur-01', name: 'Baliza sur' },
    });
    assert.equal(created.status, 201);
    const repeated = await api.request('POST', '/api/admin/beacons', {
      token: adminToken,
      body: { deviceId: 'baliza-sur-01', name: 'Otra' },
    });
    assert.equal(repeated.status, 409);
    const invalid = await api.request('POST', '/api/admin/beacons', {
      token: adminToken,
      body: { deviceId: 'Baliza Sur!', name: 'X' },
    });
    assert.equal(invalid.status, 400);
    const updated = await api.request('PATCH', '/api/admin/beacons/baliza-sur-01', {
      token: adminToken,
      body: { name: 'Baliza sur (cañada)', active: false },
    });
    assert.equal(updated.body.beacon.active, false);
    const list = await api.request('GET', '/api/admin/beacons', { token: adminToken });
    assert.equal(list.body.beacons.length, 1);
  });

  it('envía comandos permitidos a TTN y rechaza los demás', async () => {
    await api.request('POST', '/api/admin/beacons', {
      token: adminToken,
      body: { deviceId: 'baliza-este-01', name: 'Baliza este' },
    });
    const ok = await api.request('POST', '/api/admin/beacons/baliza-este-01/downlink', {
      token: adminToken,
      body: { command: 'setInterval', value: 300 },
    });
    assert.equal(ok.status, 202);
    assert.deepEqual(ok.body, { queued: true, command: 'setInterval', hex: 'ff032c01' });
    const sent = ttn.calls.at(-1).body.downlinks[0];
    assert.equal(sent.f_port, 85);
    assert.equal(sent.confirmed, true);
    assert.equal(Buffer.from(sent.frm_payload, 'base64').toString('hex'), 'ff032c01');

    const unknownCommand = await api.request('POST', '/api/admin/beacons/baliza-este-01/downlink', {
      token: adminToken,
      body: { command: 'formatear' },
    });
    assert.equal(unknownCommand.status, 400);
    const badValue = await api.request('POST', '/api/admin/beacons/baliza-este-01/downlink', {
      token: adminToken,
      body: { command: 'setInterval', value: 'mucho' },
    });
    assert.equal(badValue.status, 400);
    const unregistered = await api.request('POST', '/api/admin/beacons/baliza-oeste/downlink', {
      token: adminToken,
      body: { command: 'reboot' },
    });
    assert.equal(unregistered.status, 404);
  });

  it('mantiene la ruta original /api/downlink, ahora solo para administradores', async () => {
    const noToken = await api.request('POST', '/api/downlink', {
      body: { devId: 'baliza-este-01', command: 'reboot' },
    });
    assert.equal(noToken.status, 401);
    const rangerToken = await api.login(RANGER);
    const ranger = await api.request('POST', '/api/downlink', {
      token: rangerToken,
      body: { devId: 'baliza-este-01', command: 'reboot' },
    });
    assert.equal(ranger.status, 403);
    const admin = await api.request('POST', '/api/downlink', {
      token: adminToken,
      body: { devId: 'baliza-este-01', command: 'reboot' },
    });
    assert.equal(admin.status, 202);
    assert.equal(admin.body.hex, 'ff10ff');
  });

  it('informa 502 si TTN rechaza el downlink', async () => {
    const failing = await startServer({
      env: { TTN_APP_ID: 'senda-segura', TTN_API_KEY: 'NNSXS.PRUEBA' },
      fetchImpl: fakeFetch(403).impl,
    });
    try {
      await failing.createStaff(ADMIN, 'admin');
      const token = await failing.login(ADMIN);
      failing.services.beacons.register({ deviceId: 'baliza-este-01', name: 'Este' });
      const response = await failing.request('POST', '/api/admin/beacons/baliza-este-01/downlink', {
        token,
        body: { command: 'reboot' },
      });
      assert.equal(response.status, 502);
      assert.equal(response.body.queued, false);
    } finally {
      await failing.close();
    }
  });

  it('informa 503 si TTN no está configurado', async () => {
    const plain = await startServer();
    try {
      await plain.createStaff(ADMIN, 'admin');
      const token = await plain.login(ADMIN);
      plain.services.beacons.register({ deviceId: 'baliza-este-01', name: 'Este' });
      const response = await plain.request('POST', '/api/admin/beacons/baliza-este-01/downlink', {
        token,
        body: { command: 'reboot' },
      });
      assert.equal(response.status, 503);
    } finally {
      await plain.close();
    }
  });
});

describe('Auditoría y retención', () => {
  let api;
  let adminToken;
  let rangerToken;
  before(async () => {
    api = await startServer();
    await api.createStaff(ADMIN, 'admin');
    await api.createStaff(RANGER, 'ranger');
    adminToken = await api.login(ADMIN);
    rangerToken = await api.login(RANGER);
  });
  after(() => api.close());

  it('registra accesos y cambios sin datos sensibles', async () => {
    const alert = sampleAlert(api.clock);
    await api.request('POST', '/api/alerts', { body: alert });
    await api.request('GET', `/api/staff/incidents/${alert.id}`, { token: rangerToken });
    await api.request('PATCH', `/api/staff/incidents/${alert.id}/status`, {
      token: rangerToken,
      body: { status: 'en_atencion', note: 'Llamar al 3300000001' },
    });
    const response = await api.request('GET', '/api/admin/audit?limit=50', { token: adminToken });
    assert.equal(response.status, 200);
    const actions = response.body.entries.map((entry) => entry.action);
    for (const action of ['auth.login', 'incident.view', 'incident.status']) {
      assert.ok(actions.includes(action), `falta ${action}`);
    }
    assert.equal(response.text.includes(alert.profile.phone), false);
    assert.equal(response.text.includes(alert.profile.name), false);
    assert.equal(response.text.includes(ADMIN.password), false);
    assert.equal(
      (await api.request('GET', '/api/admin/audit?limit=900', { token: adminToken })).status,
      400,
    );
    const page = await api.request(
      'GET',
      `/api/admin/audit?limit=1&before=${response.body.entries[0].id}`,
      {
        token: adminToken,
      },
    );
    assert.equal(page.body.entries.length, 1);
    assert.ok(page.body.entries[0].id < response.body.entries[0].id);
  });

  it('anonimiza incidentes cerrados después del periodo de retención', async () => {
    const closedAlert = sampleAlert(api.clock);
    const openAlert = sampleAlert(api.clock);
    await api.request('POST', '/api/alerts', { body: closedAlert });
    await api.request('POST', '/api/alerts', { body: openAlert });
    await api.request('PATCH', `/api/staff/incidents/${closedAlert.id}/status`, {
      token: rangerToken,
      body: { status: 'cerrada', note: 'Falsa alarma, visitante a salvo.' },
    });

    const early = await api.request('POST', '/api/admin/retention/run', { token: adminToken });
    assert.equal(early.body.anonymizedIncidents, 0);

    api.clock.advance(91 * 24 * 60 * 60_000);
    // Sessions expired with the clock jump; sign in again.
    adminToken = await api.login(ADMIN);
    const result = await api.request('POST', '/api/admin/retention/run', { token: adminToken });
    assert.equal(result.status, 200);
    assert.equal(result.body.anonymizedIncidents, 1);
    assert.ok(result.body.purgedSessions >= 1);

    const closed = api.db.prepare('SELECT * FROM incidents WHERE id = ?').get(closedAlert.id);
    assert.equal(closed.visitor_name, null);
    assert.equal(closed.visitor_phone, null);
    assert.equal(closed.latitude, 20.651);
    assert.ok(closed.anonymized_at);
    const notes = api.db
      .prepare('SELECT note FROM incident_history WHERE incident_id = ? AND note IS NOT NULL')
      .all(closedAlert.id);
    assert.equal(notes.length, 0);

    const open = api.db.prepare('SELECT * FROM incidents WHERE id = ?').get(openAlert.id);
    assert.equal(open.visitor_name, 'Visitante Ficticio');

    rangerToken = await api.login(RANGER);
    const detail = await api.request('GET', `/api/staff/incidents/${closedAlert.id}`, {
      token: rangerToken,
    });
    assert.equal(detail.body.incident.visitor, null);
  });

  it('solo un administrador ejecuta la retención', async () => {
    const response = await api.request('POST', '/api/admin/retention/run', { token: rangerToken });
    assert.equal(response.status, 403);
  });
});
