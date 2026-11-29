'use strict';

require('dotenv').config();

const { createApp } = require('./app');
const { loadConfig } = require('./config/env');
const { getDatabase, closeDatabase } = require('./db/database');
const { assertSupportedDriver, createPersistence } = require('./db/persistence/persistenceFactory');

/**
 * `start()` es async desde Fase 2: conectar a MongoDB (cuando
 * DB_DRIVER=mongo) es inherentemente asíncrono, y esta función — el
 * arranque real del proceso, nunca llamada por las ~140 pruebas que usan
 * `createApp()` directamente — es el único lugar correcto para esa
 * espera (ver src/app.js, que sigue siendo síncrona a propósito).
 *
 * Orden exacto (sección 5): validar DB_DRIVER -> conectar y verificar la
 * persistencia requerida -> solo entonces levantar la API. Nunca al
 * revés.
 */
async function start() {
  const config = loadConfig();

  // Fail fast — si DB_DRIVER pide un motor desconocido, el proceso debe
  // terminar AQUÍ, antes de tocar cualquier base de datos.
  try {
    assertSupportedDriver(config.DB_DRIVER);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
    return null;
  }

  let db;
  let persistence;
  let sessionStore;

  try {
    if (config.DB_DRIVER === 'sqlite') {
      db = getDatabase(config.DATABASE_PATH);
    }
    ({ persistence, sessionStore } = await createPersistence({
      driver: config.DB_DRIVER,
      db,
      mongo: { uri: config.MONGODB_URI, dbName: config.MONGODB_DB_NAME },
      sessionTtlMs: config.SESSION_TTL_MS,
    }));
  } catch (err) {
    // Nunca se expone err.message sin pasar por connectMongo.js (que ya
    // redacta la URI) ni se arranca "a medias" — sección 5: "evitar
    // arrancar parcialmente", "no exponer credenciales".
    console.error('Failed to initialize persistence:', err.message);
    if (db) closeDatabase(config.DATABASE_PATH);
    process.exitCode = 1;
    return null;
  }

  const app = createApp({ db, persistence, sessionStore });

  // config.HOST solo viene definido cuando hace falta escuchar en todas
  // las interfaces de red (producción, p. ej. detrás del proxy de
  // Railway) — ver src/config/env.js. Sin HOST, se preserva exactamente
  // el `app.listen(PORT)` ya probado en local.
  const listenArgs = config.HOST ? [config.PORT, config.HOST] : [config.PORT];
  const server = app.listen(...listenArgs, () => {
    console.log(`MediControl server listening on port ${config.PORT} (DB_DRIVER=${config.DB_DRIVER}, NODE_ENV=${config.NODE_ENV})`);
  });

  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down...`);
    // Cierra las conexiones SSE abiertas ANTES de cerrar el servidor HTTP:
    // de lo contrario esas conexiones (que no terminan por sí solas)
    // mantendrían a server.close() esperando indefinidamente.
    app.get('appointmentBroker').closeAll();
    server.close(async () => {
      // persistence.close() es un no-op para SQLite y cierra el
      // MongoClient real para Mongo (sección 9: "cierre ordenado de
      // MongoClient") — un único punto de cierre sin importar el motor.
      await persistence.close().catch(() => {});
      if (config.DB_DRIVER === 'sqlite') closeDatabase(config.DATABASE_PATH);
      process.exit(0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { app, server, db, persistence };
}

if (require.main === module) {
  start().catch((err) => {
    console.error('Unexpected error during startup:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { start };
