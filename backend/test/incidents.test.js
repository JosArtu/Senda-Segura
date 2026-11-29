import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { ADMIN, openStream, RANGER, sampleAlert, startServer } from './helpers.js';

describe('Incidentes en el panel de guardabosques', () => {
  let api;
  let token;
  before(async () => {
    api = await startServer();
    await api.createStaff(RANGER, 'ranger');
    token = await api.login(RANGER);
  });
  after(() => api.close());

  async function createIncident(overrides) {
    const alert = sampleAlert(api.clock, overrides);
    await api.request('POST', '/api/alerts', { body: alert });
    return alert;
  }

  it('lista incidentes recientes con ubicación y nombre', async () => {
    const alert = await createIncident();
    const response = await api.request('GET', '/api/staff/incidents', { token });
    assert.equal(response.status, 200);
    const incident = response.body.incidents.find((item) => item.id === alert.id);
    assert.equal(incident.status, 'recibida');
    assert.equal(incident.visitorName, 'Visitante Ficticio');
    assert.deepEqual(incident.location, alert.location);
  });

  it('filtra por estado y valida parámetros', async () => {
    const filtered = await api.request('GET', '/api/staff/incidents?status=cerrada', { token });
    assert.equal(filtered.status, 200);
    assert.ok(filtered.body.incidents.every((item) => item.status === 'cerrada'));
    assert.equal(
      (await api.request('GET', '/api/staff/incidents?status=x', { token })).status,
      400,
    );
    assert.equal((await api.request('GET', '/api/staff/incidents?limit=0', { token })).status, 400);
    assert.equal(
      (await api.request('GET', '/api/staff/incidents?before=ayer', { token })).status,
      400,
    );
  });

  it('muestra el detalle con perfil, recepciones e historial, y lo audita', async () => {
    const alert = await createIncident();
    const response = await api.request('GET', `/api/staff/incidents/${alert.id}`, { token });
    assert.equal(response.status, 200);
    const { incident } = response.body;
    assert.deepEqual(incident.visitor, { name: 'Visitante Ficticio', phone: '3300000001' });
    assert.equal(incident.receipts.length, 1);
    assert.equal(incident.history[0].toStatus, 'recibida');
    const audit = api.db
      .prepare("SELECT * FROM audit_log WHERE action = 'incident.view' AND target_id = ?")
      .get(alert.id);
    assert.ok(audit);
    assert.equal(audit.detail, null);
  });

  it('responde 404 para incidentes inexistentes', async () => {
    const response = await api.request(
      'GET',
      '/api/staff/incidents/00000000-0000-4000-8000-000000000000',
      { token },
    );
    assert.equal(response.status, 404);
    assert.equal((await api.request('GET', '/api/staff/incidents/abc', { token })).status, 404);
  });

  it('avanza recibida → en atención → cerrada con historial fechado', async () => {
    const alert = await createIncident();
    api.clock.advance(60_000);
    const attending = await api.request('PATCH', `/api/staff/incidents/${alert.id}/status`, {
      token,
      body: { status: 'en_atencion', note: 'Equipo en camino.' },
    });
    assert.equal(attending.status, 200);
    assert.equal(attending.body.incident.status, 'en_atencion');
    assert.ok(attending.body.incident.assignedTo);
    api.clock.advance(60_000);
    const closed = await api.request('PATCH', `/api/staff/incidents/${alert.id}/status`, {
      token,
      body: { status: 'cerrada' },
    });
    assert.equal(closed.status, 200);
    const history = closed.body.incident.history.map((entry) => [
      entry.fromStatus,
      entry.toStatus,
      entry.changedAt,
    ]);
    assert.equal(history.length, 3);
    assert.deepEqual(history[1].slice(0, 2), ['recibida', 'en_atencion']);
    assert.deepEqual(history[2].slice(0, 2), ['en_atencion', 'cerrada']);
    assert.ok(history[1][2] < history[2][2]);
    assert.equal(closed.body.incident.history[1].staffName, 'Guarda Prueba');

    const delivery = await api.request('GET', `/api/alerts/${alert.id}`);
    assert.equal(delivery.body.alert.incidentStatus, 'cerrada');
  });

  it('rechaza transiciones no permitidas', async () => {
    const alert = await createIncident();
    await api.request('PATCH', `/api/staff/incidents/${alert.id}/status`, {
      token,
      body: { status: 'en_atencion' },
    });
    const back = await api.request('PATCH', `/api/staff/incidents/${alert.id}/status`, {
      token,
      body: { status: 'recibida' },
    });
    assert.equal(back.status, 409);
    assert.deepEqual(back.body.error.details.allowed, ['cerrada']);
    const invalid = await api.request('PATCH', `/api/staff/incidents/${alert.id}/status`, {
      token,
      body: { status: 'resuelta' },
    });
    assert.equal(invalid.status, 400);
  });

  it('exige una nota para cerrar sin atención (falsa alarma)', async () => {
    const alert = await createIncident();
    const withoutNote = await api.request('PATCH', `/api/staff/incidents/${alert.id}/status`, {
      token,
      body: { status: 'cerrada' },
    });
    assert.equal(withoutNote.status, 400);
    const withNote = await api.request('PATCH', `/api/staff/incidents/${alert.id}/status`, {
      token,
      body: { status: 'cerrada', note: 'Falsa alarma confirmada por teléfono.' },
    });
    assert.equal(withNote.status, 200);
  });

  it('agrega notas de seguimiento sin cambiar el estado', async () => {
    const alert = await createIncident();
    const response = await api.request('POST', `/api/staff/incidents/${alert.id}/notes`, {
      token,
      body: { note: 'Contacto por radio con la caseta norte.' },
    });
    assert.equal(response.status, 201);
    const last = response.body.incident.history.at(-1);
    assert.equal(last.type, 'nota');
    assert.equal(last.toStatus, 'recibida');
    const empty = await api.request('POST', `/api/staff/incidents/${alert.id}/notes`, {
      token,
      body: { note: '  ' },
    });
    assert.equal(empty.status, 400);
  });
});

describe('Stream en tiempo real del panel', () => {
  it('envía incidentes nuevos y cambios sin nombre ni teléfono', async () => {
    const api = await startServer();
    await api.createStaff(RANGER, 'ranger');
    const token = await api.login(RANGER);
    const stream = await openStream(api.base, token);
    try {
      assert.equal(stream.response.status, 200);
      assert.match(stream.response.headers.get('content-type'), /text\/event-stream/);
      await stream.waitFor((event) => event.type === 'ready');

      const alert = sampleAlert(api.clock);
      await api.request('POST', '/api/alerts', { body: alert });
      const created = await stream.waitFor((event) => event.type === 'incident.created');
      assert.equal(created.data.id, alert.id);
      assert.deepEqual(created.data.location, alert.location);
      assert.equal(JSON.stringify(created.data).includes(alert.profile.phone), false);
      assert.equal(JSON.stringify(created.data).includes(alert.profile.name), false);

      await api.request('POST', '/api/alerts', { body: alert });
      await stream.waitFor((event) => event.type === 'incident.receipt');

      await api.request('PATCH', `/api/staff/incidents/${alert.id}/status`, {
        token,
        body: { status: 'en_atencion' },
      });
      const updated = await stream.waitFor((event) => event.type === 'incident.updated');
      assert.equal(updated.data.status, 'en_atencion');
    } finally {
      stream.close();
      await api.close();
    }
  });

  it('cierra el stream cuando la sesión deja de ser válida', async () => {
    const api = await startServer({ heartbeatMs: 50 });
    await api.createStaff(ADMIN, 'admin');
    const token = await api.login(ADMIN);
    const stream = await openStream(api.base, token);
    try {
      await stream.waitFor((event) => event.type === 'ready');
      await api.request('POST', '/api/auth/logout', { token });
      await stream.waitFor((event) => event.type === 'session-expired');
      assert.equal(api.services.events.listenerCount(), 0);
    } finally {
      stream.close();
      await api.close();
    }
  });

  it('rechaza el stream sin token', async () => {
    const api = await startServer();
    try {
      const response = await api.request('GET', '/api/staff/incidents/stream');
      assert.equal(response.status, 401);
    } finally {
      await api.close();
    }
  });
});
