import { createReadStream } from 'node:fs';

import { Router } from 'express';

import {
  CONTENT_NOTICE,
  emergencyCategories,
  safetyTips,
  trailEventCategories,
  trails,
} from '../catalog.js';
import { notFound } from '../http/errors.js';
import { isUuid } from '../http/validation.js';

export function publicRoutes({ services, limiters, startedAt, clock }) {
  const router = Router();
  // The limiter is attached per route: `router.use()` here would also throttle every other
  // /api route mounted after this router, including the TTN and SMS alert webhooks.
  const get = (path, ...handlers) => router.get(path, limiters.public, ...handlers);

  get('/health', (req, res) => {
    services.db.prepare('SELECT 1').get();
    res.json({
      status: 'ok',
      time: new Date(clock.now()).toISOString(),
      uptimeSeconds: Math.round((clock.now() - startedAt) / 1000),
      integrations: {
        ttnDownlinks: services.ttn.configured,
        ttnUplinks: Boolean(services.config.ttn.webhookSecret),
        sms: Boolean(services.config.sms.webhookSecret),
      },
    });
  });

  get('/emergency-categories', (req, res) => res.json({ categories: emergencyCategories }));
  get('/trail-event-categories', (req, res) => res.json({ categories: trailEventCategories }));
  get('/safety-tips', (req, res) => res.json({ tips: safetyTips, notice: CONTENT_NOTICE }));
  get('/trails', (req, res) => res.json({ trails, notice: CONTENT_NOTICE }));
  get('/trails/:id', (req, res) => {
    const trail = trails.find((item) => item.id === req.params.id);
    if (!trail) throw notFound('Ruta no encontrada.');
    res.json({ trail, notice: CONTENT_NOTICE });
  });

  // Bundle the app can store for offline use (FR-01, FR-10).
  get('/content', (req, res) => {
    res.json({
      generatedAt: new Date(clock.now()).toISOString(),
      notice: CONTENT_NOTICE,
      trails,
      safetyTips,
      emergencyCategories,
      trailEventCategories,
      trailEvents: services.trailEvents.listPublished(),
    });
  });

  get('/trail-events', (req, res) => res.json({ events: services.trailEvents.listPublished() }));
  get('/trail-events/:id', (req, res) => {
    if (!isUuid(req.params.id)) throw notFound('El aviso no está disponible.');
    res.json({ event: services.trailEvents.getPublished(req.params.id.toLowerCase()) });
  });

  get('/offline-maps/:region/package', async (req, res) => {
    const { manifest } = await services.offlineMaps.load(req.params.region);
    res.set('Cache-Control', 'no-cache');
    res.set('ETag', `"${manifest.sha256}"`);
    res.json({ package: manifest });
  });

  get('/offline-maps/:region/package/download', async (req, res) => {
    const { file, manifest } = await services.offlineMaps.load(req.params.region);
    const etag = `"${manifest.sha256}"`;
    res.set({
      'Cache-Control': 'no-cache',
      ETag: etag,
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${manifest.fileName}"`,
      'X-Package-Version': manifest.version,
      'X-Package-Sha256': manifest.sha256,
    });
    if (req.get('if-none-match') === etag) return res.status(304).end();
    res.set('Content-Length', String(manifest.sizeBytes));
    await new Promise((done, fail) => {
      const stream = createReadStream(file);
      stream.on('error', fail);
      res.on('close', done);
      stream.pipe(res);
    });
  });

  return router;
}
