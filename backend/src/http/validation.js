import { badRequest } from './errors.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Collects field errors so the client receives every problem in one response.
export class Validator {
  constructor(input) {
    this.input = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
    this.errors = [];
  }

  fail(field, message) {
    this.errors.push({ field, message });
    return undefined;
  }

  get(path) {
    return path
      .split('.')
      .reduce((value, key) => (value == null ? undefined : value[key]), this.input);
  }

  string(path, { required = false, max = 1000, min = 0, pattern, trim = true } = {}) {
    const raw = this.get(path);
    if (raw === undefined || raw === null || raw === '') {
      return required ? this.fail(path, 'Es obligatorio.') : undefined;
    }
    if (typeof raw !== 'string') return this.fail(path, 'Debe ser texto.');
    const value = trim ? raw.trim() : raw;
    if (required && value.length === 0) return this.fail(path, 'Es obligatorio.');
    if (value.length < min) return this.fail(path, `Debe tener al menos ${min} caracteres.`);
    if (value.length > max) return this.fail(path, `Debe tener como máximo ${max} caracteres.`);
    if (pattern && !pattern.test(value)) return this.fail(path, 'Formato inválido.');
    return value.length === 0 ? undefined : value;
  }

  number(path, { required = false, min = -Infinity, max = Infinity, integer = false } = {}) {
    const raw = this.get(path);
    if (raw === undefined || raw === null) {
      return required ? this.fail(path, 'Es obligatorio.') : undefined;
    }
    if (typeof raw !== 'number' || !Number.isFinite(raw))
      return this.fail(path, 'Debe ser un número.');
    if (integer && !Number.isInteger(raw)) return this.fail(path, 'Debe ser un número entero.');
    if (raw < min || raw > max) return this.fail(path, `Debe estar entre ${min} y ${max}.`);
    return raw;
  }

  oneOf(path, values, { required = true } = {}) {
    const raw = this.get(path);
    if (raw === undefined || raw === null || raw === '') {
      return required ? this.fail(path, 'Es obligatorio.') : undefined;
    }
    if (!values.includes(raw)) return this.fail(path, `Debe ser uno de: ${values.join(', ')}.`);
    return raw;
  }

  uuid(path, { required = true } = {}) {
    const value = this.string(path, { required, max: 36 });
    if (value === undefined) return undefined;
    if (!UUID_PATTERN.test(value)) return this.fail(path, 'Debe ser un UUID.');
    return value.toLowerCase();
  }

  timestamp(path, { required = true, notAfter, notBefore } = {}) {
    const value = this.string(path, { required, max: 40 });
    if (value === undefined) return undefined;
    const time = Date.parse(value);
    if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || Number.isNaN(time)) {
      return this.fail(path, 'Debe ser una fecha ISO 8601.');
    }
    if (notAfter !== undefined && time > notAfter)
      return this.fail(path, 'La fecha está en el futuro.');
    if (notBefore !== undefined && time < notBefore)
      return this.fail(path, 'La fecha es demasiado antigua.');
    return new Date(time).toISOString();
  }

  object(path, { required = false } = {}) {
    const raw = this.get(path);
    if (raw === undefined || raw === null) {
      if (required) this.fail(path, 'Es obligatorio.');
      return false;
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      this.fail(path, 'Debe ser un objeto.');
      return false;
    }
    return true;
  }

  assert() {
    if (!this.input) throw badRequest('El cuerpo debe ser un objeto JSON.');
    if (this.errors.length > 0) throw badRequest('Hay campos inválidos.', this.errors);
  }
}

export function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export const PHONE_PATTERN = /^\+?\d{10,15}$/;

// Accepts common separators the app may keep, then stores digits with an optional "+".
export function normalizePhone(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/[\s().-]/g, '');
}
