'use strict';

const { createSqliteAdapter } = require('./sqliteAdapter');

// Única fuente de verdad de qué valores de DB_DRIVER existen como
// CONCEPTO, aunque todavía no todos tengan adaptador (ver `mongo` abajo).
const SUPPORTED_DRIVERS = Object.freeze(['sqlite', 'mongo']);

/**
 * Lanza si `driver` no puede usarse — ANTES de que el llamador abra
 * ninguna conexión de base de datos. Esto es intencional (ver
 * src/app.js y src/server.js): la validación no depende de tener ya un
 * `db` disponible, precisamente para poder rechazar "mongo" sin haber
 * tocado SQLite en absoluto (sección 5 de la Fase 1: "nunca permitir que
 * una configuración de producción solicitando Mongo termine escribiendo
 * accidentalmente en SQLite").
 *
 * Dos mensajes de error distintos a propósito:
 *   - driver desconocido (typo, motor no contemplado) -> error genérico
 *     de configuración inválida.
 *   - driver == "mongo" -> mensaje específico, exacto y estable
 *     ("MongoDB adapter is not implemented yet"), para que tanto un
 *     operador humano como una prueba automatizada puedan distinguir
 *     "esto no es un valor válido" de "esto es válido, pero no todavía".
 */
function assertSupportedDriver(driver) {
  if (!SUPPORTED_DRIVERS.includes(driver)) {
    throw new Error(
      `Unknown DB_DRIVER: "${driver}". Supported values are: ${SUPPORTED_DRIVERS.join(', ')}.`,
    );
  }

  if (driver === 'mongo') {
    // Sin fallback silencioso a SQLite: si se pidió mongo, la app debe
    // fallar aquí, no continuar con otro motor distinto al solicitado.
    throw new Error('MongoDB adapter is not implemented yet');
  }
}

/**
 * Fábrica de persistencia (Unidad 4, Fase 1). Construye el adaptador que
 * corresponde a `driver`, ya validado por assertSupportedDriver.
 *
 * `db` solo es necesario (y solo se usa) para el driver "sqlite" — los
 * llamadores deben invocar `assertSupportedDriver(driver)` ANTES de abrir
 * cualquier conexión, y recién después abrir `db` y llamar a esta función
 * (ver src/app.js). Esta función vuelve a validar por su cuenta (es
 * barato y evita que un llamador nuevo, en el futuro, se salte el orden
 * correcto y abra SQLite por error cuando el driver pedido es "mongo").
 *
 * @param {{ driver: string, db?: import('better-sqlite3').Database }} params
 */
function createPersistence({ driver, db }) {
  assertSupportedDriver(driver);

  // Solo queda "sqlite" en este punto: "mongo" y cualquier valor
  // desconocido ya lanzaron dentro de assertSupportedDriver.
  return createSqliteAdapter({ db });
}

module.exports = { createPersistence, assertSupportedDriver, SUPPORTED_DRIVERS };
