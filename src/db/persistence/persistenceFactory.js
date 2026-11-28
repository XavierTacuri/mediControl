'use strict';

const { createSqliteAdapter } = require('./sqliteAdapter');
const { connectMongo } = require('./mongoConnection');
const { createMongoAdapter } = require('./mongoAdapter');
const { SqliteSessionStore } = require('../../middlewares/sqliteSessionStore');
const { MongoSessionStore } = require('../../middlewares/mongoSessionStore');

const SUPPORTED_DRIVERS = Object.freeze(['sqlite', 'mongo']);

/**
 * Lanza si `driver` no es un valor reconocido. A diferencia de Fase 1,
 * "mongo" ya NO lanza aquí — Fase 2 implementa su adaptador. Se conserva
 * esta función, con el mismo nombre y el mismo propósito (fallar ANTES
 * de abrir nada), porque sigue siendo la guardia más barata y más
 * temprana posible contra un valor desconocido (ver src/app.js y
 * src/server.js, que la llaman antes de decidir qué conexión abrir).
 */
function assertSupportedDriver(driver) {
  if (!SUPPORTED_DRIVERS.includes(driver)) {
    throw new Error(`Unknown DB_DRIVER: "${driver}". Supported values are: ${SUPPORTED_DRIVERS.join(', ')}.`);
  }
}

/**
 * Construye TANTO el adaptador de persistencia COMO el almacén de
 * sesiones que le corresponde — las dos piezas que src/app.js necesita
 * para montar la aplicación, elegidas por el mismo DB_DRIVER (sección 14:
 * "Identificar cómo se seleccionará un SessionStore compatible con
 * MongoDB" — la respuesta es: con el mismo interruptor, aquí).
 *
 * SIEMPRE asíncrona (incluso para sqlite, donde no hay nada real que
 * esperar) para tener una única forma de llamarla desde server.js. NO la
 * llama createApp(): createApp() debe seguir siendo síncrona para no
 * romper ninguna de las pruebas existentes que la invocan sin `await` —
 * por eso esta función vive aparte, y createApp() solo la usa
 * indirectamente a través de `overrides.persistence`/`overrides.sessionStore`
 * cuando el driver es mongo (ver src/app.js).
 *
 * @param {{ driver: string, db?: import('better-sqlite3').Database,
 *   mongo?: { uri: string, dbName: string }, sessionTtlMs: number }} params
 * @returns {Promise<{ persistence: object, sessionStore: import('express-session').Store }>}
 */
async function createPersistence({ driver, db, mongo, sessionTtlMs }) {
  assertSupportedDriver(driver);

  if (driver === 'sqlite') {
    return {
      persistence: createSqliteAdapter({ db }),
      sessionStore: new SqliteSessionStore({ db, ttlMs: sessionTtlMs }),
    };
  }

  // driver === 'mongo'
  const { client, db: mongoDb } = await connectMongo({ uri: mongo && mongo.uri, dbName: mongo && mongo.dbName });
  return {
    persistence: createMongoAdapter({ client, db: mongoDb }),
    sessionStore: new MongoSessionStore({ db: mongoDb, ttlMs: sessionTtlMs }),
  };
}

module.exports = { createPersistence, assertSupportedDriver, SUPPORTED_DRIVERS };
