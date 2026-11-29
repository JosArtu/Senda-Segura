import { transaction } from '../db.js';
import { badRequest, conflict, notFound } from '../http/errors.js';
import { INCIDENT_TRANSITIONS } from '../catalog.js';
import { isPartialId, partialIdFor, shortIdOf } from './loraPayload.js';

// A short LoRa alert only carries the first 4 bytes of the alert UUID. It is matched to an
// incident with that prefix and category received within this window.
export const SHORT_ID_MATCH_WINDOW_MS = 24 * 60 * 60_000;

function insideArea(location, area) {
  return (
    location.latitude >= area.minLatitude &&
    location.latitude <= area.maxLatitude &&
    location.longitude >= area.minLongitude &&
    location.longitude <= area.maxLongitude
  );
}

function locationOf(row) {
  if (row.latitude === null || row.longitude === null) return null;
  return { latitude: row.latitude, longitude: row.longitude, accuracyMeters: row.accuracy_meters };
}

function summary(row) {
  return {
    id: row.id,
    category: row.category,
    status: row.status,
    alertCreatedAt: row.alert_created_at,
    receivedAt: row.received_at,
    statusUpdatedAt: row.status_updated_at,
    firstChannel: row.first_channel,
    location: locationOf(row),
    outsideServiceArea: Boolean(row.outside_service_area),
    assignedTo: row.assigned_to,
    partialId: isPartialId(row.id),
  };
}

// Stream payloads exclude names, phones, and notes (C08); the dashboard fetches details.
export function streamPayload(row) {
  return summary(row);
}

export function createIncidents({ db, clock, events, audit, serviceArea }) {
  const iso = () => new Date(clock.now()).toISOString();
  const getRow = db.prepare('SELECT * FROM incidents WHERE id = ?');

  function receipts(id) {
    return db
      .prepare(
        `SELECT channel, received_at, beacon_id, ack_status FROM incident_receipts
         WHERE incident_id = ? ORDER BY id`,
      )
      .all(id)
      .map((row) => ({
        channel: row.channel,
        receivedAt: row.received_at,
        beaconId: row.beacon_id,
        ackStatus: row.ack_status,
      }));
  }

  function history(id) {
    return db
      .prepare(
        `SELECT h.*, u.display_name FROM incident_history h
         LEFT JOIN staff_users u ON u.id = h.staff_id
         WHERE h.incident_id = ? ORDER BY h.id`,
      )
      .all(id)
      .map((row) => ({
        type: row.from_status !== null && row.from_status === row.to_status ? 'nota' : 'estado',
        fromStatus: row.from_status,
        toStatus: row.to_status,
        changedAt: row.changed_at,
        staffId: row.staff_id,
        staffName: row.display_name,
        note: row.note,
      }));
  }

  function detail(row) {
    return {
      ...summary(row),
      visitor: row.anonymized_at ? null : { name: row.visitor_name, phone: row.visitor_phone },
      note: row.note,
      beaconId: row.beacon_id,
      anonymizedAt: row.anonymized_at,
      receipts: receipts(row.id),
      history: history(row.id),
    };
  }

  function addReceipt(id, { channel, beaconId = null, frameCounter = null }, receivedAt) {
    return db
      .prepare(
        `INSERT INTO incident_receipts (incident_id, channel, received_at, beacon_id, frame_counter)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, channel, receivedAt, beaconId, frameCounter).lastInsertRowid;
  }

  const windowStart = () => new Date(clock.now() - SHORT_ID_MATCH_WINDOW_MS).toISOString();

  // When the full alert arrives after its short LoRa version, the placeholder incident takes
  // the real UUID so the phone, the dashboard, and later receipts all use one identifier.
  function adoptPartial(alert) {
    if (isPartialId(alert.id)) return undefined;
    const partialId = partialIdFor(shortIdOf(alert.id));
    const partial = getRow.get(partialId);
    if (
      !partial ||
      partial.category !== alert.category ||
      partial.anonymized_at ||
      partial.received_at < windowStart()
    ) {
      return undefined;
    }
    db.exec('PRAGMA defer_foreign_keys = ON');
    db.prepare('UPDATE incidents SET id = ?, alert_created_at = ? WHERE id = ?').run(
      alert.id,
      // The full alert has the exact creation time; the short one only had minutes of age.
      alert.createdAt,
      partialId,
    );
    db.prepare('UPDATE incident_receipts SET incident_id = ? WHERE incident_id = ?').run(
      alert.id,
      partialId,
    );
    db.prepare('UPDATE incident_history SET incident_id = ? WHERE incident_id = ?').run(
      alert.id,
      partialId,
    );
    db.prepare(
      `UPDATE audit_log SET target_id = ? WHERE target_type = 'incident' AND target_id = ?`,
    ).run(alert.id, partialId);
    // The 4-byte prefix is a weaker proof than the full UUID, so every adoption is audited
    // for rangers to review if the merged contact data looks wrong.
    audit?.record('incident.adopt_partial', {
      targetType: 'incident',
      targetId: alert.id,
      detail: { from: partialId },
    });
    return getRow.get(alert.id);
  }

  return {
    // Short LoRa alert: the identifier of a matching incident (full UUID preferred), or a
    // placeholder built from the short id when none was received yet.
    resolveShortId(shortId, category) {
      const prefix = shortId.toLowerCase();
      const rows = db
        .prepare(
          `SELECT id FROM incidents WHERE substr(id, 1, 8) = ? AND category = ?
           AND received_at >= ? AND anonymized_at IS NULL ORDER BY received_at DESC`,
        )
        .all(prefix, category, windowStart());
      const full = rows.find((row) => !isPartialId(row.id));
      return (full ?? rows[0])?.id ?? partialIdFor(prefix);
    },

    // Idempotent on the client-generated alert ID (C12): retries and repeated receipts
    // through other channels add a receipt but never a second incident.
    ingest(alert, transport) {
      // Placeholder ids are created by the backend for short LoRa alerts only. Accepting them
      // from other channels would merge into a placeholder without the audited adoption.
      if (isPartialId(alert.id) && !transport.short) {
        throw badRequest('Identificador de alerta inválido.', [
          { field: 'id', message: 'Usa el UUID generado por la app.' },
        ]);
      }
      const now = iso();
      const result = transaction(db, () => {
        const existing = getRow.get(alert.id) ?? adoptPartial(alert);
        if (existing) {
          if (existing.category !== alert.category) {
            throw conflict('El identificador ya corresponde a una alerta con otra categoría.');
          }
          const receiptId = addReceipt(alert.id, transport, now);
          // Fill details a previous, smaller payload could not carry (for example LoRa
          // has no name). Never overwrite values that were already received.
          if (!existing.anonymized_at) {
            const fill = {
              latitude: existing.latitude ?? alert.location?.latitude ?? null,
              longitude: existing.longitude ?? alert.location?.longitude ?? null,
              accuracy:
                existing.latitude === null
                  ? (alert.location?.accuracyMeters ?? null)
                  : existing.accuracy_meters,
              name: existing.visitor_name ?? alert.profile?.name ?? null,
              phone: existing.visitor_phone ?? alert.profile?.phone ?? null,
              note: existing.note ?? alert.note ?? null,
            };
            const outside =
              fill.latitude === null
                ? 0
                : Number(
                    !insideArea(
                      { latitude: fill.latitude, longitude: fill.longitude },
                      serviceArea,
                    ),
                  );
            db.prepare(
              `UPDATE incidents SET latitude = ?, longitude = ?, accuracy_meters = ?,
               visitor_name = ?, visitor_phone = ?, note = ?, outside_service_area = ?,
               beacon_id = COALESCE(beacon_id, ?) WHERE id = ?`,
            ).run(
              fill.latitude,
              fill.longitude,
              fill.accuracy,
              fill.name,
              fill.phone,
              fill.note,
              outside,
              transport.beaconId ?? null,
              alert.id,
            );
          }
          return { row: getRow.get(alert.id), duplicate: true, receiptId };
        }

        const location = alert.location ?? null;
        db.prepare(
          `INSERT INTO incidents (id, category, alert_created_at, received_at, first_channel,
             latitude, longitude, accuracy_meters, outside_service_area, visitor_name, visitor_phone,
             note, beacon_id, status, status_updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recibida', ?)`,
        ).run(
          alert.id,
          alert.category,
          alert.createdAt,
          now,
          transport.channel,
          location?.latitude ?? null,
          location?.longitude ?? null,
          location?.accuracyMeters ?? null,
          location ? Number(!insideArea(location, serviceArea)) : 0,
          alert.profile?.name ?? null,
          alert.profile?.phone ?? null,
          alert.note ?? null,
          transport.beaconId ?? null,
          now,
        );
        const receiptId = addReceipt(alert.id, transport, now);
        db.prepare(
          `INSERT INTO incident_history (incident_id, from_status, to_status, changed_at)
           VALUES (?, NULL, 'recibida', ?)`,
        ).run(alert.id, now);
        return { row: getRow.get(alert.id), duplicate: false, receiptId };
      });

      events.publish(
        result.duplicate ? 'incident.receipt' : 'incident.created',
        streamPayload(result.row),
      );
      return result;
    },

    exists(id) {
      return Boolean(getRow.get(id));
    },

    setReceiptAck(receiptId, ackStatus) {
      db.prepare('UPDATE incident_receipts SET ack_status = ? WHERE id = ?').run(
        ackStatus,
        receiptId,
      );
    },

    // Delivery view for the visitor's phone: no personal details, only what was received.
    // A phone whose alert only reached the backend in the short LoRa format still finds it.
    deliveryStatus(id) {
      let row = getRow.get(id);
      if (!row && !isPartialId(id) && /^[0-9a-f]{8}-/.test(id)) {
        const partial = getRow.get(partialIdFor(shortIdOf(id)));
        if (partial && partial.received_at >= windowStart()) row = partial;
      }
      if (!row) throw notFound('No hay una alerta con ese identificador.');
      return {
        id,
        delivery: 'confirmado',
        receivedAt: row.received_at,
        channels: [...new Set(receipts(row.id).map((receipt) => receipt.channel))],
        incidentStatus: row.status,
        statusUpdatedAt: row.status_updated_at,
      };
    },

    list({ statuses, limit = 100, before } = {}) {
      const conditions = [];
      const params = [];
      if (statuses?.length) {
        conditions.push(`status IN (${statuses.map(() => '?').join(', ')})`);
        params.push(...statuses);
      }
      if (before) {
        conditions.push('received_at < ?');
        params.push(before);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      return db
        .prepare(`SELECT * FROM incidents ${where} ORDER BY received_at DESC, id LIMIT ?`)
        .all(...params, limit)
        .map((row) => ({
          ...summary(row),
          visitorName: row.anonymized_at ? null : row.visitor_name,
        }));
    },

    get(id) {
      const row = getRow.get(id);
      if (!row) throw notFound('Incidente no encontrado.');
      return detail(row);
    },

    changeStatus(id, toStatus, { staffId, note }) {
      const row = transaction(db, () => {
        const current = getRow.get(id);
        if (!current) throw notFound('Incidente no encontrado.');
        if (!INCIDENT_TRANSITIONS[current.status].includes(toStatus)) {
          throw conflict(`No se puede cambiar de "${current.status}" a "${toStatus}".`, {
            allowed: INCIDENT_TRANSITIONS[current.status],
          });
        }
        if (current.status === 'recibida' && toStatus === 'cerrada' && !note) {
          throw badRequest('Cerrar un incidente sin atención requiere una nota.', [
            { field: 'note', message: 'Es obligatorio.' },
          ]);
        }
        const now = iso();
        db.prepare(
          `UPDATE incidents SET status = ?, status_updated_at = ?,
           assigned_to = CASE WHEN ? = 'en_atencion' THEN ? ELSE assigned_to END
           WHERE id = ?`,
        ).run(toStatus, now, toStatus, staffId, id);
        db.prepare(
          `INSERT INTO incident_history (incident_id, from_status, to_status, changed_at, staff_id, note)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(id, current.status, toStatus, now, staffId, note ?? null);
        return getRow.get(id);
      });
      events.publish('incident.updated', streamPayload(row));
      return detail(row);
    },

    addNote(id, { staffId, note }) {
      const row = getRow.get(id);
      if (!row) throw notFound('Incidente no encontrado.');
      db.prepare(
        `INSERT INTO incident_history (incident_id, from_status, to_status, changed_at, staff_id, note)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, row.status, row.status, iso(), staffId, note);
      return detail(row);
    },

    // C10: removes personal data from incidents closed before the retention cutoff.
    // Coordinates are rounded to ~100 m so attended-incident statistics remain useful.
    anonymizeClosedBefore(cutoffIso) {
      return transaction(db, () => {
        const ids = db
          .prepare(
            `SELECT id FROM incidents
             WHERE status = 'cerrada' AND anonymized_at IS NULL AND status_updated_at < ?`,
          )
          .all(cutoffIso)
          .map((row) => row.id);
        const now = iso();
        for (const id of ids) {
          db.prepare(
            `UPDATE incidents SET visitor_name = NULL, visitor_phone = NULL, note = NULL,
             latitude = ROUND(latitude, 3), longitude = ROUND(longitude, 3), anonymized_at = ?
             WHERE id = ?`,
          ).run(now, id);
          db.prepare('UPDATE incident_history SET note = NULL WHERE incident_id = ?').run(id);
        }
        return ids.length;
      });
    },
  };
}
