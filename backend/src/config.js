// Reads configuration from environment variables. Secrets are never given defaults.

function integer(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Valor de configuración inválido: ${value}`);
  }
  return parsed;
}

function number(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Valor de configuración inválido: ${value}`);
  return parsed;
}

function list(value) {
  if (!value) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function optional(value) {
  return value === undefined || value === '' ? undefined : value;
}

export function loadConfig(env = process.env) {
  const config = {
    env: env.NODE_ENV ?? 'development',
    port: integer(env.PORT, 3000, { min: 0, max: 65535 }),
    host: env.HOST ?? '0.0.0.0',
    databasePath: env.DATABASE_PATH ?? './data/senda-segura.db',
    mapsDir: env.MAPS_DIR ?? './maps',
    // Number of trusted reverse-proxy hops for X-Forwarded-For. "true" means one hop;
    // never "trust all", which would let any client choose its own address.
    trustProxy:
      env.TRUST_PROXY === 'true'
        ? 1
        : integer(env.TRUST_PROXY === 'false' ? '0' : env.TRUST_PROXY, 0, { min: 0, max: 10 }),
    corsOrigins: list(env.CORS_ORIGINS),
    logRequests: env.LOG_REQUESTS !== 'false',

    sessionTtlMinutes: integer(env.SESSION_TTL_MINUTES, 12 * 60, { min: 5, max: 7 * 24 * 60 }),
    retentionDays: integer(env.RETENTION_DAYS, 90, { min: 1, max: 3650 }),
    retentionIntervalMinutes: integer(env.RETENTION_INTERVAL_MINUTES, 60, { min: 0 }),

    rateLimits: {
      alertsPerMinute: integer(env.RATE_LIMIT_ALERTS_PER_MINUTE, 30, { min: 1 }),
      reportsPerMinute: integer(env.RATE_LIMIT_REPORTS_PER_MINUTE, 10, { min: 1 }),
      loginPerMinute: integer(env.RATE_LIMIT_LOGIN_PER_MINUTE, 10, { min: 1 }),
      publicPerMinute: integer(env.RATE_LIMIT_PUBLIC_PER_MINUTE, 120, { min: 1 }),
      // Authenticated dashboard and admin traffic; generous, it only bounds abuse.
      staffPerMinute: integer(env.RATE_LIMIT_STAFF_PER_MINUTE, 300, { min: 1 }),
      // Wrong webhook secrets per client. Valid webhook calls are never throttled.
      webhookFailuresPerMinute: integer(env.RATE_LIMIT_WEBHOOK_FAILURES_PER_MINUTE, 10, {
        min: 1,
      }),
    },

    // Approximate bounding box of Bosque La Primavera. Alerts outside it are accepted
    // but flagged so rangers notice a possibly wrong or distant position.
    serviceArea: {
      minLatitude: number(env.SERVICE_AREA_MIN_LAT, 20.55),
      maxLatitude: number(env.SERVICE_AREA_MAX_LAT, 20.78),
      minLongitude: number(env.SERVICE_AREA_MIN_LON, -103.72),
      maxLongitude: number(env.SERVICE_AREA_MAX_LON, -103.42),
    },

    bootstrapAdmin: {
      username: optional(env.ADMIN_USERNAME),
      password: optional(env.ADMIN_PASSWORD),
      displayName: env.ADMIN_DISPLAY_NAME ?? 'Administración',
    },

    ttn: {
      region: env.TTN_REGION ?? 'nam1',
      appId: optional(env.TTN_APP_ID),
      apiKey: optional(env.TTN_API_KEY),
      webhookSecret: optional(env.TTN_WEBHOOK_SECRET),
      alertPort: integer(env.TTN_ALERT_PORT, 10, { min: 1, max: 223 }),
      shortAlertPort: integer(env.TTN_SHORT_ALERT_PORT, 12, { min: 1, max: 223 }),
      ackPort: integer(env.TTN_ACK_PORT, 11, { min: 1, max: 223 }),
      commandPort: integer(env.TTN_COMMAND_PORT, 85, { min: 1, max: 223 }),
      sendAcks: env.TTN_SEND_ACKS !== 'false',
    },

    // Optional application-level key (hex, 32 bytes) for LoRa payload authentication.
    loraPayloadKey: optional(env.LORA_PAYLOAD_KEY),
    // The short format cannot carry the signature. With a key set it is rejected unless
    // this explicit opt-in accepts unsigned short alerts.
    allowUnsignedShortAlerts: env.LORA_ALLOW_UNSIGNED_SHORT === 'true',

    sms: {
      webhookSecret: optional(env.SMS_WEBHOOK_SECRET),
    },
  };

  for (const [name, value] of [
    ['TTN_WEBHOOK_SECRET', config.ttn.webhookSecret],
    ['SMS_WEBHOOK_SECRET', config.sms.webhookSecret],
  ]) {
    if (value !== undefined && value.length < 16) {
      throw new Error(`${name} debe tener al menos 16 caracteres.`);
    }
  }
  // The region becomes part of the TTN host name that receives the API key.
  if (!/^[a-z0-9]{2,12}$/.test(config.ttn.region)) {
    throw new Error('TTN_REGION debe ser un identificador de clúster de TTN, por ejemplo nam1.');
  }
  if (config.loraPayloadKey && !/^[0-9a-fA-F]{64}$/.test(config.loraPayloadKey)) {
    throw new Error('LORA_PAYLOAD_KEY debe tener 64 caracteres hexadecimales.');
  }
  const ports = [
    config.ttn.alertPort,
    config.ttn.shortAlertPort,
    config.ttn.ackPort,
    config.ttn.commandPort,
  ];
  if (new Set(ports).size !== ports.length) {
    throw new Error(
      'Los puertos TTN de alerta, alerta corta, acuse y comandos deben ser distintos.',
    );
  }
  if (config.bootstrapAdmin.username && !config.bootstrapAdmin.password) {
    throw new Error('ADMIN_PASSWORD es obligatorio cuando se define ADMIN_USERNAME.');
  }

  return config;
}

export function ttnConfigured(config) {
  return Boolean(config.ttn.appId && config.ttn.apiKey);
}
