import { createHash, timingSafeEqual } from 'node:crypto';

import { forbidden, HttpError, unauthorized } from './errors.js';

export function bearerToken(req) {
  const header = req.get('authorization') ?? '';
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(header);
  return match ? match[1] : null;
}

// Every staff operation re-validates the session (C03). Roles: ranger < admin.
export function requireStaff(auth, roles = ['ranger', 'admin']) {
  return (req, res, next) => {
    const session = auth.authenticate(bearerToken(req));
    if (!session) {
      res.set('WWW-Authenticate', 'Bearer');
      return next(unauthorized('La sesión no es válida o expiró.'));
    }
    if (!roles.includes(session.user.role)) return next(forbidden());
    req.session = session;
    req.staff = session.user;
    next();
  };
}

function safeEqual(a, b) {
  const left = createHash('sha256').update(String(a)).digest();
  const right = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(left, right);
}

// Shared-secret check for integration webhooks (TTN, SMS provider). A correct secret is
// always accepted, even from a client over the failure limit, so an attacker sharing an
// address with the provider can never block emergency traffic. Guessing is impractical
// anyway (secrets have at least 16 characters); the limit only throttles wrong attempts.
export function requireWebhookSecret(secret, { failures, headerName = 'x-webhook-secret' } = {}) {
  return (req, res, next) => {
    if (!secret) {
      return next(
        new HttpError(503, 'integracion_no_configurada', 'Esta integración no está configurada.'),
      );
    }
    const provided = req.get(headerName);
    if (provided && safeEqual(provided, secret)) return next();
    const wait = failures?.retryAfter(req) ?? 0;
    if (wait > 0) {
      const error = new HttpError(
        429,
        'demasiados_intentos',
        'Demasiadas credenciales inválidas. Intenta más tarde.',
      );
      error.headers = { 'Retry-After': String(wait) };
      return next(error);
    }
    failures?.record(req);
    next(unauthorized('Credencial de integración inválida.'));
  };
}
