'use strict';

const { MongoClient } = require('mongodb');
const { ensureIndexes } = require('./mongoIndexes');

// Nunca se registra ni se incluye en un mensaje de error la URI
// completa (puede llevar usuario:contraseña) — solo el host, que ya es
// seguro de mostrar y suficiente para diagnosticar "¿a qué servidor
// intenté conectarme?".
function redactMongoUri(uri) {
  try {
    const withoutScheme = uri.replace(/^mongodb(\+srv)?:\/\//, '');
    const afterAt = withoutScheme.includes('@') ? withoutScheme.split('@').slice(1).join('@') : withoutScheme;
    const host = afterAt.split('/')[0].split('?')[0];
    return `mongodb://${host.replace(/:[^:]*$/, (m) => m)}`; // conserva el host[:puerto], nunca credenciales
  } catch {
    return '(uri no reconocible)';
  }
}

/**
 * Conecta a MongoDB, verifica disponibilidad real (ping), y asegura los
 * índices (sección 7) ANTES de devolver la conexión — "iniciar la API
 * solo después de disponer de la persistencia requerida" (sección 5).
 *
 * Nunca hace fallback a SQLite: si algo aquí falla, lanza — quien llama
 * (ver persistenceFactory.js / server.js) debe dejar que el proceso
 * termine en vez de arrancar a medias.
 *
 * @param {{ uri: string, dbName: string, serverSelectionTimeoutMS?: number }} params
 * @returns {Promise<{ client: import('mongodb').MongoClient, db: import('mongodb').Db }>}
 */
async function connectMongo({ uri, dbName, serverSelectionTimeoutMS = 5000 }) {
  if (!uri || typeof uri !== 'string' || uri.trim() === '') {
    throw new Error('MONGODB_URI is required when DB_DRIVER=mongo');
  }
  if (!dbName) {
    throw new Error('MONGODB_DB_NAME is required when DB_DRIVER=mongo');
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS });

  try {
    await client.connect();
    const db = client.db(dbName);

    // Verificación de disponibilidad real (sección 5: "verificar
    // disponibilidad"), no solo "el socket abrió" — un servidor que
    // acepta la conexión TCP pero no responde a comandos igual debe
    // fallar aquí, no silenciosamente más adelante en la primera query
    // de un usuario real.
    await db.command({ ping: 1 });

    await ensureIndexes(db);

    return { client, db };
  } catch (err) {
    // Cierre explícito ante un fallo a mitad de camino (sección 5:
    // "cerrar recursos abiertos", "evitar arrancar parcialmente") — si
    // el ping o ensureIndexes fallan, el cliente ya pudo abrir sockets
    // que no deben quedar colgando.
    await client.close().catch(() => {});
    const safeHost = redactMongoUri(uri);
    const error = new Error(`Could not connect to MongoDB at ${safeHost}: ${err.message}`);
    error.cause = err;
    throw error;
  }
}

module.exports = { connectMongo, redactMongoUri };
