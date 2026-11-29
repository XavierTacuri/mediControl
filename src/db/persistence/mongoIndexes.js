'use strict';

/**
 * Índices de MongoDB (Unidad 4, Fase 2 — sección 7).
 *
 * Los documentos usan los MISMOS nombres de campo que las columnas de
 * SQLite (snake_case: `clinic_id`, `starts_at`, etc. — ver mongoAdapter.js,
 * sección "Por qué snake_case en Mongo"), así que estos índices se leen
 * casi como el DDL de src/db/schema.js.
 *
 * `clinics`, `counters` y `doctor_schedule_locks` no aparecen abajo: les
 * basta el índice automático de `_id` (ver mongoAdapter.js, sección
 * "Identificadores" — `_id` ES el id público numérico, o la clave de
 * bloqueo del médico, o el nombre del contador; no hace falta ningún
 * índice adicional para consultarlos).
 *
 * `ensureIndexes` se llama una vez al conectar (ver mongoConnection.js).
 * `createIndex` es idempotente: puede llamarse en cada arranque sin
 * duplicar ni fallar si el índice ya existe con las mismas opciones.
 */
async function ensureIndexes(db) {
  await db.collection('users').createIndex({ email: 1 }, { unique: true, name: 'uniq_email' });

  // La unicidad real de (clinic_id,user_id,role) ya la garantiza _id (ver
  // mongoAdapter.js: _id = `${clinic_id}:${user_id}:${role}`); estos dos
  // índices son solo para las consultas reales que hace la aplicación
  // ("roles de este usuario en este consultorio", "médicos activos de
  // este consultorio").
  await db.collection('memberships').createIndex({ clinic_id: 1, user_id: 1 }, { name: 'by_clinic_user' });
  await db.collection('memberships').createIndex({ clinic_id: 1, role: 1 }, { name: 'by_clinic_role' });

  await db.collection('patients').createIndex({ clinic_id: 1 }, { name: 'by_clinic' });

  await db.collection('appointments').createIndex({ clinic_id: 1 }, { name: 'by_clinic' });
  await db.collection('appointments').createIndex({ doctor_id: 1 }, { name: 'by_doctor' });
  await db.collection('appointments').createIndex({ patient_id: 1 }, { name: 'by_patient' });
  // Consultas por fecha y estado (listado con filtros from/to/status):
  // acelera "WHERE clinic_id = ? AND status = ? AND starts_at BETWEEN ? AND ?".
  await db
    .collection('appointments')
    .createIndex({ clinic_id: 1, status: 1, starts_at: 1 }, { name: 'by_clinic_status_date' });
  // Espejo del índice parcial de SQLite — ACELERA la lectura de
  // hasOverlap, pero (ver README, sección 12) NO es, por sí solo, lo que
  // impide el solapamiento: eso lo hace doctor_schedule_locks + la
  // transacción. Este índice es una optimización de lectura, no un
  // mecanismo de exclusión.
  await db.collection('appointments').createIndex(
    { doctor_id: 1, starts_at: 1, ends_at: 1 },
    { name: 'by_doctor_active_window', partialFilterExpression: { status: { $in: ['scheduled', 'confirmed'] } } },
  );

  // TTL real de Mongo: un documento con expires_at en el pasado se borra
  // solo, en segundo plano, sin que la aplicación tenga que hacerlo de
  // forma perezosa como SqliteSessionStore.clearExpired() (ver
  // src/middlewares/mongoSessionStore.js). expireAfterSeconds:0 significa
  // "bórralo en el momento exacto marcado por expires_at", no 0 segundos
  // después de creado.
  await db.collection('sessions').createIndex({ expires_at: 1 }, { name: 'ttl_expires', expireAfterSeconds: 0 });
}

module.exports = { ensureIndexes };
