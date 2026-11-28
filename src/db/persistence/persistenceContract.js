'use strict';

/**
 * Contrato de la interfaz de persistencia (Unidad 4, Fase 1).
 *
 * Esta es la capa que, según la arquitectura objetivo, se interpone entre
 * los servicios de negocio (auth.service.js, patients.service.js,
 * appointments.service.js) y el motor de datos concreto:
 *
 *   Express API -> Services -> Persistence Interface -> Adapter -> DB
 *
 * IMPORTANTE — alcance real de esta fase: los tres servicios de negocio
 * TODAVÍA llaman directamente a sus `*.repository.js` (sin pasar por este
 * contrato). Ese es trabajo de Fase 2, documentado en
 * src/db/persistence/README.md. Lo que esta fase entrega es el contrato
 * en sí y un adaptador SQLite que ya lo cumple, para que Fase 2 solo
 * tenga que (a) escribir el adaptador Mongo y (b) cambiar a quién llaman
 * los servicios — sin tener que diseñar la forma del contrato bajo
 * presión de esa migración.
 *
 * Cada método de abajo es una delegación 1:1 a una función que YA EXISTE
 * en el `[modulo].repository.js` correspondiente, bajo src/modules/ —
 * este archivo no reimplementa ninguna consulta SQL, solo documenta y
 * nombra el contrato que un adaptador debe cumplir.
 *
 * Síncrono por diseño, en esta fase: better-sqlite3 es síncrono de punta a
 * punta, y los repositorios actuales devuelven valores directamente (no
 * Promises). El adaptador Mongo de Fase 2 NO podrá cumplir este mismo
 * contrato de forma síncrona (el driver oficial de MongoDB es asíncrono) —
 * ver la nota "Sync hoy, async en Fase 2" en el README de este directorio
 * para el plan de esa transición. Ningún método de este contrato debe
 * mezclar hoy un valor directo con una Promise: es todo-síncrono ahora,
 * y en Fase 2 pasará a ser todo-asíncrono para TODOS los adaptadores por
 * igual (incluido el SQLite, para no tener dos contratos distintos según
 * el motor).
 */

// Namespace `auth` — delega en src/modules/auth/auth.repository.js.
const AUTH_METHODS = Object.freeze([
  'findUserByEmail', // (email) -> user | undefined
  'findActiveUserById', // (id) -> user | undefined
  'findMembershipsForUser', // (userId) -> Array<{clinic_id, clinic_name, role}>
  'findRolesForUserInClinic', // ({ userId, clinicId }) -> Array<string>
]);

// Namespace `patients` — delega en src/modules/patients/patients.repository.js.
const PATIENTS_METHODS = Object.freeze([
  'findPatientById', // ({ id, clinicId }) -> patient | undefined
  'insertPatient', // ({ clinicId, first_name, last_name, phone?, email? }) -> patient
  'listPatients', // ({ clinicId, search?, page, limit }) -> { rows, total }
  'updatePatient', // ({ id, clinicId, fields }) -> patient | undefined
  'countAppointmentsForPatient', // ({ id, clinicId }) -> number
  'deletePatient', // ({ id, clinicId }) -> boolean
]);

// Namespace `appointments` — delega en
// src/modules/appointments/appointments.repository.js.
const APPOINTMENTS_METHODS = Object.freeze([
  'findAppointmentById', // ({ id, clinicId }) -> appointment | undefined
  'findActiveDoctorInClinic', // ({ id, clinicId }) -> user | undefined
  'listDoctorsInClinic', // ({ clinicId }) -> Array<{id, name}>
  'hasOverlap', // ({ clinicId, doctorId, startsAt, endsAt, excludeId? }) -> boolean
  'insertAppointment', // ({ clinicId, patientId, doctorId, startsAt, endsAt }) -> appointment
  'updateAppointment', // ({ id, clinicId, fields }) -> appointment | undefined
  'listAppointments', // ({ clinicId, doctorId?, patientId?, status?, from?, to?, page, limit }) -> { rows, total }
]);

// Único método transversal del contrato, fuera de los tres namespaces: es
// el equivalente abstracto de `db.transaction(fn).immediate()`
// (appointments.service.js es hoy el único llamador real de ese API de
// better-sqlite3, de forma directa, sin pasar por ningún contrato — ver
// README, sección "Dependencia directa de better-sqlite3 en el servicio").
// `work` es una función SÍNCRONA que hace sus lecturas/escrituras y
// devuelve un valor; `runInTransaction` devuelve ese mismo valor si
// `work` no lanza, o re-lanza el error (sin cambios de comportamiento)
// deshaciendo lo escrito si `work` lanza.
const TRANSACTION_METHOD = 'runInTransaction';

const CONTRACT = Object.freeze({
  auth: AUTH_METHODS,
  patients: PATIENTS_METHODS,
  appointments: APPOINTMENTS_METHODS,
  transaction: TRANSACTION_METHOD,
});

/**
 * Verifica en tiempo de ejecución que `adapter` implementa el contrato
 * completo (todos los métodos documentados arriba, como funciones). No
 * valida comportamiento ni firmas exactas de parámetros — solo forma.
 * Pensado para pruebas (ver tests/persistence.test.js, "Contratos del
 * adaptador SQLite") y para que un futuro MongoAdapter tenga una forma
 * barata de autochequearse antes de registrarse en la fábrica.
 *
 * @param {object} adapter
 * @returns {{ ok: boolean, missing: string[] }}
 */
function checkContract(adapter) {
  const missing = [];

  for (const [namespace, methods] of Object.entries({
    auth: AUTH_METHODS,
    patients: PATIENTS_METHODS,
    appointments: APPOINTMENTS_METHODS,
  })) {
    const section = adapter && adapter[namespace];
    for (const method of methods) {
      if (!section || typeof section[method] !== 'function') {
        missing.push(`${namespace}.${method}`);
      }
    }
  }

  if (typeof (adapter && adapter[TRANSACTION_METHOD]) !== 'function') {
    missing.push(TRANSACTION_METHOD);
  }

  return { ok: missing.length === 0, missing };
}

/**
 * Igual que {@link checkContract}, pero lanza con un mensaje legible si
 * falta algo — pensado para usarse una sola vez, al registrar un
 * adaptador en la fábrica (ver persistenceFactory.js), no en cada
 * request.
 */
function assertImplementsContract(adapter, adapterName = 'adapter') {
  const { ok, missing } = checkContract(adapter);
  if (!ok) {
    throw new Error(`${adapterName} does not implement the persistence contract. Missing: ${missing.join(', ')}`);
  }
}

module.exports = {
  CONTRACT,
  AUTH_METHODS,
  PATIENTS_METHODS,
  APPOINTMENTS_METHODS,
  TRANSACTION_METHOD,
  checkContract,
  assertImplementsContract,
};
