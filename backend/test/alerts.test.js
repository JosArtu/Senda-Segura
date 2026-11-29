import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { sampleAlert, startServer } from './helpers.js';

describe('Alertas desde la app', () => {
  let api;
  before(async () => {
    api = await startServer();
  });
  after(() => api.close());

  it('guarda una alerta nueva y devuelve el acuse del backend', async () => {
    const alert = sampleAlert(api.clock);
    const response = await api.request('POST', '/api/alerts', { body: alert });
    assert.equal(response.status, 201);
    assert.equal(response.body.duplicate, false);
    assert.deepEqual(response.body.alert, {
      id: alert.id,
      delivery: 'confirmado',
      receivedAt: new Date(api.clock.now()).toISOString(),
      channels: ['internet'],
      incidentStatus: 'recibida',
      statusUpdatedAt: new Date(api.clock.now()).toISOString(),
    });
  });

  it('no duplica el incidente cuando la app reintenta con el mismo ID', async () => {
    const alert = sampleAlert(api.clock);
    assert.equal((await api.request('POST', '/api/alerts', { body: alert })).status, 201);
    const retry = await api.request('POST', '/api/alerts', { body: alert });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.duplicate, true);
    const count = api.db
      .prepare('SELECT COUNT(*) AS n FROM incidents WHERE id = ?')
      .get(alert.id).n;
    assert.equal(count, 1);
    const receipts = api.db
      .prepare('SELECT COUNT(*) AS n FROM incident_receipts WHERE incident_id = ?')
      .get(alert.id).n;
    assert.equal(receipts, 2);
  });

  it('acepta el ID en mayúsculas como la misma alerta', async () => {
    const alert = sampleAlert(api.clock);
    await api.request('POST', '/api/alerts', { body: alert });
    const retry = await api.request('POST', '/api/alerts', {
      body: { ...alert, id: alert.id.toUpperCase() },
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.alert.id, alert.id);
  });

  it('rechaza reutilizar un ID con otra categoría', async () => {
    const alert = sampleAlert(api.clock);
    await api.request('POST', '/api/alerts', { body: alert });
    const response = await api.request('POST', '/api/alerts', {
      body: { ...alert, category: 'lost' },
    });
    assert.equal(response.status, 409);
    assert.equal(response.body.error.code, 'conflicto');
  });

  it('acepta una alerta sin GPS ni perfil y no inventa la ubicación', async () => {
    const alert = sampleAlert(api.clock, { location: null, profile: undefined });
    assert.equal((await api.request('POST', '/api/alerts', { body: alert })).status, 201);
    const row = api.db.prepare('SELECT * FROM incidents WHERE id = ?').get(alert.id);
    assert.equal(row.latitude, null);
    assert.equal(row.longitude, null);
    assert.equal(row.visitor_phone, null);
  });

  it('marca las ubicaciones fuera del área del bosque', async () => {
    const alert = sampleAlert(api.clock, {
      location: { latitude: 19.4326, longitude: -99.1332, accuracyMeters: 10 },
    });
    await api.request('POST', '/api/alerts', { body: alert });
    const row = api.db
      .prepare('SELECT outside_service_area FROM incidents WHERE id = ?')
      .get(alert.id);
    assert.equal(row.outside_service_area, 1);
  });

  const invalidCases = [
    ['un ID que no es UUID', { id: 'SS-123' }, 'id'],
    ['una categoría desconocida', { category: 'fire' }, 'category'],
    [
      'una latitud fuera de rango',
      { location: { latitude: 120, longitude: -103.5 } },
      'location.latitude',
    ],
    [
      'una longitud fuera de rango',
      { location: { latitude: 20, longitude: -200 } },
      'location.longitude',
    ],
    [
      'coordenadas que no son números',
      { location: { latitude: '20.6', longitude: -103.5 } },
      'location.latitude',
    ],
    [
      'una precisión negativa',
      { location: { latitude: 20, longitude: -103, accuracyMeters: -1 } },
      'location.accuracyMeters',
    ],
    ['un teléfono inválido', { profile: { name: 'Ana', phone: '123' } }, 'profile.phone'],
    ['un nombre demasiado largo', { profile: { name: 'a'.repeat(81) } }, 'profile.name'],
    ['una fecha futura', { createdAt: '2026-11-21T15:00:00.000Z' }, 'createdAt'],
    ['una fecha demasiado antigua', { createdAt: '2026-10-01T15:00:00.000Z' }, 'createdAt'],
    ['una fecha sin formato ISO', { createdAt: '20/11/2026' }, 'createdAt'],
    ['una nota demasiado larga', { note: 'x'.repeat(281) }, 'note'],
  ];
  for (const [label, overrides, field] of invalidCases) {
    it(`rechaza ${label}`, async () => {
      const response = await api.request('POST', '/api/alerts', {
        body: sampleAlert(api.clock, overrides),
      });
      assert.equal(response.status, 400);
      assert.ok(
        response.body.error.details.some((detail) => detail.field === field),
        JSON.stringify(response.body),
      );
    });
  }

  it('rechaza JSON mal formado, otro tipo de contenido y cuerpos grandes', async () => {
    const malformed = await api.request('POST', '/api/alerts', {
      raw: '{"id":',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.error.code, 'json_invalido');

    const text = await api.request('POST', '/api/alerts', {
      raw: 'hola',
      headers: { 'Content-Type': 'text/plain' },
    });
    assert.equal(text.status, 415);

    const large = await api.request('POST', '/api/alerts', {
      body: sampleAlert(api.clock, { note: 'x'.repeat(20_000) }),
    });
    assert.equal(large.status, 413);
  });

  it('consulta el estado de entrega sin exponer datos personales', async () => {
    const alert = sampleAlert(api.clock);
    await api.request('POST', '/api/alerts', { body: alert });
    const response = await api.request('GET', `/api/alerts/${alert.id}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.alert.delivery, 'confirmado');
    assert.equal(response.text.includes(alert.profile.phone), false);
    assert.equal(response.text.includes(alert.profile.name), false);
    assert.equal(response.text.includes('20.65'), false);
  });

  it('responde 404 para alertas desconocidas o IDs inválidos', async () => {
    const unknown = await api.request('GET', '/api/alerts/00000000-0000-4000-8000-000000000000');
    assert.equal(unknown.status, 404);
    const invalid = await api.request('GET', '/api/alerts/no-es-uuid');
    assert.equal(invalid.status, 404);
  });
});

describe('Límite de solicitudes de alertas', () => {
  it('responde 429 con Retry-After al superar el límite y se recupera', async () => {
    const api = await startServer({ env: { RATE_LIMIT_ALERTS_PER_MINUTE: '2' } });
    try {
      for (let i = 0; i < 2; i += 1) {
        const ok = await api.request('POST', '/api/alerts', { body: sampleAlert(api.clock) });
        assert.equal(ok.status, 201);
      }
      const limited = await api.request('POST', '/api/alerts', { body: sampleAlert(api.clock) });
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get('retry-after')) > 0);
      api.clock.advance(61_000);
      const again = await api.request('POST', '/api/alerts', { body: sampleAlert(api.clock) });
      assert.equal(again.status, 201);
    } finally {
      await api.close();
    }
  });
});
