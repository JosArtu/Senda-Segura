import express from 'express';

import { errorHandler, notFoundHandler } from './http/errors.js';
import {
  cors,
  failureLimiter,
  rateLimit,
  requestLogger,
  securityHeaders,
} from './http/middleware.js';
import { adminRoutes, legacyDownlinkRoute } from './routes/admin.js';
import { authRoutes } from './routes/auth.js';
import { gatewayRoutes } from './routes/gateways.js';
import { publicRoutes } from './routes/public.js';
import { staffRoutes } from './routes/staff.js';
import { visitorRoutes } from './routes/visitor.js';
import { createAudit } from './services/audit.js';
import { createAuth } from './services/auth.js';
import { createBeacons } from './services/beacons.js';
import { createEventBus } from './services/events.js';
import { createIncidents } from './services/incidents.js';
import { createOfflineMaps } from './services/offlineMaps.js';
import { createRetention } from './services/retention.js';
import { createTrailEvents } from './services/trailEvents.js';
import { createTtnClient } from './services/ttn.js';

const silentLogger = { info() {}, warn() {}, error() {} };

export function createServices({ config, db, clock, fetchImpl }) {
  const events = createEventBus();
  const audit = createAudit({ db, clock });
  const auth = createAuth({ db, clock, audit, sessionTtlMinutes: config.sessionTtlMinutes });
  const incidents = createIncidents({
    db,
    clock,
    events,
    audit,
    serviceArea: config.serviceArea,
  });
  const trailEvents = createTrailEvents({ db, clock, events });
  const beacons = createBeacons({ db, clock });
  const offlineMaps = createOfflineMaps({ mapsDir: config.mapsDir });
  const ttn = createTtnClient({ config, fetchImpl });
  const retention = createRetention({
    clock,
    retentionDays: config.retentionDays,
    incidents,
    auth,
    audit,
  });
  return {
    config,
    db,
    events,
    audit,
    auth,
    incidents,
    trailEvents,
    beacons,
    offlineMaps,
    ttn,
    retention,
  };
}

export function createApp({
  config,
  db,
  clock = { now: () => Date.now() },
  fetchImpl = globalThis.fetch,
  logger = silentLogger,
  heartbeatMs = 25_000,
}) {
  const services = createServices({ config, db, clock, fetchImpl });
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('json spaces', 0);

  const limiters = {
    alerts: rateLimit({
      keyPrefix: 'alerts',
      max: config.rateLimits.alertsPerMinute,
      now: () => clock.now(),
    }),
    reports: rateLimit({
      keyPrefix: 'reports',
      max: config.rateLimits.reportsPerMinute,
      now: () => clock.now(),
    }),
    login: rateLimit({
      keyPrefix: 'login',
      max: config.rateLimits.loginPerMinute,
      now: () => clock.now(),
    }),
    public: rateLimit({
      keyPrefix: 'public',
      max: config.rateLimits.publicPerMinute,
      now: () => clock.now(),
    }),
    staff: rateLimit({
      keyPrefix: 'staff',
      max: config.rateLimits.staffPerMinute,
      now: () => clock.now(),
    }),
    // One counter per webhook, so failures against one integration never affect the other.
    ttnWebhookFailures: failureLimiter({
      max: config.rateLimits.webhookFailuresPerMinute,
      now: () => clock.now(),
    }),
    smsWebhookFailures: failureLimiter({
      max: config.rateLimits.webhookFailuresPerMinute,
      now: () => clock.now(),
    }),
  };

  if (config.logRequests) app.use(requestLogger(logger));
  app.use(securityHeaders);
  app.use(cors(config.corsOrigins));

  // TTN uplink messages carry gateway metadata and can be larger than app requests.
  app.use('/api/ttn', express.json({ limit: '256kb' }));
  app.use(express.json({ limit: '16kb' }));

  const context = { services, limiters, clock, startedAt: clock.now(), heartbeatMs };
  // Each route group has its own limiter. The TTN and SMS webhooks only limit wrong secrets,
  // so emergency traffic from the few provider addresses is never dropped.
  app.use(
    ['/api/staff', '/api/admin', '/api/downlink', '/api/auth/me', '/api/auth/logout'],
    limiters.staff,
  );
  app.use('/api', publicRoutes(context));
  app.use('/api', visitorRoutes(context));
  app.use('/api', gatewayRoutes(context));
  app.use('/api', legacyDownlinkRoute(context));
  app.use('/api/auth', authRoutes(context));
  app.use('/api/admin', adminRoutes(context));
  app.use('/api/staff', staffRoutes(context));

  app.use(notFoundHandler);
  app.use(errorHandler(logger));

  return { app, services };
}
