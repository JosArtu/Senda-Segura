import { createHmac, timingSafeEqual } from 'node:crypto';

// Binary SOS payload carried over LoRa (version 1, big-endian):
//   0      version            uint8   = 0x01
//   1-16   alert id           16 bytes (UUID)
//   17     category           uint8   1 injury, 2 lost, 3 other
//   18-21  latitude           int32   degrees × 1e6, 0x7FFFFFFF = no fix
//   22-25  longitude          int32   degrees × 1e6, 0x7FFFFFFF = no fix
//   26-27  accuracy           uint16  meters, 0xFFFF = unknown
//   28-31  created at         uint32  Unix seconds
//   32-39  phone              8 bytes BCD, 0xF nibbles pad, all 0xFF = none
//   40-47  MAC (optional)     first 8 bytes of HMAC-SHA256(key, bytes 0-39)
// 40 bytes without MAC, 48 with MAC. Slower data rates use the short format further below.

export const PAYLOAD_VERSION = 1;
export const BODY_LENGTH = 40;
export const MAC_LENGTH = 8;
const NO_FIX = 0x7fffffff;
const UNKNOWN_ACCURACY = 0xffff;

const CATEGORY_CODES = { injury: 1, lost: 2, other: 3 };
const CODE_CATEGORIES = Object.fromEntries(Object.entries(CATEGORY_CODES).map(([k, v]) => [v, k]));

export class PayloadError extends Error {}

function uuidToBytes(uuid) {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}

function bytesToUuid(bytes) {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function encodePhone(phone) {
  const buffer = Buffer.alloc(8, 0xff);
  if (!phone) return buffer;
  const digits = phone.replace(/\D/g, '');
  if (digits.length > 16) throw new PayloadError('El teléfono tiene más de 16 dígitos.');
  const nibbles = digits.padEnd(16, 'f');
  return Buffer.from(nibbles, 'hex');
}

function decodePhone(bytes) {
  const nibbles = bytes.toString('hex');
  const end = nibbles.indexOf('f');
  const digits = end === -1 ? nibbles : nibbles.slice(0, end);
  if (/[a-e]/.test(digits) || /[^f]/.test(end === -1 ? '' : nibbles.slice(end))) {
    throw new PayloadError('Teléfono BCD inválido.');
  }
  return digits.length ? digits : null;
}

function mac(key, body) {
  return createHmac('sha256', key).update(body).digest().subarray(0, MAC_LENGTH);
}

export function encodeAlertPayload(alert, { key } = {}) {
  const body = Buffer.alloc(BODY_LENGTH);
  body.writeUInt8(PAYLOAD_VERSION, 0);
  uuidToBytes(alert.id).copy(body, 1);
  const code = CATEGORY_CODES[alert.category];
  if (!code) throw new PayloadError('Categoría desconocida.');
  body.writeUInt8(code, 17);
  const location = alert.location;
  body.writeInt32BE(location ? Math.round(location.latitude * 1e6) : NO_FIX, 18);
  body.writeInt32BE(location ? Math.round(location.longitude * 1e6) : NO_FIX, 22);
  const accuracy = location?.accuracyMeters;
  body.writeUInt16BE(
    accuracy === null || accuracy === undefined
      ? UNKNOWN_ACCURACY
      : Math.min(Math.round(accuracy), 0xfffe),
    26,
  );
  body.writeUInt32BE(Math.floor(Date.parse(alert.createdAt) / 1000), 28);
  encodePhone(alert.profile?.phone).copy(body, 32);
  return key ? Buffer.concat([body, mac(Buffer.from(key, 'hex'), body)]) : body;
}

// Returns an alert object shaped like the JSON API input, ready for parseAlert().
export function decodeAlertPayload(buffer, { key } = {}) {
  const expected = key ? BODY_LENGTH + MAC_LENGTH : BODY_LENGTH;
  if (buffer.length !== expected) {
    throw new PayloadError(
      `Longitud inválida: se esperaban ${expected} bytes y llegaron ${buffer.length}.`,
    );
  }
  const body = buffer.subarray(0, BODY_LENGTH);
  if (key) {
    const received = buffer.subarray(BODY_LENGTH);
    if (!timingSafeEqual(received, mac(Buffer.from(key, 'hex'), body))) {
      throw new PayloadError('La firma del mensaje no es válida.');
    }
  }
  const version = body.readUInt8(0);
  if (version !== PAYLOAD_VERSION) throw new PayloadError(`Versión no soportada: ${version}.`);
  const category = CODE_CATEGORIES[body.readUInt8(17)];
  if (!category) throw new PayloadError('Categoría desconocida.');
  const latRaw = body.readInt32BE(18);
  const lonRaw = body.readInt32BE(22);
  const accuracyRaw = body.readUInt16BE(26);
  const location =
    latRaw === NO_FIX || lonRaw === NO_FIX
      ? null
      : {
          latitude: latRaw / 1e6,
          longitude: lonRaw / 1e6,
          accuracyMeters: accuracyRaw === UNKNOWN_ACCURACY ? null : accuracyRaw,
        };
  const phone = decodePhone(body.subarray(32, 40));
  return {
    id: bytesToUuid(body.subarray(1, 17)),
    category,
    createdAt: new Date(body.readUInt32BE(28) * 1000).toISOString(),
    location,
    profile: phone ? { phone } : null,
  };
}

// Acknowledgment downlink: version, status code (1 = stored by the backend), alert id.
export function encodeAckPayload(alertId) {
  return Buffer.concat([Buffer.from([PAYLOAD_VERSION, 0x01]), uuidToBytes(alertId)]);
}

// Compact SOS payload for slow data rates (US915 DR0 carries 11 bytes), big-endian:
//   0      header             bits 7-4 version (1), bit 3 reserved (0),
//                             bit 2 no GPS fix, bits 1-0 category (1 injury, 2 lost, 3 other)
//   1-4    short alert id     first 4 bytes of the alert UUID
//   5-6    latitude           uint16 step on the fixed grid below, 0xFFFF = no fix
//   7-8    longitude          uint16 step on the fixed grid below, 0xFFFF = no fix
//   9      accuracy           uint8 meters, 254 = 254 m or more, 255 = unknown
//   10     age                uint8 minutes queued before sending, 255 = 255 or more
// Phone and name are not carried. The grid is part of the format, independent of the
// configurable service area, so firmware and backend always agree. Positions outside it
// must be sent as "no fix" or in the full format.

export const SHORT_PAYLOAD_VERSION = 1;
export const SHORT_LENGTH = 11;
export const SHORT_GRID = Object.freeze({
  minLatitude: 20.5,
  maxLatitude: 20.83,
  minLongitude: -103.77,
  maxLongitude: -103.37,
});
const GRID_STEPS = 0xfffe;
const NO_FIX_16 = 0xffff;
const NO_FIX_FLAG = 0x04;
const RESERVED_FLAG = 0x08;
const MAX_ACCURACY = 254;
const UNKNOWN_ACCURACY_8 = 255;
const MAX_AGE_MINUTES = 255;

// Placeholder UUID for an alert known only by its short id. Version 8 ("custom") never
// collides with the version 4 UUIDs the app generates.
const PARTIAL_SUFFIX = '-0000-8000-8000-000000000000';

export function shortIdOf(uuid) {
  return uuid.replace(/-/g, '').slice(0, 8).toLowerCase();
}

export function partialIdFor(shortId) {
  return `${shortId.toLowerCase()}${PARTIAL_SUFFIX}`;
}

export function isPartialId(id) {
  return typeof id === 'string' && id.toLowerCase().endsWith(PARTIAL_SUFFIX);
}

function toGrid(value, min, max) {
  return Math.round(((value - min) / (max - min)) * GRID_STEPS);
}

function fromGrid(step, min, max) {
  return Math.round((min + (step / GRID_STEPS) * (max - min)) * 1e6) / 1e6;
}

export function insideShortGrid({ latitude, longitude }) {
  return (
    latitude >= SHORT_GRID.minLatitude &&
    latitude <= SHORT_GRID.maxLatitude &&
    longitude >= SHORT_GRID.minLongitude &&
    longitude <= SHORT_GRID.maxLongitude
  );
}

// `sentAt` is when the beacon transmits; the difference with createdAt becomes the age.
export function encodeShortAlertPayload(alert, { sentAt = alert.createdAt } = {}) {
  const code = CATEGORY_CODES[alert.category];
  if (!code) throw new PayloadError('Categoría desconocida.');
  const location = alert.location;
  if (location && !insideShortGrid(location)) {
    throw new PayloadError('La ubicación está fuera de la cuadrícula del formato corto.');
  }
  const body = Buffer.alloc(SHORT_LENGTH);
  body.writeUInt8((SHORT_PAYLOAD_VERSION << 4) | (location ? 0 : NO_FIX_FLAG) | code, 0);
  Buffer.from(shortIdOf(alert.id), 'hex').copy(body, 1);
  const { minLatitude, maxLatitude, minLongitude, maxLongitude } = SHORT_GRID;
  body.writeUInt16BE(location ? toGrid(location.latitude, minLatitude, maxLatitude) : NO_FIX_16, 5);
  body.writeUInt16BE(
    location ? toGrid(location.longitude, minLongitude, maxLongitude) : NO_FIX_16,
    7,
  );
  const accuracy = location?.accuracyMeters;
  body.writeUInt8(
    accuracy === null || accuracy === undefined
      ? UNKNOWN_ACCURACY_8
      : Math.min(Math.round(accuracy), MAX_ACCURACY),
    9,
  );
  const ageMinutes = Math.floor((Date.parse(sentAt) - Date.parse(alert.createdAt)) / 60_000);
  body.writeUInt8(Math.min(Math.max(ageMinutes, 0), MAX_AGE_MINUTES), 10);
  return body;
}

// Returns the short id plus an alert shaped like the JSON API input, minus its id, which
// the caller resolves (an existing incident or a partial placeholder).
export function decodeShortAlertPayload(buffer, { receivedAt }) {
  if (buffer.length !== SHORT_LENGTH) {
    throw new PayloadError(
      `Longitud inválida: se esperaban ${SHORT_LENGTH} bytes y llegaron ${buffer.length}.`,
    );
  }
  const header = buffer.readUInt8(0);
  const version = header >> 4;
  if (version !== SHORT_PAYLOAD_VERSION) {
    throw new PayloadError(`Versión no soportada: ${version}.`);
  }
  if (header & RESERVED_FLAG) throw new PayloadError('Bit reservado activado.');
  const category = CODE_CATEGORIES[header & 0x03];
  if (!category) throw new PayloadError('Categoría desconocida.');

  const latStep = buffer.readUInt16BE(5);
  const lonStep = buffer.readUInt16BE(7);
  const noFix = Boolean(header & NO_FIX_FLAG);
  if (noFix !== (latStep === NO_FIX_16) || noFix !== (lonStep === NO_FIX_16)) {
    throw new PayloadError('La ubicación no coincide con el indicador de GPS.');
  }
  const accuracyRaw = buffer.readUInt8(9);
  const { minLatitude, maxLatitude, minLongitude, maxLongitude } = SHORT_GRID;
  const location = noFix
    ? null
    : {
        latitude: fromGrid(latStep, minLatitude, maxLatitude),
        longitude: fromGrid(lonStep, minLongitude, maxLongitude),
        accuracyMeters: accuracyRaw === UNKNOWN_ACCURACY_8 ? null : accuracyRaw,
      };
  const ageMinutes = buffer.readUInt8(10);
  return {
    shortId: buffer.subarray(1, 5).toString('hex'),
    alert: {
      category,
      createdAt: new Date(receivedAt - ageMinutes * 60_000).toISOString(),
      location,
      profile: null,
    },
  };
}

// Acknowledgment for a short alert: version, status (1 = stored), short id. 6 bytes.
export function encodeShortAckPayload(shortId) {
  return Buffer.concat([Buffer.from([PAYLOAD_VERSION, 0x01]), Buffer.from(shortId, 'hex')]);
}
