import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { RANGER, sampleTrailEvent, startServer } from './helpers.js';

describe('Avisos del sendero', () => {
  let api;
  let token;
  before(async () => {
    api = await startServer();
    await api.createStaff(RANGER, 'ranger');
    token = await api.login(RANGER);
  });
  after(() => api.close());

  it('guarda el reporte de un visitante pendiente de revisión', async () => {
    const event = sampleTrailEvent();
    const response = await api.request('POST', '/api/trail-events', { body: event });
    assert.equal(response.status, 201);
    assert.equal(response.body.reviewStatus, 'pendiente');
    assert.equal(response.body.event.source, 'visitante');
    const publicList = await api.request('GET', '/api/trail-events');
    assert.equal(
      publicList.body.events.some((item) => item.id === event.id),
      false,
    );
    assert.equal((await api.request('GET', `/api/trail-events/${event.id}`)).status, 404);
  });

  it('es idempotente al reintentar el mismo reporte', async () => {
    const event = sampleTrailEvent();
    await api.request('POST', '/api/trail-events', { body: event });
    const retry = await api.request('POST', '/api/trail-events', { body: event });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.duplicate, true);
  });

  it('valida tipo, punto y los campos obligatorios de "Otro"', async () => {
    const other = await api.request('POST', '/api/trail-events', {
      body: sampleTrailEvent({ category: 'other', description: '' }),
    });
    assert.equal(other.status, 400);
    const fields = other.body.error.details.map((detail) => detail.field);
    assert.ok(fields.includes('customTitle'));
    assert.ok(fields.includes('description'));

    const outside = await api.request('POST', '/api/trail-events', {
      body: sampleTrailEvent({ point: { x: 500, y: -1, label: 'Fuera' } }),
    });
    assert.equal(outside.status, 400);

    const unknownType = await api.request('POST', '/api/trail-events', {
      body: sampleTrailEvent({ category: 'incendio' }),
    });
    assert.equal(unknownType.status, 400);

    const noId = await api.request('POST', '/api/trail-events', {
      body: sampleTrailEvent({ id: undefined }),
    });
    assert.equal(noId.status, 400);

    const longText = await api.request('POST', '/api/trail-events', {
      body: sampleTrailEvent({ description: 'x'.repeat(281) }),
    });
    assert.equal(longText.status, 400);
  });

  it('acepta "Otro" con título y descripción', async () => {
    const response = await api.request('POST', '/api/trail-events', {
      body: sampleTrailEvent({
        category: 'other',
        customTitle: 'Panal de abejas',
        description: 'Junto al puente.',
      }),
    });
    assert.equal(response.status, 201);
    assert.equal(response.body.event.customTitle, 'Panal de abejas');
  });

  it('el guardabosques publica o descarta reportes', async () => {
    const event = sampleTrailEvent();
    await api.request('POST', '/api/trail-events', { body: event });
    const pending = await api.request('GET', '/api/staff/trail-events?status=pendiente', { token });
    assert.ok(pending.body.events.some((item) => item.id === event.id));

    const published = await api.request('PATCH', `/api/staff/trail-events/${event.id}`, {
      token,
      body: { status: 'publicado' },
    });
    assert.equal(published.status, 200);
    assert.equal(published.body.event.status, 'publicado');
    const visible = await api.request('GET', `/api/trail-events/${event.id}`);
    assert.equal(visible.status, 200);
    assert.equal(visible.body.event.status, undefined, 'no expone datos de moderación');

    await api.request('PATCH', `/api/staff/trail-events/${event.id}`, {
      token,
      body: { status: 'descartado' },
    });
    assert.equal((await api.request('GET', `/api/trail-events/${event.id}`)).status, 404);

    const invalid = await api.request('PATCH', `/api/staff/trail-events/${event.id}`, {
      token,
      body: { status: 'borrado' },
    });
    assert.equal(invalid.status, 400);
  });

  it('los avisos del equipo de rescate se publican de inmediato', async () => {
    const event = sampleTrailEvent({
      category: 'closure',
      description: 'Cierre por mantenimiento.',
    });
    const response = await api.request('POST', '/api/staff/trail-events', { token, body: event });
    assert.equal(response.status, 201);
    assert.equal(response.body.event.source, 'rescatista');
    const content = await api.request('GET', '/api/content');
    assert.ok(content.body.trailEvents.some((item) => item.id === event.id));
  });

  it('la moderación requiere sesión', async () => {
    const response = await api.request('GET', '/api/staff/trail-events');
    assert.equal(response.status, 401);
  });
});
