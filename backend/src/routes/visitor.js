import { Router } from 'express';

import { notFound } from '../http/errors.js';
import { requireJson } from '../http/middleware.js';
import { isUuid } from '../http/validation.js';
import { parseAlert } from '../services/alertInput.js';
import { parseTrailEvent } from '../services/trailEvents.js';

// Endpoints the visitor app calls directly over the Internet.
export function visitorRoutes({ services, limiters, clock }) {
  const router = Router();

  // 201 the first time an alert ID is stored, 200 for any retry with the same ID. Either
  // way the response is the backend acknowledgment the phone may show as "confirmado".
  router.post('/alerts', limiters.alerts, requireJson, (req, res) => {
    const alert = parseAlert(req.body, clock.now());
    const { duplicate } = services.incidents.ingest(alert, { channel: 'internet' });
    res.status(duplicate ? 200 : 201).json({
      duplicate,
      alert: services.incidents.deliveryStatus(alert.id),
    });
  });

  router.get('/alerts/:id', limiters.public, (req, res) => {
    if (!isUuid(req.params.id)) throw notFound('No hay una alerta con ese identificador.');
    res.json({ alert: services.incidents.deliveryStatus(req.params.id.toLowerCase()) });
  });

  router.post('/trail-events', limiters.reports, requireJson, (req, res) => {
    const event = parseTrailEvent(req.body, clock.now(), { requireId: true });
    const result = services.trailEvents.report(event);
    res.status(result.duplicate ? 200 : 201).json({
      duplicate: result.duplicate,
      event: result.event,
      reviewStatus: result.status,
    });
  });

  return router;
}
