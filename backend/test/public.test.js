import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { startServer } from './helpers.js';

describe('Contenido público', () => {
  let api;
  before(async () => {
    api = await startServer({ env: { CORS_ORIGINS: 'https://panel.example.test' } });
  });
  after(() => api.close());

  it('informa el estado del servicio y de las integraciones', async () => {
    const response = await api.request('GET', '/api/health');
    assert.equal(response.status, 200);
    assert.equal(response.body.status, 'ok');
    assert.deepEqual(response.body.integrations, {
      ttnDownlinks: false,
      ttnUplinks: false,
      sms: false,
    });
  });

  it('publica rutas, recomendaciones y categorías', async () => {
    const trails = await api.request('GET', '/api/trails');
    assert.equal(trails.body.trails.length, 3);
    assert.match(trails.body.notice, /ilustrativo/);
    const trail = await api.request('GET', '/api/trails/rio-caliente');
    assert.equal(trail.body.trail.name, 'Sendero Río Caliente');
    assert.equal((await api.request('GET', '/api/trails/no-existe')).status, 404);
    const tips = await api.request('GET', '/api/safety-tips');
    assert.equal(tips.body.tips.length, 4);
    const categories = await api.request('GET', '/api/emergency-categories');
    assert.deepEqual(
      categories.body.categories.map((category) => category.id),
      ['injury', 'lost', 'other'],
    );
    const eventCategories = await api.request('GET', '/api/trail-event-categories');
    assert.equal(eventCategories.body.categories.length, 6);
  });

  it('entrega el paquete de contenido para uso sin conexión', async () => {
    const response = await api.request('GET', '/api/content');
    assert.equal(response.status, 200);
    for (const key of [
      'trails',
      'safetyTips',
      'emergencyCategories',
      'trailEventCategories',
      'trailEvents',
    ]) {
      assert.ok(Array.isArray(response.body[key]), key);
    }
  });

  it('aplica encabezados de seguridad y oculta la tecnología', async () => {
    const response = await api.request('GET', '/api/health');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-powered-by'), null);
  });

  it('permite CORS solo a los orígenes configurados', async () => {
    const allowed = await api.request('GET', '/api/health', {
      headers: { Origin: 'https://panel.example.test' },
    });
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://panel.example.test');
    const other = await api.request('GET', '/api/health', {
      headers: { Origin: 'https://otro.example.test' },
    });
    assert.equal(other.headers.get('access-control-allow-origin'), null);
    const preflight = await api.request('OPTIONS', '/api/alerts', {
      headers: { Origin: 'https://panel.example.test', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/);
  });

  it('responde 404 en JSON para rutas desconocidas', async () => {
    const response = await api.request('GET', '/api/no-existe');
    assert.equal(response.status, 404);
    assert.equal(response.body.error.code, 'no_encontrado');
  });
});

describe('Paquetes de mapa sin conexión', () => {
  let api;
  let dir;
  const content = Buffer.from('contenido-de-paquete-de-prueba'.repeat(100));
  const sha256 = createHash('sha256').update(content).digest('hex');

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'senda-mapas-'));
    mkdirSync(join(dir, 'la-primavera'));
    writeFileSync(join(dir, 'la-primavera', 'la-primavera.pmtiles'), content);
    writeFileSync(
      join(dir, 'la-primavera', 'manifest.json'),
      JSON.stringify({
        version: '2026.11.1',
        file: 'la-primavera.pmtiles',
        format: 'pmtiles',
        publishedAt: '2026-11-15T00:00:00.000Z',
      }),
    );
    mkdirSync(join(dir, 'incompleto'));
    writeFileSync(
      join(dir, 'incompleto', 'manifest.json'),
      JSON.stringify({ version: '1', file: 'falta.pmtiles' }),
    );
    mkdirSync(join(dir, 'escape'));
    writeFileSync(
      join(dir, 'escape', 'manifest.json'),
      JSON.stringify({ version: '1', file: '../la-primavera/manifest.json' }),
    );
    api = await startServer({ env: { MAPS_DIR: dir } });
  });
  after(async () => {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('describe el paquete con versión, tamaño y SHA-256', async () => {
    const response = await api.request('GET', '/api/offline-maps/la-primavera/package');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.package, {
      region: 'la-primavera',
      version: '2026.11.1',
      format: 'pmtiles',
      publishedAt: '2026-11-15T00:00:00.000Z',
      fileName: 'la-primavera.pmtiles',
      sizeBytes: content.length,
      sha256,
      downloadPath: '/api/offline-maps/la-primavera/package/download',
    });
  });

  it('descarga el archivo completo y admite validación por ETag', async () => {
    const response = await fetch(`${api.base}/api/offline-maps/la-primavera/package/download`);
    assert.equal(response.status, 200);
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(createHash('sha256').update(body).digest('hex'), sha256);
    assert.equal(response.headers.get('x-package-version'), '2026.11.1');
    const cached = await fetch(`${api.base}/api/offline-maps/la-primavera/package/download`, {
      headers: { 'If-None-Match': `"${sha256}"` },
    });
    assert.equal(cached.status, 304);
  });

  it('no presenta como listo un paquete ausente o incompleto', async () => {
    assert.equal((await api.request('GET', '/api/offline-maps/otra-region/package')).status, 404);
    assert.equal((await api.request('GET', '/api/offline-maps/incompleto/package')).status, 404);
  });

  it('no permite salir del directorio de mapas', async () => {
    assert.equal((await api.request('GET', '/api/offline-maps/..%2F..%2Fetc/package')).status, 404);
    const escape = await api.request('GET', '/api/offline-maps/escape/package');
    assert.equal(escape.status, 404);
  });
});
