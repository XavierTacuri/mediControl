'use strict';

const rules = require('../../modules/appointments/appointments.rules');
const { assertImplementsContract } = require('./persistenceContract');

const MAX_TRANSACTION_ATTEMPTS = 5;
const TRANSACTION_OPTIONS = Object.freeze({
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientTransactionError(err) {
  return typeof err.hasErrorLabel === 'function' && err.hasErrorLabel('TransientTransactionError');
}

// _id -> id público. Los documentos de clinics/users/patients/appointments
// usan un entero como _id (ver "Identificadores" más abajo); el resto de
// campos ya están en snake_case, idéntico a las columnas SQLite, así que
// no necesitan transformación.
function withPublicId(doc) {
  if (!doc) return undefined;
  const { _id, ...rest } = doc;
  return { id: _id, ...rest };
}

/**
 * Adaptador MongoDB de la interfaz de persistencia (Unidad 4, Fase 2).
 *
 * Por qué snake_case en Mongo: los documentos usan EXACTAMENTE los mismos
 * nombres de campo que las columnas de SQLite (`clinic_id`, `starts_at`,
 * `password_hash`, etc.) en vez de camelCase idiomático de Mongo. La
 * razón es el contrato HTTP (sección 16: "no introducir diferencias de
 * formato"): los controladores, los esquemas Zod y las pruebas ya esperan
 * esos nombres; traducir en cada lectura/escritura sería trabajo
 * repetido y una fuente de bugs sin ningún beneficio real.
 *
 * Identificadores (sección 8): SQLite usa enteros autoincrementales
 * visibles en toda la API REST. Mongo no tiene autoincremento nativo —
 * se usa una colección `counters` con un documento por entidad
 * (`{_id:'patients', seq:N}`), incrementado de forma ATÓMICA con
 * `findOneAndUpdate($inc)` y usado como el propio `_id` del documento
 * nuevo (no como un campo aparte): `patients`, `users`, `clinics` y
 * `appointments` tienen `_id` = ese entero. Esto evita cualquier mapeo
 * ObjectId<->id público: el documento que Mongo devuelve YA tiene el id
 * correcto, solo renombrado de `_id` a `id` (ver withPublicId). El
 * incremento del contador se hace SIEMPRE dentro de la misma transacción
 * que la inserción (ver createAppointmentAtomic/insertPatient): si la
 * inserción falla y la transacción revierte, el contador también revierte
 * — nunca quedan "huecos" por un intento fallido a medio camino bajo
 * concurrencia real.
 *
 * `memberships` NO usa un contador: su `_id` es la clave natural
 * `${clinic_id}:${user_id}:${role}` — la propia unicidad de `_id` en
 * Mongo reemplaza al índice `UNIQUE(clinic_id,user_id,role)` de SQLite
 * sin necesitar un índice adicional, y de regalo da una búsqueda O(1)
 * para "¿este usuario tiene este rol en este consultorio?"
 * (ver findActiveDoctorInClinic). Nunca se expone como id público: la
 * API nunca ha devuelto un id de membership (ver auth.repository.js de
 * Fase 1-7, que tampoco lo seleccionaba).
 *
 * `doctor_schedule_locks._id` = el `id` numérico del médico (no necesita
 * contador propio: reutiliza el id que users/counters ya le asignó).
 */
function createMongoAdapter({ client, db }) {
  const clinicsCol = db.collection('clinics');
  const usersCol = db.collection('users');
  const membershipsCol = db.collection('memberships');
  const patientsCol = db.collection('patients');
  const appointmentsCol = db.collection('appointments');
  const sessionsCol = db.collection('sessions');
  const locksCol = db.collection('doctor_schedule_locks');
  const countersCol = db.collection('counters');

  async function nextId(counterName, session) {
    const doc = await countersCol.findOneAndUpdate(
      { _id: counterName },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: 'after', session },
    );
    return doc.seq;
  }

  function membershipId({ clinicId, userId, role }) {
    return `${clinicId}:${userId}:${role}`;
  }

  // ---- auth --------------------------------------------------------

  async function findUserByEmail(email) {
    return withPublicId(await usersCol.findOne({ email }));
  }

  async function findActiveUserById(id, session) {
    return withPublicId(await usersCol.findOne({ _id: id, active: true }, { session }));
  }

  async function findMembershipsForUser(userId) {
    const memberships = await membershipsCol.find({ user_id: userId }).toArray();
    if (memberships.length === 0) return [];
    const clinicIds = [...new Set(memberships.map((m) => m.clinic_id))];
    const clinics = await clinicsCol.find({ _id: { $in: clinicIds } }).toArray();
    const nameById = new Map(clinics.map((c) => [c._id, c.name]));
    return memberships
      .map((m) => ({ clinic_id: m.clinic_id, clinic_name: nameById.get(m.clinic_id), role: m.role }))
      .sort((a, b) => a.clinic_id - b.clinic_id || a.role.localeCompare(b.role));
  }

  async function findRolesForUserInClinic({ userId, clinicId }, session) {
    const rows = await membershipsCol.find({ user_id: userId, clinic_id: clinicId }, { session }).toArray();
    return rows.map((r) => r.role);
  }

  // ---- patients ------------------------------------------------------

  async function findPatientById({ id, clinicId }, session) {
    return withPublicId(await patientsCol.findOne({ _id: id, clinic_id: clinicId }, { session }));
  }

  async function insertPatient({ clinicId, first_name, last_name, phone, email }) {
    const session = client.startSession();
    try {
      return await session.withTransaction(async () => {
        const id = await nextId('patients', session);
        const doc = {
          _id: id,
          clinic_id: clinicId,
          first_name,
          last_name,
          phone: phone ?? null,
          email: email ?? null,
          created_at: new Date().toISOString(),
        };
        await patientsCol.insertOne(doc, { session });
        return withPublicId(doc);
      }, TRANSACTION_OPTIONS);
    } finally {
      await session.endSession();
    }
  }

  function buildPatientSearchFilter({ clinicId, search }) {
    const filter = { clinic_id: clinicId };
    if (search) {
      const pattern = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ first_name: pattern }, { last_name: pattern }];
    }
    return filter;
  }

  async function listPatients({ clinicId, search, page, limit }) {
    const filter = buildPatientSearchFilter({ clinicId, search });
    const offset = (page - 1) * limit;
    const [rows, total] = await Promise.all([
      patientsCol.find(filter).sort({ _id: 1 }).skip(offset).limit(limit).toArray(),
      patientsCol.countDocuments(filter),
    ]);
    return { rows: rows.map(withPublicId), total };
  }

  async function updatePatient({ id, clinicId, fields }) {
    const allowed = ['first_name', 'last_name', 'phone', 'email'];
    const $set = {};
    for (const key of allowed) {
      if (fields[key] !== undefined) $set[key] = fields[key];
    }
    if (Object.keys($set).length === 0) {
      return findPatientById({ id, clinicId });
    }
    const result = await patientsCol.findOneAndUpdate(
      { _id: id, clinic_id: clinicId },
      { $set },
      { returnDocument: 'after' },
    );
    return withPublicId(result);
  }

  async function countAppointmentsForPatient({ id, clinicId }) {
    return appointmentsCol.countDocuments({ patient_id: id, clinic_id: clinicId });
  }

  async function deletePatient({ id, clinicId }) {
    const result = await patientsCol.deleteOne({ _id: id, clinic_id: clinicId });
    return result.deletedCount > 0;
  }

  // ---- appointments ---------------------------------------------------

  async function findAppointmentById({ id, clinicId }, session) {
    return withPublicId(await appointmentsCol.findOne({ _id: id, clinic_id: clinicId }, { session }));
  }

  async function findActiveDoctorInClinic({ id, clinicId }, session) {
    const membership = await membershipsCol.findOne(
      { _id: membershipId({ clinicId, userId: id, role: 'doctor' }) },
      { session },
    );
    if (!membership) return undefined;
    return findActiveUserById(id, session);
  }

  async function listDoctorsInClinic({ clinicId }) {
    const memberships = await membershipsCol.find({ clinic_id: clinicId, role: 'doctor' }).toArray();
    const userIds = memberships.map((m) => m.user_id);
    if (userIds.length === 0) return [];
    const users = await usersCol
      .find({ _id: { $in: userIds }, active: true })
      .project({ name: 1 })
      .toArray();
    return users.map((u) => ({ id: u._id, name: u.name })).sort((a, b) => a.name.localeCompare(b.name));
  }

  function buildOverlapFilter({ clinicId, doctorId, startsAt, endsAt, excludeId }) {
    const filter = {
      clinic_id: clinicId,
      doctor_id: doctorId,
      status: { $in: ['scheduled', 'confirmed'] },
      starts_at: { $lt: endsAt },
      ends_at: { $gt: startsAt },
    };
    if (excludeId !== undefined && excludeId !== null) {
      filter._id = { $ne: excludeId };
    }
    return filter;
  }

  async function hasOverlap(params, session) {
    const count = await appointmentsCol.countDocuments(buildOverlapFilter(params), { session });
    return count > 0;
  }

  async function insertAppointment({ clinicId, patientId, doctorId, startsAt, endsAt }) {
    const session = client.startSession();
    try {
      return await session.withTransaction(async () => {
        const id = await nextId('appointments', session);
        const doc = {
          _id: id,
          clinic_id: clinicId,
          patient_id: patientId,
          doctor_id: doctorId,
          starts_at: startsAt,
          ends_at: endsAt,
          status: 'scheduled',
          created_at: new Date().toISOString(),
        };
        await appointmentsCol.insertOne(doc, { session });
        return withPublicId(doc);
      }, TRANSACTION_OPTIONS);
    } finally {
      await session.endSession();
    }
  }

  async function updateAppointment({ id, clinicId, fields }) {
    const allowed = ['starts_at', 'ends_at', 'status'];
    const $set = {};
    for (const key of allowed) {
      if (fields[key] !== undefined) $set[key] = fields[key];
    }
    if (Object.keys($set).length === 0) {
      return findAppointmentById({ id, clinicId });
    }
    const result = await appointmentsCol.findOneAndUpdate(
      { _id: id, clinic_id: clinicId },
      { $set },
      { returnDocument: 'after' },
    );
    return withPublicId(result);
  }

  function buildAppointmentListFilter({ clinicId, doctorId, patientId, status, from, to }) {
    const filter = { clinic_id: clinicId };
    if (doctorId) filter.doctor_id = doctorId;
    if (patientId) filter.patient_id = patientId;
    if (status) filter.status = status;
    if (from || to) {
      filter.starts_at = {};
      if (from) filter.starts_at.$gte = from;
      if (to) filter.starts_at.$lte = to;
    }
    return filter;
  }

  async function listAppointments({ clinicId, doctorId, patientId, status, from, to, page, limit }) {
    const filter = buildAppointmentListFilter({ clinicId, doctorId, patientId, status, from, to });
    const offset = (page - 1) * limit;
    const [rows, total] = await Promise.all([
      appointmentsCol.find(filter).sort({ starts_at: 1 }).skip(offset).limit(limit).toArray(),
      appointmentsCol.countDocuments(filter),
    ]);
    return { rows: rows.map(withPublicId), total };
  }

  // Ejecuta `fn` dentro de una transacción Mongo, con reintentos ACOTADOS
  // (sección 12) solo para conflictos TÉCNICOS de infraestructura
  // (`TransientTransactionError` — típicamente un WriteConflict contra el
  // mismo documento de bloqueo). Un error de NEGOCIO (ConflictError de
  // appointments.rules.js, lanzado deliberadamente porque SÍ hay
  // solapamiento) nunca lleva esa etiqueta, así que nunca se reintenta:
  // se propaga de inmediato como el 409 real que es — distinguir ambos
  // casos es exactamente lo que pide la sección 12 ("diferenciar
  // conflictos de negocio de fallos técnicos"). `session.withTransaction`
  // reintenta también por su cuenta (comportamiento documentado del
  // driver); este bucle es la cota EXPLÍCITA y probada que pide la
  // consigna, no una sustitución de esa lógica interna.
  async function runTransactional(fn) {
    const session = client.startSession();
    try {
      let attempt = 0;
      for (;;) {
        attempt += 1;
        try {
          // eslint-disable-next-line no-await-in-loop
          return await session.withTransaction(() => fn(session), TRANSACTION_OPTIONS);
        } catch (err) {
          if (!isTransientTransactionError(err) || attempt >= MAX_TRANSACTION_ATTEMPTS) {
            throw err;
          }
          // eslint-disable-next-line no-await-in-loop
          await delay(10 + Math.floor(Math.random() * 20));
        }
      }
    } finally {
      await session.endSession();
    }
  }

  // Operación atómica de alto nivel — ver persistenceContract.js, sección
  // "Por qué las citas NO usan un callback work(tx) genérico". Sigue, en
  // orden, los 8 pasos de la sección 12: el bloqueo del médico ocurre
  // ANTES de comprobar solapamiento (incluso si el médico resultara no
  // ser válido, el bloqueo se crea igual — inofensivo: ninguna cita llega
  // a escribirse si la validación de referencia falla después).
  async function createAppointmentAtomic({ clinicId, patientId, doctorId, startsAt, endsAt }) {
    return runTransactional(async (session) => {
      await locksCol.findOneAndUpdate({ _id: doctorId }, { $inc: { v: 1 } }, { upsert: true, session });

      const overlap = await hasOverlap({ clinicId, doctorId, startsAt, endsAt }, session);
      rules.assertNoOverlap(overlap);

      const patient = await findPatientById({ id: patientId, clinicId }, session);
      rules.assertPatientBelongsToClinic(patient);

      const doctor = await findActiveDoctorInClinic({ id: doctorId, clinicId }, session);
      rules.assertDoctorIsValidInClinic(doctor);

      const id = await nextId('appointments', session);
      const doc = {
        _id: id,
        clinic_id: clinicId,
        patient_id: patientId,
        doctor_id: doctorId,
        starts_at: startsAt,
        ends_at: endsAt,
        status: 'scheduled',
        created_at: new Date().toISOString(),
      };
      await appointmentsCol.insertOne(doc, { session });
      return withPublicId(doc);
    });
  }

  // Reprogramar nunca cambia patient_id/doctor_id (no están en `allowed`
  // de updateAppointment), así que solo revalida solapamiento — igual que
  // SqliteAdapter. `doctorId` llega ya resuelto desde
  // appointments.service.js (es el doctor_id de la cita EXISTENTE).
  async function updateAppointmentAtomic({ id, clinicId, doctorId, fields, isRescheduling, startsAt, endsAt }) {
    return runTransactional(async (session) => {
      if (isRescheduling) {
        await locksCol.findOneAndUpdate({ _id: doctorId }, { $inc: { v: 1 } }, { upsert: true, session });
        const overlap = await hasOverlap({ clinicId, doctorId, startsAt, endsAt, excludeId: id }, session);
        rules.assertNoOverlap(overlap);
      }
      const allowed = ['starts_at', 'ends_at', 'status'];
      const $set = {};
      for (const key of allowed) {
        if (fields[key] !== undefined) $set[key] = fields[key];
      }
      const result = await appointmentsCol.findOneAndUpdate(
        { _id: id, clinic_id: clinicId },
        { $set },
        { returnDocument: 'after', session },
      );
      return withPublicId(result);
    });
  }

  // ---- sessions --------------------------------------------------------

  async function findActiveSessionBySid(sid) {
    const row = await sessionsCol.findOne({ _id: sid });
    if (!row || row.expires_at <= new Date()) return undefined;
    return row.data;
  }

  // ---- contrato ---------------------------------------------------------

  const adapter = {
    driver: 'mongo',

    // Escape hatch DELIBERADO, solo para que tests/mongo/ pueda sembrar
    // datos de prueba con el mismo `db` nativo que usa este adaptador
    // (ver tests/mongo/helpers/mongoSeed.js) — nunca lo consulta código
    // de producción ni forma parte del contrato (persistenceContract.js
    // no lo exige, y checkContract() no lo valida).
    __rawDbForTestsOnly: db,

    auth: {
      findUserByEmail,
      findActiveUserById: (id) => findActiveUserById(id),
      findMembershipsForUser,
      findRolesForUserInClinic: (params) => findRolesForUserInClinic(params),
    },

    patients: {
      findPatientById: (params) => findPatientById(params),
      insertPatient,
      listPatients,
      updatePatient,
      countAppointmentsForPatient,
      deletePatient,
    },

    appointments: {
      findAppointmentById: (params) => findAppointmentById(params),
      findActiveDoctorInClinic: (params) => findActiveDoctorInClinic(params),
      listDoctorsInClinic,
      hasOverlap: (params) => hasOverlap(params),
      insertAppointment,
      updateAppointment,
      listAppointments,
      createAppointmentAtomic,
      updateAppointmentAtomic,
    },

    sessions: {
      findActiveSessionBySid,
    },

    // Generalista, heredado del contrato de Fase 1 (ver
    // persistenceContract.js): `tx` reutiliza las mismas funciones de
    // lectura/escritura "session-aware" de arriba, ligadas a la
    // transacción activa. No lo usan las citas (usan los métodos
    // atómicos dedicados), pero se mantiene correcto y probado por si
    // una operación futura de un solo paso lo necesita.
    runInTransaction: (work) =>
      runTransactional((session) =>
        work({
          auth: { findActiveUserById: (id) => findActiveUserById(id, session) },
          patients: { findPatientById: (p) => findPatientById(p, session) },
          appointments: {
            hasOverlap: (p) => hasOverlap(p, session),
            insertAppointment: async (p) => {
              const id = await nextId('appointments', session);
              const doc = { _id: id, ...toAppointmentDoc(p) };
              await appointmentsCol.insertOne(doc, { session });
              return withPublicId(doc);
            },
          },
        }),
      ),

    close: async () => client.close(),
  };

  function toAppointmentDoc({ clinicId, patientId, doctorId, startsAt, endsAt }) {
    return {
      clinic_id: clinicId,
      patient_id: patientId,
      doctor_id: doctorId,
      starts_at: startsAt,
      ends_at: endsAt,
      status: 'scheduled',
      created_at: new Date().toISOString(),
    };
  }

  assertImplementsContract(adapter, 'MongoAdapter');

  return adapter;
}

module.exports = { createMongoAdapter, MAX_TRANSACTION_ATTEMPTS };
