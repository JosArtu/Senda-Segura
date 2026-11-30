// Text format for the SMS fallback (provider still to be selected):
//
//   SENDA1 <alert-uuid> <injury|lost|other> <lat>,<lon>[,<accuracy>]|SINGPS <unix-seconds>
//
// Example: "SENDA1 1b4e28ba-2fa1-4d3b-9c2e-0a1b2c3d4e5f injury 20.6512,-103.5436,8 1764300000"
// The sender number becomes the visitor phone. SMS is not end-to-end encrypted.

import { PHONE_PATTERN } from '../http/validation.js';

const PATTERN =
  /^SENDA1\s+(\S+)\s+(\S+)\s+(SINGPS|(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)(?:,(\d{1,5}(?:\.\d+)?))?)\s+(\d{9,11})\s*$/i;

export class SmsFormatError extends Error {}

export function parseSmsAlert(text, from) {
  if (typeof text !== 'string') throw new SmsFormatError('El mensaje está vacío.');
  const match = PATTERN.exec(text.trim());
  if (!match) throw new SmsFormatError('El mensaje no tiene el formato SENDA1.');
  const [, id, category, locationPart, lat, lon, accuracy, seconds] = match;
  const location =
    locationPart.toUpperCase() === 'SINGPS'
      ? null
      : {
          latitude: Number(lat),
          longitude: Number(lon),
          accuracyMeters: accuracy === undefined ? null : Number(accuracy),
        };
  // A sender the provider reports in an unusable form loses only the phone, not the alert.
  const normalized = typeof from === 'string' ? from.replace(/[\s().-]/g, '') : '';
  const phone = PHONE_PATTERN.test(normalized) ? normalized : undefined;
  return {
    id: id.toLowerCase(),
    category: category.toLowerCase(),
    createdAt: new Date(Number(seconds) * 1000).toISOString(),
    location,
    profile: phone ? { phone } : null,
  };
}
