'use strict';

// LA prueba crítica de la Fase 2 (sección 13): reservas concurrentes
// reales contra un MongoDB de verdad (replica set de un nodo), nunca un
// mock — un mock no puede mentir sobre si el mecanismo de bloqueo por
// médico (doctor_schedule_locks) de verdad serializa bajo concurrencia
// real, que es exactamente lo que esta fase tenía que demostrar.
//
// Si el servidor Mongo de pruebas no puede arrancar, este archivo OMITE
// sus pruebas (ver tests/mongo/mongoAdapter.test.js para el mismo
// patrón) — nunca finge un resultado en verde.

const test = require('node:test');
const assert = require('node:assert/strict');

const { startMongoTestServer } = require('./helpers/mongoTestServer');
const { seedClinic, seedUser, seedMembership, seedPatient } = require('./helpers/mongoSeed');
const { createPersistence } = require('../../src/db/persistence/persistenceFactory');

let server;
let persistence; // conexión 1
let persistence2; // conexión 2 — cliente MongoClient INDEPENDIENTE, misma base
let rawDb;
let skip = false;

test.before(async () => {
  try {
    server = await startMongoTestServer();
    ({ persistence } = await createPersistence({
      driver: 'mongo',
      mongo: { uri: server.uri, dbName: 'medicontrol_concurrency' },
      sessionTtlMs: 30_000,
    }));
    ({ persistence: persistence2 } = await createPersistence({
      driver: 'mongo',
      mongo: { uri: server.uri, dbName: 'medicontrol_concurrency' },
      sessionTtlMs: 30_000,
    }));
    rawDb = persistence.__rawDbForTestsOnly;
  } catch (err) {
    skip = true;
    console.warn(`\n[tests/mongo] Servidor MongoDB de pruebas no disponible — se OMITEN las pruebas de concurrencia.\nMotivo: ${err.message}\n`);
  }
});

test.after(async () => {
  if (persistence) await persistence.close().catch(() => {});
  if (persistence2) await persistence2.close().catch(() => {});
  if (server) await server.stop().catch(() => {});
});

function maybeTest(name, fn) {
  test(name, async (t) => {
    if (skip) {
      t.skip('Servidor MongoDB de pruebas no disponible');
      return;
    }
    return fn(t);
  });
}

async function setupClinicWithDoctor(doctorName = 'Dr. Concurrente') {
  const clinicId = await seedClinic(rawDb, `Clinic ${doctorName} ${Date.now()}-${Math.random()}`);
  const doctor = await seedUser(rawDb, { name: doctorName });
  await seedMembership(rawDb, { clinicId, userId: doctor.id, role: 'doctor' });
  const patientId = await seedPatient(rawDb, clinicId, { firstName: 'Pac', lastName: 'Iente' });
  return { clinicId, doctorId: doctor.id, patientId };
}

function outcomeOf(promise) {
  return promise.then(
    (value) => ({ status: 'created', value }),
    (err) => ({ status: 'rejected', err }),
  );
}

// ---------------------------------------------------------------------
// LA prueba obligatoria exacta de la sección 13: dos reservas
// simultáneas, mismo médico, mismo intervalo, mismo consultorio.
// ---------------------------------------------------------------------
maybeTest('dos reservas simultáneas del mismo médico y horario: una creada, una 409, cero solapadas persistidas', async () => {
  const { clinicId, doctorId, patientId } = await setupClinicWithDoctor();
  const startsAt = '2027-05-01T09:00:00.000Z';
  const endsAt = '2027-05-01T09:30:00.000Z';

  const [a, b] = await Promise.all([
    outcomeOf(persistence.appointments.createAppointmentAtomic({ clinicId, patientId, doctorId, startsAt, endsAt })),
    outcomeOf(persistence2.appointments.createAppointmentAtomic({ clinicId, patientId, doctorId, startsAt, endsAt })),
  ]);

  const outcomes = [a, b];
  const created = outcomes.filter((o) => o.status === 'created');
  const rejected = outcomes.filter((o) => o.status === 'rejected');

  assert.equal(created.length, 1, 'exactamente una de las dos debió crearse');
  assert.equal(rejected.length, 1, 'exactamente una de las dos debió rechazarse');
  assert.equal(rejected[0].err.status, 409, 'el rechazo debe ser un 409 (conflicto de negocio), no un error técnico');

  const { rows, total } = await persistence.appointments.listAppointments({ clinicId, page: 1, limit: 10 });
  assert.equal(total, 1, 'ningún solapamiento debió quedar persistido');
  assert.equal(rows[0].id, created[0].value.id);
});

maybeTest('intervalos parcialmente superpuestos: el segundo se rechaza', async () => {
  const { clinicId, doctorId, patientId } = await setupClinicWithDoctor('Dr. Parcial');
  await persistence.appointments.createAppointmentAtomic({
    clinicId, patientId, doctorId, startsAt: '2027-05-02T09:00:00.000Z', endsAt: '2027-05-02T09:30:00.000Z',
  });
  await assert.rejects(
    persistence.appointments.createAppointmentAtomic({
      clinicId, patientId, doctorId, startsAt: '2027-05-02T09:15:00.000Z', endsAt: '2027-05-02T09:45:00.000Z',
    }),
    (err) => err.status === 409,
  );
});

maybeTest('intervalos adyacentes (sin superposición real): ambos se aceptan', async () => {
  const { clinicId, doctorId, patientId } = await setupClinicWithDoctor('Dr. Adyacente');
  const first = await persistence.appointments.createAppointmentAtomic({
    clinicId, patientId, doctorId, startsAt: '2027-05-03T09:00:00.000Z', endsAt: '2027-05-03T09:30:00.000Z',
  });
  const second = await persistence.appointments.createAppointmentAtomic({
    clinicId, patientId, doctorId, startsAt: '2027-05-03T09:30:00.000Z', endsAt: '2027-05-03T10:00:00.000Z',
  });
  assert.ok(first.id);
  assert.ok(second.id);
  assert.notEqual(first.id, second.id);
});

maybeTest('médicos diferentes en el mismo horario: ambos se aceptan (el bloqueo es por médico, no global)', async () => {
  const clinicId = await seedClinic(rawDb, `Clinic distinct doctors ${Date.now()}`);
  const doctorA = await seedUser(rawDb, { name: 'Dr. A' });
  const doctorB = await seedUser(rawDb, { name: 'Dr. B' });
  await seedMembership(rawDb, { clinicId, userId: doctorA.id, role: 'doctor' });
  await seedMembership(rawDb, { clinicId, userId: doctorB.id, role: 'doctor' });
  const patientId = await seedPatient(rawDb, clinicId);

  const startsAt = '2027-05-04T09:00:00.000Z';
  const endsAt = '2027-05-04T09:30:00.000Z';
  const [a, b] = await Promise.all([
    persistence.appointments.createAppointmentAtomic({ clinicId, patientId, doctorId: doctorA.id, startsAt, endsAt }),
    persistence2.appointments.createAppointmentAtomic({ clinicId, patientId, doctorId: doctorB.id, startsAt, endsAt }),
  ]);
  assert.ok(a.id);
  assert.ok(b.id);
});

maybeTest('una cita cancelada nunca bloquea el horario que deja libre', async () => {
  const { clinicId, doctorId, patientId } = await setupClinicWithDoctor('Dr. Cancelado');
  const startsAt = '2027-05-05T09:00:00.000Z';
  const endsAt = '2027-05-05T09:30:00.000Z';

  const first = await persistence.appointments.createAppointmentAtomic({ clinicId, patientId, doctorId, startsAt, endsAt });
  await persistence.appointments.updateAppointment({ id: first.id, clinicId, fields: { status: 'cancelled' } });

  const second = await persistence.appointments.createAppointmentAtomic({ clinicId, patientId, doctorId, startsAt, endsAt });
  assert.ok(second.id);
});

maybeTest('reprogramaciones simultáneas al mismo horario nuevo: una gana, una se rechaza con 409', async () => {
  const { clinicId, doctorId, patientId } = await setupClinicWithDoctor('Dr. Reprograma');
  const first = await persistence.appointments.createAppointmentAtomic({
    clinicId, patientId, doctorId, startsAt: '2027-05-06T08:00:00.000Z', endsAt: '2027-05-06T08:30:00.000Z',
  });
  const second = await persistence.appointments.createAppointmentAtomic({
    clinicId, patientId, doctorId, startsAt: '2027-05-06T11:00:00.000Z', endsAt: '2027-05-06T11:30:00.000Z',
  });

  const targetStartsAt = '2027-05-06T14:00:00.000Z';
  const targetEndsAt = '2027-05-06T14:30:00.000Z';

  const [a, b] = await Promise.all([
    outcomeOf(
      persistence.appointments.updateAppointmentAtomic({
        id: first.id, clinicId, doctorId, fields: { starts_at: targetStartsAt, ends_at: targetEndsAt },
        isRescheduling: true, startsAt: targetStartsAt, endsAt: targetEndsAt,
      }),
    ),
    outcomeOf(
      persistence2.appointments.updateAppointmentAtomic({
        id: second.id, clinicId, doctorId, fields: { starts_at: targetStartsAt, ends_at: targetEndsAt },
        isRescheduling: true, startsAt: targetStartsAt, endsAt: targetEndsAt,
      }),
    ),
  ]);

  const created = [a, b].filter((o) => o.status === 'created');
  const rejected = [a, b].filter((o) => o.status === 'rejected');
  assert.equal(created.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].err.status, 409);

  const { total } = await persistence.appointments.listAppointments({
    clinicId, status: 'scheduled', from: '2027-05-06T13:00:00.000Z', to: '2027-05-06T15:00:00.000Z', page: 1, limit: 10,
  });
  assert.equal(total, 1, 'solo una de las dos citas debió terminar en el horario disputado');
});

maybeTest('rollback real: un error de referencia después de bloquear al médico no deja NINGÚN rastro, ni del bloqueo', async () => {
  const { clinicId, doctorId } = await setupClinicWithDoctor('Dr. Rollback');

  const lockBefore = await rawDb.collection('doctor_schedule_locks').findOne({ _id: doctorId });
  const vBefore = lockBefore ? lockBefore.v : 0;

  await assert.rejects(
    persistence.appointments.createAppointmentAtomic({
      clinicId,
      patientId: 999999, // paciente inexistente -> UnprocessableEntityError DESPUÉS del bloqueo
      doctorId,
      startsAt: '2027-05-07T09:00:00.000Z',
      endsAt: '2027-05-07T09:30:00.000Z',
    }),
    (err) => err.status === 422,
  );

  // La transacción completa (incluido el incremento del documento de
  // bloqueo, que ocurrió ANTES del error) debió revertirse — Mongo no
  // deja escrituras parciales de una transacción abortada.
  const lockAfter = await rawDb.collection('doctor_schedule_locks').findOne({ _id: doctorId });
  const vAfter = lockAfter ? lockAfter.v : 0;
  assert.equal(vAfter, vBefore, 'el incremento del bloqueo también debió revertirse junto con el resto de la transacción');

  const { total } = await persistence.appointments.listAppointments({ clinicId, page: 1, limit: 10 });
  assert.equal(total, 0, 'ninguna cita debió quedar persistida');
});

maybeTest('alta concurrencia real (25 intentos simultáneos, mismo médico/horario, dos conexiones independientes): exactamente una se crea', async () => {
  const { clinicId, doctorId, patientId } = await setupClinicWithDoctor('Dr. AltaConcurrencia');
  const startsAt = '2027-05-08T09:00:00.000Z';
  const endsAt = '2027-05-08T09:30:00.000Z';

  const attempts = Array.from({ length: 25 }, (_, i) => {
    const client = i % 2 === 0 ? persistence : persistence2; // alterna entre las DOS conexiones independientes
    return outcomeOf(client.appointments.createAppointmentAtomic({ clinicId, patientId, doctorId, startsAt, endsAt }));
  });

  const results = await Promise.all(attempts);
  const created = results.filter((r) => r.status === 'created');
  const rejected = results.filter((r) => r.status === 'rejected');

  assert.equal(created.length, 1, 'de 25 intentos concurrentes, exactamente uno debió ganar');
  assert.equal(rejected.length, 24);
  assert.ok(rejected.every((r) => r.err.status === 409), 'todos los rechazos deben ser conflictos de negocio (409), nunca un error técnico sin manejar');

  const { total } = await persistence.appointments.listAppointments({ clinicId, page: 1, limit: 50 });
  assert.equal(total, 1);
});
