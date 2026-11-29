'use strict';

const session = require('express-session');

/**
 * Almacén de sesiones persistente para express-session sobre MongoDB
 * (Unidad 4, Fase 2) — equivalente de SqliteSessionStore
 * (src/middlewares/sqliteSessionStore.js), misma interfaz mínima
 * (get/set/touch/destroy), mismo propósito: sobrevivir un reinicio del
 * proceso Node (sección 14: "la sesión debe persistir después de
 * reiniciar").
 *
 * Diferencia deliberada de formato (sección 16, documentada aquí porque
 * es la única que existe): SqliteSessionStore guarda `data` como texto
 * JSON (`TEXT`, columna `data` de la tabla `sessions`) porque SQLite no
 * tiene un tipo "documento"; este store guarda `data` como un documento
 * BSON nativo — Mongo lo soporta directamente, y evitar un
 * JSON.stringify/parse en cada lectura/escritura es la forma idiomática
 * de hacerlo, no una elección arbitraria. Ningún cliente HTTP ve nunca
 * ese campo tal cual (la sesión es interna al servidor), así que esta
 * diferencia no afecta ningún contrato JSON expuesto.
 *
 * `expires_at` se guarda como `Date` nativo (no como epoch numérico, a
 * diferencia de SQLite) para que el índice TTL de Mongo
 * (mongoIndexes.js) pueda expirar sesiones vencidas en segundo plano,
 * sin depender de una limpieza perezosa como
 * SqliteSessionStore.clearExpired().
 */
class MongoSessionStore extends session.Store {
  constructor({ db, ttlMs, collectionName = 'sessions' }) {
    super();
    this.collection = db.collection(collectionName);
    this.ttlMs = ttlMs;
  }

  async get(sid, callback) {
    try {
      const row = await this.collection.findOne({ _id: sid });
      if (!row || row.expires_at <= new Date()) {
        callback(null, null);
        return;
      }
      callback(null, row.data);
    } catch (err) {
      callback(err);
    }
  }

  async set(sid, sessionData, callback) {
    try {
      const expiresAt = new Date(Date.now() + this.ttlMs);
      await this.collection.updateOne(
        { _id: sid },
        { $set: { data: sessionData, expires_at: expiresAt } },
        { upsert: true },
      );
      callback(null);
    } catch (err) {
      callback(err);
    }
  }

  touch(sid, sessionData, callback) {
    this.set(sid, sessionData, callback);
  }

  async destroy(sid, callback) {
    try {
      await this.collection.deleteOne({ _id: sid });
      callback(null);
    } catch (err) {
      callback(err);
    }
  }
}

module.exports = { MongoSessionStore };
