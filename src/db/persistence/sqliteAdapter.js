'use strict';

const authRepository = require('../../modules/auth/auth.repository');
const patientsRepository = require('../../modules/patients/patients.repository');
const appointmentsRepository = require('../../modules/appointments/appointments.repository');
const { assertImplementsContract } = require('./persistenceContract');

/**
 * Adaptador SQLite de la interfaz de persistencia (ver
 * persistenceContract.js y el README de este directorio).
 *
 * Delibaradamente NO reimplementa ninguna consulta: cada método es una
 * función flecha de una línea que cierra sobre `db` y reenvía la llamada
 * al `*.repository.js` real correspondiente, quitando únicamente el
 * primer parámetro `db` (que aquí ya se conoce por closure en vez de
 * tener que pasarlo en cada llamada). Si `auth.repository.js` cambia su
 * SQL interno, este adaptador no necesita ningún cambio — es exactamente
 * la propiedad que se buscaba ("no dupliques toda la lógica SQL").
 *
 * `runInTransaction` es la única función de este archivo que no delega a
 * un repository: envuelve directamente `db.transaction(work).immediate()`
 * (better-sqlite3), que es como appointments.service.js ya protege hoy el
 * chequeo de solapamiento + inserción contra condiciones de carrera entre
 * conexiones. Se preserva ese mismo comportamiento exacto (incluyendo
 * `.immediate()`, que adquiere el bloqueo de escritura antes de leer) —
 * ver README, sección "runInTransaction no cambia nada todavía".
 */
function createSqliteAdapter({ db }) {
  if (!db) {
    throw new Error('createSqliteAdapter requires a `db` (better-sqlite3 connection)');
  }

  const adapter = {
    auth: {
      findUserByEmail: (email) => authRepository.findUserByEmail(db, email),
      findActiveUserById: (id) => authRepository.findActiveUserById(db, id),
      findMembershipsForUser: (userId) => authRepository.findMembershipsForUser(db, userId),
      findRolesForUserInClinic: (params) => authRepository.findRolesForUserInClinic(db, params),
    },

    patients: {
      findPatientById: (params) => patientsRepository.findPatientById(db, params),
      insertPatient: (params) => patientsRepository.insertPatient(db, params),
      listPatients: (params) => patientsRepository.listPatients(db, params),
      updatePatient: (params) => patientsRepository.updatePatient(db, params),
      countAppointmentsForPatient: (params) => patientsRepository.countAppointmentsForPatient(db, params),
      deletePatient: (params) => patientsRepository.deletePatient(db, params),
    },

    appointments: {
      findAppointmentById: (params) => appointmentsRepository.findAppointmentById(db, params),
      findActiveDoctorInClinic: (params) => appointmentsRepository.findActiveDoctorInClinic(db, params),
      listDoctorsInClinic: (params) => appointmentsRepository.listDoctorsInClinic(db, params),
      hasOverlap: (params) => appointmentsRepository.hasOverlap(db, params),
      insertAppointment: (params) => appointmentsRepository.insertAppointment(db, params),
      updateAppointment: (params) => appointmentsRepository.updateAppointment(db, params),
      listAppointments: (params) => appointmentsRepository.listAppointments(db, params),
    },

    // Síncrono hoy (ver persistenceContract.js): devuelve lo que `work`
    // devuelva, o re-lanza si `work` lanza — idéntico a llamar
    // `db.transaction(work).immediate()` directamente, porque es
    // exactamente lo que hace.
    runInTransaction: (work) => db.transaction(work).immediate(),

    // Expuesto solo para diagnóstico/pruebas (p. ej. confirmar que dos
    // instancias del adaptador comparten la misma conexión); los
    // servicios de negocio no deberían depender de esta propiedad — es
    // precisamente lo que el contrato existe para ocultar.
    driver: 'sqlite',
  };

  assertImplementsContract(adapter, 'SqliteAdapter');

  return adapter;
}

module.exports = { createSqliteAdapter };
