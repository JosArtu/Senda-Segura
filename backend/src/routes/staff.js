import { Router } from 'express';

import { INCIDENT_STATUSES, TRAIL_EVENT_STATUSES } from '../catalog.js';
import { bearerToken, requireStaff } from '../http/auth.js';
import { badRequest, notFound } from '../http/errors.js';
import { requireJson } from '../http/middleware.js';
import { isUuid, Validator } from '../http/validation.js';
import { parseTrailEvent } from '../services/trailEvents.js';

function parseLimit(value, fallback, max) {
  if (value === undefined) return fallback;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw badRequest(`limit debe ser un entero de 1 a ${max}.`);
  }
  return limit;
}

function incidentId(req) {
  if (!isUuid(req.params.id)) throw notFound('Incidente no encontrado.');
  return req.params.id.toLowerCase();
}

// Ranger dashboard API. Every route requires an active staff session.
export function staffRoutes({ services, heartbeatMs, clock }) {
  const router = Router();
  const { auth, incidents, trailEvents, audit, events } = services;
  router.use(requireStaff(auth));

  router.get('/incidents', (req, res) => {
    const statuses = req.query.status ? String(req.query.status).split(',') : undefined;
    if (statuses?.some((status) => !INCIDENT_STATUSES.includes(status))) {
      throw badRequest(`status debe ser uno o más de: ${INCIDENT_STATUSES.join(', ')}.`);
    }
    let before;
    if (req.query.before !== undefined) {
      const time = Date.parse(String(req.query.before));
      if (Number.isNaN(time)) throw badRequest('before debe ser una fecha ISO 8601.');
      before = new Date(time).toISOString();
    }
    const limit = parseLimit(req.query.limit, 100, 500);
    res.json({ incidents: incidents.list({ statuses, limit, before }) });
  });

  // Server-Sent Events. Use fetch() with the Authorization header to consume it; the
  // token is never accepted in the URL so it does not end up in logs or history.
  router.get('/incidents/stream', (req, res) => {
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    let eventId = 0;
    const send = (type, data) => {
      eventId += 1;
      res.write(`id: ${eventId}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    res.write('retry: 5000\n\n');
    send('ready', { user: req.staff.username });

    // The session is checked before every event and on each heartbeat, so a revoked or
    // expired session stops receiving incidents immediately.
    const token = bearerToken(req);
    let open = true;
    const stillValid = () => {
      if (!open) return false;
      if (auth.authenticate(token)) return true;
      open = false;
      send('session-expired', {});
      res.end();
      return false;
    };
    const unsubscribe = events.subscribe(({ type, data }) => {
      if (stillValid()) send(type, data);
    });
    const heartbeat = setInterval(() => {
      if (stillValid()) res.write(': ping\n\n');
    }, heartbeatMs);
    heartbeat.unref?.();
    res.on('close', () => {
      open = false;
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  router.get('/incidents/:id', (req, res) => {
    const id = incidentId(req);
    const incident = incidents.get(id);
    audit.record('incident.view', { staffId: req.staff.id, targetType: 'incident', targetId: id });
    res.json({ incident });
  });

  router.patch('/incidents/:id/status', requireJson, (req, res) => {
    const id = incidentId(req);
    const v = new Validator(req.body);
    const status = v.oneOf('status', INCIDENT_STATUSES);
    const note = v.string('note', { max: 1000 });
    v.assert();
    const incident = incidents.changeStatus(id, status, { staffId: req.staff.id, note });
    audit.record('incident.status', {
      staffId: req.staff.id,
      targetType: 'incident',
      targetId: id,
      detail: { status },
    });
    res.json({ incident });
  });

  router.post('/incidents/:id/notes', requireJson, (req, res) => {
    const id = incidentId(req);
    const v = new Validator(req.body);
    const note = v.string('note', { required: true, max: 1000 });
    v.assert();
    const incident = incidents.addNote(id, { staffId: req.staff.id, note });
    audit.record('incident.note', { staffId: req.staff.id, targetType: 'incident', targetId: id });
    res.status(201).json({ incident });
  });

  router.get('/trail-events', (req, res) => {
    const status = req.query.status;
    if (status !== undefined && !TRAIL_EVENT_STATUSES.includes(status)) {
      throw badRequest(`status debe ser uno de: ${TRAIL_EVENT_STATUSES.join(', ')}.`);
    }
    res.json({
      events: trailEvents.listForStaff({ status, limit: parseLimit(req.query.limit, 200, 500) }),
    });
  });

  // Rescue-team notices are published immediately.
  router.post('/trail-events', requireJson, (req, res) => {
    const event = parseTrailEvent(req.body, clock.now());
    const result = trailEvents.publishAsStaff(event, req.staff.id);
    audit.record('trail_event.create', {
      staffId: req.staff.id,
      targetType: 'trail_event',
      targetId: result.event.id,
    });
    res.status(result.duplicate ? 200 : 201).json(result);
  });

  router.patch('/trail-events/:id', requireJson, (req, res) => {
    if (!isUuid(req.params.id)) throw notFound('Aviso no encontrado.');
    const v = new Validator(req.body);
    const status = v.oneOf('status', TRAIL_EVENT_STATUSES);
    v.assert();
    const event = trailEvents.moderate(req.params.id.toLowerCase(), status, req.staff.id);
    audit.record('trail_event.moderate', {
      staffId: req.staff.id,
      targetType: 'trail_event',
      targetId: event.id,
      detail: { status },
    });
    res.json({ event });
  });

  return router;
}
