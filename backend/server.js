import { createApp } from './src/app.js';
import { loadConfig } from './src/config.js';
import { openDatabase } from './src/db.js';

const logger = {
  info: (message) => console.log(`[${new Date().toISOString()}] ${message}`),
  warn: (message) => console.warn(`[${new Date().toISOString()}] ${message}`),
  error: (message) => console.error(`[${new Date().toISOString()}] ${message}`),
};

const config = loadConfig();
const db = openDatabase(config.databasePath);
const { app, services } = createApp({ config, db, logger });

const admin = await services.auth.ensureBootstrapAdmin(config.bootstrapAdmin);
if (admin) logger.info(`Administrador inicial creado: ${admin.username}`);
if (!services.ttn.configured)
  logger.warn('TTN no configurado: no se enviarán downlinks ni acuses.');

let retentionTimer;
if (config.retentionIntervalMinutes > 0) {
  const runRetention = () => {
    try {
      const result = services.retention.run();
      if (result.anonymizedIncidents > 0) {
        logger.info(`Retención: ${result.anonymizedIncidents} incidentes anonimizados.`);
      }
    } catch (error) {
      logger.error(`Retención fallida: ${error?.stack ?? error}`);
    }
  };
  runRetention();
  retentionTimer = setInterval(runRetention, config.retentionIntervalMinutes * 60_000);
  retentionTimer.unref();
}

const server = app.listen(config.port, config.host, () => {
  logger.info(`Servidor escuchando en http://${config.host}:${server.address().port}`);
});

function shutdown(signal) {
  logger.info(`${signal} recibido; cerrando el servidor.`);
  clearInterval(retentionTimer);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  server.closeAllConnections?.();
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
