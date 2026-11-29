import { clientBucket } from './clientAddress.js';
import { HttpError } from './errors.js';

export function securityHeaders(req, res, next) {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Cross-Origin-Resource-Policy': 'same-site',
    'Cache-Control': 'no-store',
  });
  next();
}

// Native apps send no Origin header and are unaffected. Browsers need an allowed origin.
export function cors(allowedOrigins) {
  const allowAll = allowedOrigins.includes('*');
  return (req, res, next) => {
    const origin = req.get('origin');
    if (origin && (allowAll || allowedOrigins.includes(origin))) {
      res.set({
        'Access-Control-Allow-Origin': allowAll ? '*' : origin,
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
      });
    }
    if (req.method === 'OPTIONS') return res.status(origin ? 204 : 404).end();
    next();
  };
}

// Logs method, path, status, and timing only: never bodies, query strings, or headers (C08).
export function requestLogger(logger) {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      logger.info(
        `${req.method} ${req.originalUrl.split('?')[0]} ${res.statusCode} ${ms.toFixed(1)}ms`,
      );
    });
    next();
  };
}

// Fixed-window limiter kept in memory; adequate for a single-instance prototype. Keyed by
// IPv4 address or IPv6 /64 so one IPv6 client cannot multiply its allowance.
export function rateLimit({ windowMs = 60_000, max, keyPrefix, now = () => Date.now() }) {
  const hits = new Map();
  let lastSweep = now();
  return (req, res, next) => {
    const current = now();
    if (current - lastSweep > windowMs) {
      for (const [key, entry] of hits) if (entry.resetAt <= current) hits.delete(key);
      lastSweep = current;
    }
    const key = `${keyPrefix}:${clientBucket(req.ip)}`;
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= current) {
      entry = { count: 0, resetAt: current + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    res.set('RateLimit-Limit', String(max));
    res.set('RateLimit-Remaining', String(Math.max(0, max - entry.count)));
    if (entry.count > max) {
      const error = new HttpError(
        429,
        'demasiadas_solicitudes',
        'Demasiadas solicitudes. Intenta de nuevo en un momento.',
      );
      error.headers = { 'Retry-After': String(Math.ceil((entry.resetAt - current) / 1000)) };
      return next(error);
    }
    next();
  };
}

// Counts failed attempts (for example wrong webhook secrets) per client in a fixed window.
// Only failures are counted, so legitimate traffic is never throttled by this limiter.
export function failureLimiter({ windowMs = 60_000, max, now = () => Date.now() }) {
  const hits = new Map();
  let lastSweep = now();
  const entryFor = (req) => {
    const current = now();
    if (current - lastSweep > windowMs) {
      for (const [key, entry] of hits) if (entry.resetAt <= current) hits.delete(key);
      lastSweep = current;
    }
    const key = clientBucket(req.ip);
    const entry = hits.get(key);
    return { key, entry: entry && entry.resetAt > current ? entry : undefined, current };
  };
  return {
    // Seconds until the client may try again, or 0 when it is not blocked.
    retryAfter(req) {
      const { entry, current } = entryFor(req);
      return entry && entry.count >= max ? Math.ceil((entry.resetAt - current) / 1000) : 0;
    },
    record(req) {
      const { key, entry, current } = entryFor(req);
      const next = entry ?? { count: 0, resetAt: current + windowMs };
      next.count += 1;
      hits.set(key, next);
    },
  };
}

export function requireJson(req, res, next) {
  if (['POST', 'PATCH', 'PUT'].includes(req.method) && !req.is('application/json')) {
    return next(new HttpError(415, 'tipo_no_soportado', 'Usa Content-Type: application/json.'));
  }
  next();
}
