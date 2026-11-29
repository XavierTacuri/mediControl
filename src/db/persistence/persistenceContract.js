'use strict';

/**
 * Contrato de la interfaz de persistencia (Unidad 4 — Fase 1 lo definió
 * síncrono con un único adaptador; Fase 2 lo vuelve asíncrono para los
 * DOS adaptadores reales).
 *
 *   Express API -> Services -> Persistence Interface -> Adapter -> DB
 *
 * Desde Fase 2, los tres servicios de negocio (auth/patients/appointments
 * .service.js) SÍ llaman a esta interfaz — ya no a sus `*.repository.js`
 * directamente (ver src/db/persistence/README.md, sección "Qué cambió en
 * Fase 2"). Cada adaptador sigue sin reimplementar reglas de negocio: el
 * SqliteAdapter delega en los `*.repository.js` existentes; el
 * MongoAdapter habla con el driver oficial de MongoDB.
 *
 * TODO MÉTODO de este contrato devuelve una Promise, en ambos adaptadores,
 * sin excepción — incluido SqliteAdapter, aunque internamente siga siendo
 * 100% síncrono (better-sqlite3 no tiene ninguna variante async). La razón
 * de volverlo async también para SQLite no es cosmética: es la única forma
 * de que los servicios tengan UNA sola forma de llamar a la persistencia
 * (`await persistence.x.y(...)`) sin un `if (driver === 'mongo') await ...
 * else ...` repetido en cada función de negocio.
 *
 * `runInTransaction(work)` — método transversal heredado de Fase 1, SIN
 * cambios de contrato: `work` sigue siendo una función que el adaptador
 * ejecuta como SU transacción nativa. Se conserva (y se prueba) porque
 * sigue siendo útil para operaciones de un solo paso que ya son atómicas
 * por sí mismas en ambos motores. NO es el mecanismo que usan las citas —
 * ver por qué justo abajo.
 *
 * Por qué las citas NO usan un callback `work(tx)` genérico cruzando el
 * límite síncrono/asíncrono (la decisión de diseño más importante de
 * Fase 2, ver persistenceContract.ADR en README): better-sqlite3 exige
 * que la función pasada a `db.transaction()` sea estrictamente síncrona —
 * si fuera `async` (necesario para que el mismo código sirviera también
 * para Mongo, con `await` real), better-sqlite3 confirmaría la
 * transacción en el instante en que esa función devuelve una Promise
 * PENDIENTE, es decir, ANTES de que su lógica real se ejecute. No hay
 * ninguna forma segura de compartir UN callback entre un motor que exige
 * sincronía total y otro que exige asincronía real.
 *
 * La solución adoptada: en vez de un callback genérico, el contrato
 * define dos operaciones ATÓMICAS de alto nivel y específicas del
 * dominio — `appointments.createAppointmentAtomic` y
 * `appointments.updateAppointmentAtomic` (ver abajo). Cada adaptador
 * implementa el flujo COMPLETO de la sección 12 (bloquear médico,
 * comprobar solapamiento, validar referencias, escribir) con su propio
 * mecanismo nativo:
 *
 *   - SqliteAdapter: exactamente el patrón de Fase 1
 *     (`db.transaction(fnSíncrona).immediate()`), solo que ahora la
 *     función síncrona también valida las referencias (antes esas
 *     validaciones vivían en el servicio, fuera de la transacción).
 *   - MongoAdapter: `session.withTransaction(async () => {...})`, con
 *     bloqueo por médico y reintentos acotados ante conflictos técnicos.
 *
 * Ninguna regla de negocio se duplica entre los dos: ambos importan las
 * mismas funciones puras de src/modules/appointments/appointments.rules.js
 * para decidir "¿es válido?" — solo la forma de LEER los datos (síncrona
 * vs. ligada a una sesión Mongo) es distinta, y esa diferencia es,
 * precisamente, la que ningún contrato compartido puede ocultar.
 *
 * `close()` — cierre ordenado del recurso subyacente (el MongoClient real
 * para Mongo; un no-op documentado para SQLite, porque `closeDatabase()`
 * en src/db/database.js ya es quien cierra esa conexión).
 */

// Namespace `auth` — SqliteAdapter delega en auth.repository.js; MongoAdapter
// habla directamente con las colecciones `users`/`memberships`.
const AUTH_METHODS = Object.freeze([
  'findUserByEmail', // (email) -> Promise<user | undefined>
  'findActiveUserById', // (id) -> Promise<user | undefined>
  'findMembershipsForUser', // (userId) -> Promise<Array<{clinic_id, clinic_name, role}>>
  'findRolesForUserInClinic', // ({ userId, clinicId }) -> Promise<Array<string>>
]);

// Namespace `patients` — SqliteAdapter delega en patients.repository.js;
// MongoAdapter habla con la colección `patients`.
const PATIENTS_METHODS = Object.freeze([
  'findPatientById', // ({ id, clinicId }) -> Promise<patient | undefined>
  'insertPatient', // ({ clinicId, first_name, last_name, phone?, email? }) -> Promise<patient>
  'listPatients', // ({ clinicId, search?, page, limit }) -> Promise<{ rows, total }>
  'updatePatient', // ({ id, clinicId, fields }) -> Promise<patient | undefined>
  'countAppointmentsForPatient', // ({ id, clinicId }) -> Promise<number>
  'deletePatient', // ({ id, clinicId }) -> Promise<boolean>
]);

// Namespace `appointments` — SqliteAdapter delega en
// appointments.repository.js; MongoAdapter habla con `appointments` (y,
// solo para el bloqueo por médico, `doctor_schedule_locks`).
const APPOINTMENTS_METHODS = Object.freeze([
  'findAppointmentById', // ({ id, clinicId }) -> Promise<appointment | undefined>
  'findActiveDoctorInClinic', // ({ id, clinicId }) -> Promise<user | undefined>
  'listDoctorsInClinic', // ({ clinicId }) -> Promise<Array<{id, name}>>
  'hasOverlap', // ({ clinicId, doctorId, startsAt, endsAt, excludeId? }) -> Promise<boolean>
  'insertAppointment', // ({ clinicId, patientId, doctorId, startsAt, endsAt }) -> Promise<appointment>
  'updateAppointment', // ({ id, clinicId, fields }) -> Promise<appointment | undefined>
  'listAppointments', // ({ clinicId, doctorId?, patientId?, status?, from?, to?, page, limit }) -> Promise<{ rows, total }>

  // Las dos siguientes son operaciones ATÓMICAS de alto nivel (Fase 2):
  // cada adaptador implementa TODO el flujo de la sección 12 (bloquear
  // médico, comprobar solapamiento, validar referencias, escribir) con
  // su propio mecanismo de transacción — nunca componiéndolo desde el
  // servicio con un callback genérico (ver README, sección "Por qué
  // runInTransaction no es el método que usan las citas"). Lanzan las
  // mismas clases de error de appointments.rules.js en ambos adaptadores.
  'createAppointmentAtomic', // ({ clinicId, patientId, doctorId, startsAt, endsAt }) -> Promise<appointment>
  'updateAppointmentAtomic', // ({ id, clinicId, doctorId, existingStatus, nextStatus?, startsAt?, endsAt?, isRescheduling }) -> Promise<appointment>
]);

// Namespace `sessions` — NUEVO en Fase 2. Hasta ahora, la revalidación SSE
// (appointments.events.js) y el propio almacén de sesiones leían la tabla
// `sessions` de SQLite con SQL crudo. Para que esa revalidación funcione
// igual bajo Mongo, necesita una forma de leer "¿esta sesión sigue viva?"
// que no sepa si detrás hay SQL o Mongo.
const SESSIONS_METHODS = Object.freeze([
  'findActiveSessionBySid', // (sid) -> Promise<object | undefined> — datos de sesión YA parseados (no la fila cruda), o undefined si no existe o venció.
]);

const TRANSACTION_METHOD = 'runInTransaction';
const CLOSE_METHOD = 'close';

const CONTRACT = Object.freeze({
  auth: AUTH_METHODS,
  patients: PATIENTS_METHODS,
  appointments: APPOINTMENTS_METHODS,
  sessions: SESSIONS_METHODS,
  transaction: TRANSACTION_METHOD,
  close: CLOSE_METHOD,
});

const NAMESPACES = Object.freeze({
  auth: AUTH_METHODS,
  patients: PATIENTS_METHODS,
  appointments: APPOINTMENTS_METHODS,
  sessions: SESSIONS_METHODS,
});

/**
 * Verifica en tiempo de ejecución que `adapter` implementa el contrato
 * completo (todos los métodos documentados arriba, como funciones — no
 * valida que devuelvan Promise, ni comportamiento, solo forma).
 *
 * @param {object} adapter
 * @returns {{ ok: boolean, missing: string[] }}
 */
function checkContract(adapter) {
  const missing = [];

  for (const [namespace, methods] of Object.entries(NAMESPACES)) {
    const section = adapter && adapter[namespace];
    for (const method of methods) {
      if (!section || typeof section[method] !== 'function') {
        missing.push(`${namespace}.${method}`);
      }
    }
  }

  for (const topLevel of [TRANSACTION_METHOD, CLOSE_METHOD]) {
    if (typeof (adapter && adapter[topLevel]) !== 'function') {
      missing.push(topLevel);
    }
  }

  return { ok: missing.length === 0, missing };
}

/**
 * Igual que {@link checkContract}, pero lanza con un mensaje legible si
 * falta algo — se usa una sola vez, al registrar un adaptador en la
 * fábrica (ver persistenceFactory.js), no en cada request.
 */
function assertImplementsContract(adapter, adapterName = 'adapter') {
  const { ok, missing } = checkContract(adapter);
  if (!ok) {
    throw new Error(`${adapterName} does not implement the persistence contract. Missing: ${missing.join(', ')}`);
  }
}

module.exports = {
  CONTRACT,
  NAMESPACES,
  AUTH_METHODS,
  PATIENTS_METHODS,
  APPOINTMENTS_METHODS,
  SESSIONS_METHODS,
  TRANSACTION_METHOD,
  CLOSE_METHOD,
  checkContract,
  assertImplementsContract,
};
