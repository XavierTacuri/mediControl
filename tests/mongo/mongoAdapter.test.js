'use strict';

// Pruebas del adaptador MongoDB real (Unidad 4, Fase 2) — contrato, CRUD,
// aislamiento por consultorio, autenticación y sesión, todo contra un
// servidor Mongo de pruebas de verdad (replica set de un nodo, ver
// tests/mongo/helpers/mongoTestServer.js), nunca un mock.
//
// Requiere descargar un binario de mongod la primera vez (ver
// src/db/persistence/README.md, sección "Cómo correr tests:mongo"). Si
// el servidor de pruebas no puede arrancar (sin red, entorno
// restringido), este archivo OMITE sus pruebas con un mensaje explícito
// en vez de fallar de forma confusa o fingir que pasaron.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { startMongoTestServer } = require('./helpers/mongoTestServer');
const { seedClinic, seedUser, seedMembership, seedPatient } = require('./helpers/mongoSeed');
const { createPersistence } = require('../../src/db/persistence/persistenceFactory');
const { checkContract } = require('../../src/db/persistence/persistenceContract');
const { createApp } = require('../../src/app');

let server;
let persistence;
let sessionStore;
let rawDb;
let skip = false;

test.before(async () => {
  try {
    server = await startMongoTestServer();
    ({ persistence, sessionStore } = await createPersistence({
      driver: 'mongo',
      mongo: { uri: server.uri, dbName: 'medicontrol_test' },
      sessionTtlMs: 30_000,
    }));
    rawDb = persistence.__rawDbForTestsOnly || null;
  } catch (err) {
    skip = true;
    console.warn(
      `\n[tests/mongo] No se pudo iniciar el servidor MongoDB de pruebas — se OMITEN las pruebas de este archivo.\n` +
        `Motivo: ${err.message}\n` +
        `Ver src/db/persistence/README.md, sección "Cómo correr tests:mongo".\n`,
    );
  }
});

test.after(async () => {
  if (persistence) await persistence.close().catch(() => {});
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

maybeTest('MongoAdapter implementa el contrato de persistencia completo', () => {
  const { ok, missing } = checkContract(persistence);
  assert.deepEqual(missing, []);
  assert.equal(ok, true);
  assert.equal(persistence.driver, 'mongo');
});

maybeTest('patients: CRUD completo contra Mongo real', async () => {
  const clinicId = await seedClinic(rawDbOrSkip(), 'Mongo Clinic Patients');
  const created = await persistence.patients.insertPatient({
    clinicId,
    first_name: 'Ana',
    last_name: 'Ruiz',
    phone: '+593991112222',
    email: 'ana@example.test',
  });
  assert.ok(Number.isInteger(created.id));
  assert.equal(created.first_name, 'Ana');

  const found = await persistence.patients.findPatientById({ id: created.id, clinicId });
  assert.deepEqual(found, created);

  const updated = await persistence.patients.updatePatient({ id: created.id, clinicId, fields: { phone: '+593990000000' } });
  assert.equal(updated.phone, '+593990000000');

  const { rows, total } = await persistence.patients.listPatients({ clinicId, page: 1, limit: 10 });
  assert.equal(total, 1);
  assert.equal(rows[0].id, created.id);

  const deleted = await persistence.patients.deletePatient({ id: created.id, clinicId });
  assert.equal(deleted, true);
  assert.equal(await persistence.patients.findPatientById({ id: created.id, clinicId }), undefined);
});

maybeTest('patients: aislamiento entre consultorios', async () => {
  const db = rawDbOrSkip();
  const clinicA = await seedClinic(db, 'Mongo Clinic A - isolation');
  const clinicB = await seedClinic(db, 'Mongo Clinic B - isolation');
  const patient = await persistence.patients.insertPatient({ clinicId: clinicA, first_name: 'Iso', last_name: 'Lated' });

  assert.equal(await persistence.patients.findPatientById({ id: patient.id, clinicId: clinicB }), undefined);
  const { total } = await persistence.patients.listPatients({ clinicId: clinicB, page: 1, limit: 10 });
  assert.equal(total, 0);
});

maybeTest('appointments: integridad de referencias dentro de la transacción (paciente/médico inválidos rechazados)', async () => {
  const db = rawDbOrSkip();
  const clinicId = await seedClinic(db, 'Mongo Clinic Refs');
  const doctor = await seedUser(db, { name: 'Dr. Mongo' });
  await seedMembership(db, { clinicId, userId: doctor.id, role: 'doctor' });

  await assert.rejects(
    persistence.appointments.createAppointmentAtomic({
      clinicId,
      patientId: 999999,
      doctorId: doctor.id,
      startsAt: '2027-04-01T09:00:00.000Z',
      endsAt: '2027-04-01T09:30:00.000Z',
    }),
    (err) => err.status === 422,
  );

  const patientId = await seedPatient(db, clinicId, { firstName: 'Val', lastName: 'Ida' });
  await assert.rejects(
    persistence.appointments.createAppointmentAtomic({
      clinicId,
      patientId,
      doctorId: 999999,
      startsAt: '2027-04-01T09:00:00.000Z',
      endsAt: '2027-04-01T09:30:00.000Z',
    }),
    (err) => err.status === 422,
  );
});

maybeTest('appointments: createAppointmentAtomic + updateAppointmentAtomic preservan las reglas de negocio', async () => {
  const db = rawDbOrSkip();
  const clinicId = await seedClinic(db, 'Mongo Clinic Atomic');
  const doctor = await seedUser(db, { name: 'Dra. Atómica' });
  await seedMembership(db, { clinicId, userId: doctor.id, role: 'doctor' });
  const patientId = await seedPatient(db, clinicId, { firstName: 'Atom', lastName: 'Ica' });

  const created = await persistence.appointments.createAppointmentAtomic({
    clinicId,
    patientId,
    doctorId: doctor.id,
    startsAt: '2027-04-02T09:00:00.000Z',
    endsAt: '2027-04-02T09:30:00.000Z',
  });
  assert.equal(created.status, 'scheduled');

  // Reprogramar a un horario libre: debe funcionar.
  const rescheduled = await persistence.appointments.updateAppointmentAtomic({
    id: created.id,
    clinicId,
    doctorId: doctor.id,
    fields: { starts_at: '2027-04-02T10:00:00.000Z', ends_at: '2027-04-02T10:30:00.000Z' },
    isRescheduling: true,
    startsAt: '2027-04-02T10:00:00.000Z',
    endsAt: '2027-04-02T10:30:00.000Z',
  });
  assert.equal(rescheduled.starts_at, '2027-04-02T10:00:00.000Z');

  // Otra cita en el horario viejo (ya libre) debe poder crearse sin problema.
  const second = await persistence.appointments.createAppointmentAtomic({
    clinicId,
    patientId,
    doctorId: doctor.id,
    startsAt: '2027-04-02T09:00:00.000Z',
    endsAt: '2027-04-02T09:30:00.000Z',
  });
  assert.ok(second.id);

  // Pero reprogramar la primera DE VUELTA a ese horario ahora sí debe
  // chocar con la segunda.
  await assert.rejects(
    persistence.appointments.updateAppointmentAtomic({
      id: rescheduled.id,
      clinicId,
      doctorId: doctor.id,
      fields: { starts_at: '2027-04-02T09:00:00.000Z', ends_at: '2027-04-02T09:30:00.000Z' },
      isRescheduling: true,
      startsAt: '2027-04-02T09:00:00.000Z',
      endsAt: '2027-04-02T09:30:00.000Z',
    }),
    (err) => err.status === 409,
  );
});

maybeTest('sessions: findActiveSessionBySid refleja lo que el MongoSessionStore escribe, y expira', async () => {
  const { MongoSessionStore } = require('../../src/middlewares/mongoSessionStore');
  const db = rawDbOrSkip();
  const store = new MongoSessionStore({ db, ttlMs: 50 });

  await new Promise((resolve, reject) =>
    store.set('sid-test-1', { user: { id: 1 }, activeClinicId: 7 }, (err) => (err ? reject(err) : resolve())),
  );

  const found = await persistence.sessions.findActiveSessionBySid('sid-test-1');
  assert.deepEqual(found, { user: { id: 1 }, activeClinicId: 7 });

  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(await persistence.sessions.findActiveSessionBySid('sid-test-1'), undefined);
});

maybeTest('HTTP end-to-end: login real, cookie, CSRF y CRUD de pacientes contra Mongo', async () => {
  const db = rawDbOrSkip();
  const clinicId = await seedClinic(db, 'Mongo Clinic HTTP');
  const { email, password } = await seedUser(db, { name: 'Dra. HTTP' });
  await seedMembership(db, { clinicId, userId: (await db.collection('users').findOne({ email }))._id, role: 'secretary' });

  const app = createApp({ persistence, sessionStore, demoMode: false });
  const agent = request.agent(app);

  const loginRes = await agent.post('/api/auth/login').send({ email, password });
  assert.equal(loginRes.status, 200);
  const csrfToken = loginRes.body.csrfToken;
  assert.ok(csrfToken);

  const createRes = await agent
    .post('/api/patients')
    .set('X-CSRF-Token', csrfToken)
    .send({ first_name: 'Http', last_name: 'Test' });
  assert.equal(createRes.status, 201);

  const listRes = await agent.get('/api/patients');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.total, 1);

  const noCsrfRes = await agent.post('/api/patients').send({ first_name: 'Sin', last_name: 'Csrf' });
  assert.equal(noCsrfRes.status, 403);
});

maybeTest('la sesión Mongo persiste tras "reiniciar" el proceso (una segunda app, misma persistencia)', async () => {
  const db = rawDbOrSkip();
  const clinicId = await seedClinic(db, 'Mongo Clinic Restart');
  const { email, password } = await seedUser(db, { name: 'Dra. Reinicio' });
  const userRow = await db.collection('users').findOne({ email });
  await seedMembership(db, { clinicId, userId: userRow._id, role: 'doctor' });

  const appA = createApp({ persistence, sessionStore, demoMode: false });
  const loginRes = await request(appA).post('/api/auth/login').send({ email, password });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers['set-cookie'];
  assert.ok(cookie, 'se esperaba la cookie de sesión');

  // "Reinicio del proceso": una SEGUNDA instancia de la app (otro
  // servidor Express, otro Set de middlewares en memoria — nada
  // compartido salvo `persistence`/`sessionStore`, igual que un segundo
  // `node src/server.js` compartiría la misma base Mongo). Reenviando la
  // cookie emitida por appA manualmente a appB: si la sesión viviera en
  // memoria (como el broker SSE o el rate limiter), esto fallaría; como
  // vive en Mongo, debe seguir siendo válida.
  const appB = createApp({ persistence, sessionStore, demoMode: false });
  const meRes = await request(appB).get('/api/auth/me').set('Cookie', cookie);
  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.user.email, email);
});

function rawDbOrSkip() {
  // Las pruebas de este archivo solo llegan aquí si test.before() no
  // marcó `skip` — ver maybeTest(). Se expone la conexión Mongo cruda a
  // través de una propiedad no documentada del adaptador SOLO para
  // sembrar datos de prueba (nunca para que el código de producción la
  // use — ver mongoAdapter.js, que no la expone a propósito salvo aquí).
  return persistence.__rawDbForTestsOnly;
}
