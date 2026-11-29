import { randomUUID } from 'node:crypto';

import {
  MAP_BOUNDS,
  TRAIL_EVENT_CATEGORIES,
  TRAIL_EVENT_LIMITS,
  TRAIL_EVENT_STATUSES,
} from '../catalog.js';
import { notFound } from '../http/errors.js';
import { Validator } from '../http/validation.js';

export function parseTrailEvent(body, now, { requireId = false } = {}) {
  const v = new Validator(body);
  const id = v.uuid('id', { required: requireId });
  const category = v.oneOf('category', TRAIL_EVENT_CATEGORIES);
  const customTitle = v.string('customTitle', { max: TRAIL_EVENT_LIMITS.title });
  const description = v.string('description', { max: TRAIL_EVENT_LIMITS.description }) ?? '';
  if (category === 'other') {
    if (!customTitle) v.fail('customTitle', 'Es obligatorio para "Otro".');
    if (!description) v.fail('description', 'Es obligatorio para "Otro".');
  }
  v.object('point', { required: true });
  const x = v.number('point.x', { required: true, min: 0, max: MAP_BOUNDS.width });
  const y = v.number('point.y', { required: true, min: 0, max: MAP_BOUNDS.height });
  const label = v.string('point.label', { required: true, max: TRAIL_EVENT_LIMITS.label });
  const createdAt = v.timestamp('createdAt', {
    required: false,
    notAfter: now + 5 * 60_000,
    notBefore: now - 30 * 24 * 60 * 60_000,
  });
  v.assert();
  return {
    id: id ?? randomUUID(),
    category,
    customTitle: category === 'other' ? customTitle : null,
    description,
    point: { x, y, label },
    createdAt: createdAt ?? new Date(now).toISOString(),
  };
}

function toApi(row, { includeModeration = false } = {}) {
  const event = {
    id: row.id,
    category: row.category,
    customTitle: row.custom_title ?? undefined,
    description: row.description,
    point: { x: row.x, y: row.y, label: row.label },
    source: row.source,
    createdAt: row.created_at,
  };
  if (includeModeration) {
    Object.assign(event, {
      status: row.status,
      reportedAt: row.reported_at,
      createdBy: row.created_by,
      reviewedBy: row.reviewed_by,
      reviewedAt: row.reviewed_at,
    });
  }
  return event;
}

export function createTrailEvents({ db, clock, events }) {
  const iso = () => new Date(clock.now()).toISOString();
  const getRow = db.prepare('SELECT * FROM trail_events WHERE id = ?');

  return {
    // Visitor reports wait for ranger review before other visitors see them.
    // Retries with the same id are idempotent.
    report(event) {
      const existing = getRow.get(event.id);
      if (existing) return { event: toApi(existing), duplicate: true, status: existing.status };
      db.prepare(
        `INSERT INTO trail_events (id, category, custom_title, description, x, y, label, source,
           status, created_at, reported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'visitante', 'pendiente', ?, ?)`,
      ).run(
        event.id,
        event.category,
        event.customTitle,
        event.description,
        event.point.x,
        event.point.y,
        event.point.label,
        event.createdAt,
        iso(),
      );
      const row = getRow.get(event.id);
      events.publish('trail-event.reported', toApi(row, { includeModeration: true }));
      return { event: toApi(row), duplicate: false, status: row.status };
    },

    publishAsStaff(event, staffId) {
      const existing = getRow.get(event.id);
      if (existing) return { event: toApi(existing, { includeModeration: true }), duplicate: true };
      const now = iso();
      db.prepare(
        `INSERT INTO trail_events (id, category, custom_title, description, x, y, label, source,
           status, created_at, reported_at, created_by, reviewed_by, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'rescatista', 'publicado', ?, ?, ?, ?, ?)`,
      ).run(
        event.id,
        event.category,
        event.customTitle,
        event.description,
        event.point.x,
        event.point.y,
        event.point.label,
        event.createdAt,
        now,
        staffId,
        staffId,
        now,
      );
      const row = getRow.get(event.id);
      events.publish('trail-event.published', toApi(row));
      return { event: toApi(row, { includeModeration: true }), duplicate: false };
    },

    listPublished() {
      return db
        .prepare("SELECT * FROM trail_events WHERE status = 'publicado' ORDER BY created_at DESC")
        .all()
        .map((row) => toApi(row));
    },

    listForStaff({ status, limit = 200 } = {}) {
      const rows = status
        ? db
            .prepare(
              'SELECT * FROM trail_events WHERE status = ? ORDER BY reported_at DESC LIMIT ?',
            )
            .all(status, limit)
        : db.prepare('SELECT * FROM trail_events ORDER BY reported_at DESC LIMIT ?').all(limit);
      return rows.map((row) => toApi(row, { includeModeration: true }));
    },

    getPublished(id) {
      const row = getRow.get(id);
      if (!row || row.status !== 'publicado') throw notFound('El aviso no está disponible.');
      return toApi(row);
    },

    moderate(id, status, staffId) {
      if (!TRAIL_EVENT_STATUSES.includes(status)) throw new Error('Estado inválido.');
      const row = getRow.get(id);
      if (!row) throw notFound('Aviso no encontrado.');
      db.prepare(
        'UPDATE trail_events SET status = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?',
      ).run(status, staffId, iso(), id);
      const updated = getRow.get(id);
      if (status === 'publicado') events.publish('trail-event.published', toApi(updated));
      if (row.status === 'publicado' && status !== 'publicado') {
        events.publish('trail-event.withdrawn', { id });
      }
      return toApi(updated, { includeModeration: true });
    },
  };
}
