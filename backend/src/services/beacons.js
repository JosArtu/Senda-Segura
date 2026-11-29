import { conflict, notFound } from '../http/errors.js';

function toApi(row) {
  return {
    deviceId: row.device_id,
    name: row.name,
    active: Boolean(row.active),
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    lastFrameCounter: row.last_frame_counter,
  };
}

// Registry of beacons allowed to deliver alerts through the TTN webhook (least privilege).
export function createBeacons({ db, clock }) {
  const iso = () => new Date(clock.now()).toISOString();
  const getRow = db.prepare('SELECT * FROM beacons WHERE device_id = ?');

  return {
    register({ deviceId, name }) {
      if (getRow.get(deviceId)) throw conflict('La baliza ya está registrada.');
      db.prepare(
        'INSERT INTO beacons (device_id, name, active, created_at) VALUES (?, ?, 1, ?)',
      ).run(deviceId, name, iso());
      return toApi(getRow.get(deviceId));
    },

    update(deviceId, { name, active }) {
      const row = getRow.get(deviceId);
      if (!row) throw notFound('Baliza no encontrada.');
      db.prepare('UPDATE beacons SET name = ?, active = ? WHERE device_id = ?').run(
        name ?? row.name,
        active === undefined ? row.active : Number(active),
        deviceId,
      );
      return toApi(getRow.get(deviceId));
    },

    list() {
      return db.prepare('SELECT * FROM beacons ORDER BY device_id').all().map(toApi);
    },

    get(deviceId) {
      const row = getRow.get(deviceId);
      return row ? toApi(row) : null;
    },

    // Frame counters must increase. A counter at or below the last one is a replay,
    // unless the device was reset (counter restarts at 0 or 1), which LoRaWAN permits
    // only after a new join; the network server already rejects replays before that.
    checkFrameCounter(deviceId, frameCounter) {
      const row = getRow.get(deviceId);
      if (!row || frameCounter === null || frameCounter === undefined) return true;
      if (row.last_frame_counter === null) return true;
      return frameCounter > row.last_frame_counter || frameCounter <= 1;
    },

    markSeen(deviceId, frameCounter) {
      db.prepare(
        `UPDATE beacons SET last_seen_at = ?,
         last_frame_counter = COALESCE(?, last_frame_counter) WHERE device_id = ?`,
      ).run(iso(), frameCounter ?? null, deviceId);
    },
  };
}
