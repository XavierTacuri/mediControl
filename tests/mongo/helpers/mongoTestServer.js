'use strict';

/**
 * Servidor MongoDB efímero para pruebas (Unidad 4, Fase 2 — sección 4:
 * "mongodb-memory-server con replica set"). Las transacciones
 * multidocumento EXIGEN un replica set, incluso de un solo nodo — un
 * Mongo standalone normal no las admite (sección 4: "no asumir que
 * MongoDB standalone admite las transacciones requeridas").
 *
 * `mongodb-memory-server` descarga un binario real de `mongod` la
 * primera vez que se usa (ver src/db/persistence/README.md, sección
 * "Cómo correr tests:mongo" para el procedimiento y cómo comprobar que
 * está disponible). Si esa descarga no puede completarse (sin red, en un
 * entorno restringido), `start()` lanza — los archivos de prueba de este
 * directorio deben capturar eso y OMITIR sus pruebas con un mensaje
 * claro, nunca inventar un resultado en verde.
 */
async function startMongoTestServer() {
  // require() tardío: mongodb-memory-server es devDependency y no debe
  // ser necesaria para que `npm test` (la suite SQLite) ni la app en
  // producción carguen en absoluto.
  // eslint-disable-next-line global-require
  const { MongoMemoryReplSet } = require('mongodb-memory-server');

  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  const uri = replSet.getUri();

  return {
    uri,
    async stop() {
      await replSet.stop();
    },
  };
}

module.exports = { startMongoTestServer };
