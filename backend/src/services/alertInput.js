import { EMERGENCY_CATEGORIES } from '../catalog.js';
import { normalizePhone, PHONE_PATTERN, Validator } from '../http/validation.js';

export const ALERT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const CLOCK_SKEW_MS = 5 * 60_000;

// Server-side validation of an alert from any channel (C07). Returns a normalized alert.
export function parseAlert(body, now) {
  const plain = body && typeof body === 'object' && !Array.isArray(body);
  const hasProfile = plain && body.profile && typeof body.profile === 'object';
  const input = hasProfile
    ? { ...body, profile: { ...body.profile, phone: normalizePhone(body.profile.phone) } }
    : body;
  const v = new Validator(input);
  const id = v.uuid('id');
  const category = v.oneOf('category', EMERGENCY_CATEGORIES);
  const createdAt = v.timestamp('createdAt', {
    notAfter: now + CLOCK_SKEW_MS,
    notBefore: now - ALERT_MAX_AGE_MS,
  });

  // A missing GPS fix is sent explicitly as `location: null`, never as made-up coordinates.
  let location = null;
  if (v.object('location')) {
    const latitude = v.number('location.latitude', { required: true, min: -90, max: 90 });
    const longitude = v.number('location.longitude', { required: true, min: -180, max: 180 });
    const accuracyMeters = v.number('location.accuracyMeters', { min: 0, max: 10_000 });
    location = { latitude, longitude, accuracyMeters: accuracyMeters ?? null };
  }

  let profile = null;
  if (v.object('profile')) {
    const name = v.string('profile.name', { max: 80 });
    const phone = v.string('profile.phone', { pattern: PHONE_PATTERN, max: 16 });
    if (name || phone) profile = { name: name ?? null, phone: phone ?? null };
  }

  const note = v.string('note', { max: 280 });
  v.assert();
  return { id, category, createdAt, location, profile, note: note ?? null };
}
