'use strict';

const authRepository = require('../../modules/auth/auth.repository');
const patientsRepository = require('../../modules/patients/patients.repository');
const appointmentsRepository = require('../../modules/appointments/appointments.repository');
const rules = require('../../modules/appointments/appointments.rules');
const { assertImplementsContract } = require('./persistenceContract');

/**
 * Adaptador SQLite de la interfaz de persistencia (ver
 * persistenceContract.js y el README de este directorio).
 *
 * Fase 2: cada método ahora es `async` — nunca porque better-sqlite3
 * tenga trabajo real que esperar (no lo tiene: sigue siendo 100%
 * síncrono), sino para que appointments/patients/auth .service.js tengan
 * UNA sola forma de llamar a la persistencia (`await persistence.x.y()`)
 * sin preguntar antes qué motor está activo. Cada método sigue siendo
 * una delegación directa a `*.repository.js` — cero SQL nuevo aquí.
 */
function createSqliteAdapter({ db }) {
  if (!db) {
    throw new Error('createSqliteAdapter requires a `db` (better-sqlite3 connection)');
  }

  // Lee la tabla `sessions` exactamente como SqliteSessionStore.get()
  // (src/middlewares/sqliteSessionStore.js) — duplicado a propósito en 3
  // líneas en vez de hacer que ese Store dependa de este adaptador: el
  // Store lo construye app.js ANTES de que exista ningún `persistence`
  // (ver app.js), así que acoplarlos crearía un ciclo de orden de
  // inicialización por un ahorro mínimo de código.
  function readActiveSessionRow(sid) {
    const row = db.prepare('SELECT data, expires_at FROM sessions WHERE sid = ?').get(sid);
    if (!row || row.expires_at <= Date.now()) return undefined;
    try {
      return JSON.parse(row.data);
    } catch {
      return undefined;
    }
  }

  // Implementa TODO el flujo de la sección 12 como una única función
  // SÍNCRONA (sin async/await en su interior): es, literalmente, el
  // mismo patrón de Fase 1 (`db.transaction(fn).immediate()`), solo que
  // ahora `fn` también valida las referencias (antes vivía en el
  // servicio, fuera de la transacción) — ver persistenceContract.js,
  // sección "Por qué las citas NO usan un callback work(tx) genérico".
  // No hace falta ningún "bloqueo por médico" explícito: `.immediate()`
  // ya toma el bloqueo de escritura de TODO el archivo antes de leer.
  async function createAppointmentAtomic({ clinicId, patientId, doctorId, startsAt, endsAt }) {
    const run = db.transaction(() => {
      const patient = patientsRepository.findPatientById(db, { id: patientId, clinicId });
      rules.assertPatientBelongsToClinic(patient);

      const doctor = appointmentsRepository.findActiveDoctorInClinic(db, { id: doctorId, clinicId });
      rules.assertDoctorIsValidInClinic(doctor);

      const overlap = appointmentsRepository.hasOverlap(db, { clinicId, doctorId, startsAt, endsAt });
      rules.assertNoOverlap(overlap);

      return appointmentsRepository.insertAppointment(db, { clinicId, patientId, doctorId, startsAt, endsAt });
    });
    return run.immediate();
  }

  // Reprogramar NUNCA cambia patient_id/doctor_id (no son columnas
  // actualizables, ver appointments.repository.js), así que solo
  // revalida solapamiento — igual que appointments.service.js hacía en
  // Fase 1-4, ahora movido aquí para quedar simétrico con Mongo.
  async function updateAppointmentAtomic({ id, clinicId, doctorId, fields, isRescheduling, startsAt, endsAt }) {
    const run = db.transaction(() => {
      if (isRescheduling) {
        const overlap = appointmentsRepository.hasOverlap(db, {
          clinicId,
          doctorId,
          startsAt,
          endsAt,
          excludeId: id,
        });
        rules.assertNoOverlap(overlap);
      }
      return appointmentsRepository.updateAppointment(db, { id, clinicId, fields });
    });
    return run.immediate();
  }

  const adapter = {
    driver: 'sqlite',

    auth: {
      findUserByEmail: async (email) => authRepository.findUserByEmail(db, email),
      findActiveUserById: async (id) => authRepository.findActiveUserById(db, id),
      findMembershipsForUser: async (userId) => authRepository.findMembershipsForUser(db, userId),
      findRolesForUserInClinic: async (params) => authRepository.findRolesForUserInClinic(db, params),
    },

    patients: {
      findPatientById: async (params) => patientsRepository.findPatientById(db, params),
      insertPatient: async (params) => patientsRepository.insertPatient(db, params),
      listPatients: async (params) => patientsRepository.listPatients(db, params),
      updatePatient: async (params) => patientsRepository.updatePatient(db, params),
      countAppointmentsForPatient: async (params) => patientsRepository.countAppointmentsForPatient(db, params),
      deletePatient: async (params) => patientsRepository.deletePatient(db, params),
    },

    appointments: {
      findAppointmentById: async (params) => appointmentsRepository.findAppointmentById(db, params),
      findActiveDoctorInClinic: async (params) => appointmentsRepository.findActiveDoctorInClinic(db, params),
      listDoctorsInClinic: async (params) => appointmentsRepository.listDoctorsInClinic(db, params),
      hasOverlap: async (params) => appointmentsRepository.hasOverlap(db, params),
      insertAppointment: async (params) => appointmentsRepository.insertAppointment(db, params),
      updateAppointment: async (params) => appointmentsRepository.updateAppointment(db, params),
      listAppointments: async (params) => appointmentsRepository.listAppointments(db, params),
      createAppointmentAtomic,
      updateAppointmentAtomic,
    },

    sessions: {
      findActiveSessionBySid: async (sid) => readActiveSessionRow(sid),
    },

    // Heredado de Fase 1, sin cambios de comportamiento: `work` DEBE ser
    // una función síncrona (ver advertencia en persistenceContract.js).
    runInTransaction: async (work) => db.transaction(work).immediate(),

    // No-op documentado: closeDatabase() (src/db/database.js) sigue
    // siendo quien cierra la conexión real; este adaptador no abrió
    // ningún recurso propio que necesite liberarse por separado.
    close: async () => {},
  };

  assertImplementsContract(adapter, 'SqliteAdapter');

  return adapter;
}

module.exports = { createSqliteAdapter };
