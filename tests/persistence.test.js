'use strict';

// Pruebas de la interfaz de persistencia — contrato compartido y
// adaptador SQLite (ver src/db/persistence/README.md). Las pruebas
// equivalentes para el adaptador MongoDB, incluidas las de concurrencia
// real, viven en tests/mongo/ (requieren un servidor Mongo de pruebas —
// ver ese directorio para cómo levantarlo).
//
// Desde Fase 2 el contrato es asíncrono para CUALQUIER adaptador (ver
// persistenceContract.js) — cada llamada al adaptador usa `await`, aunque
// SQLite siga siendo síncrono por debajo. Como el resto de la suite,
// estas pruebas nunca tocan data/medicontrol.db: cada una abre su propio
// archivo temporal (o :memory:) y lo limpia al terminar.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const { createApp } = require('../src/app');
const { getDatabase, closeDatabase } = require('../src/db/database');
const { assertSupportedDriver, SUPPORTED_DRIVERS } = require('../src/db/persistence/persistenceFactory');
const { createSqliteAdapter } = require('../src/db/persistence/sqliteAdapter');
const { checkContract } = require('../src/db/persistence/persistenceContract');
const patientsRepository = require('../src/modules/patients/patients.repository');
const appointmentsRepository = require('../src/modules/appointments/appointments.repository');
const { seedClinic, seedUser, seedMembership, seedPatient } = require('./helpers/authSeed');

function tempDbPath() {
  return path.join(os.tmpdir(), `medicontrol-persistence-test-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
}

function cleanupDb(dbPath) {
  closeDatabase(dbPath);
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${dbPath}${suffix}`;
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
}

// DB_DRIVER/DATABASE_PATH se leen de process.env en cada loadConfig():
// cada prueba que los toca los restaura siempre, incluso si falla.
async function withEnv(vars, fn) {
  const previous = {};
  for (const key of Object.keys(vars)) {
    previous[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

// ---------------------------------------------------------------------
// Selección de motor: "sqlite" y "mongo" son ambos valores SOPORTADOS
// desde Fase 2 (la fábrica ya sabe construir los dos); solo un valor
// realmente desconocido sigue fallando aquí.
// ---------------------------------------------------------------------

test('assertSupportedDriver: "sqlite" y "mongo" son valores soportados, nunca lanzan', () => {
  assert.doesNotThrow(() => assertSupportedDriver('sqlite'));
  assert.doesNotThrow(() => assertSupportedDriver('mongo'));
  assert.deepEqual([...SUPPORTED_DRIVERS].sort(), ['mongo', 'sqlite']);
});

test('assertSupportedDriver: un motor desconocido lanza un error de configuración claro', () => {
  assert.throws(() => assertSupportedDriver('postgres'), /Unknown DB_DRIVER/);
  assert.throws(() => assertSupportedDriver(''), /Unknown DB_DRIVER/);
});

// ---------------------------------------------------------------------
// Integración con createApp(): sigue siendo SÍNCRONA (ver src/app.js) —
// con mongo, exige overrides.persistence/sessionStore ya construidos en
// vez de intentar conectar (lo cual sería async) por su cuenta. Nunca cae
// a SQLite en silencio si el driver configurado es mongo.
// ---------------------------------------------------------------------

test('createApp(): DB_DRIVER=mongo sin overrides.persistence falla con un mensaje claro, sin tocar SQLite', async () => {
  const dbPath = tempDbPath();
  assert.equal(fs.existsSync(dbPath), false);

  await withEnv({ DB_DRIVER: 'mongo', DATABASE_PATH: dbPath }, () => {
    // demoMode:false explícito: DEMO_MODE es true por defecto fuera de
    // producción (ver env.js), y esta prueba quiere llegar a la guardia
    // de persistencia, no a la de "demoMode no es compatible con mongo"
    // (esa se prueba por separado más abajo).
    assert.throws(() => createApp({ demoMode: false }), /DB_DRIVER=mongo requires overrides\.persistence/);
  });

  // getDatabase() nunca debió ejecutarse para un driver que no es sqlite.
  assert.equal(fs.existsSync(dbPath), false);
  assert.equal(fs.existsSync(`${dbPath}-wal`), false);
});

test('createApp(): DB_DRIVER=mongo con persistence y sessionStore inyectados construye la app sin abrir SQLite', async () => {
  // No se necesita un Mongo real para esta prueba: solo se comprueba que
  // createApp() ACEPTA y usa la inyección en vez de abrir SQLite — un
  // doble mínimo que cumple el contrato alcanza. Las pruebas que sí
  // hablan con MongoDB real viven en tests/mongo/.
  const fakeAdapter = {
    driver: 'mongo',
    auth: {
      findUserByEmail: async () => undefined,
      findActiveUserById: async () => undefined,
      findMembershipsForUser: async () => [],
      findRolesForUserInClinic: async () => [],
    },
    patients: {
      findPatientById: async () => undefined,
      insertPatient: async () => ({}),
      listPatients: async () => ({ rows: [], total: 0 }),
      updatePatient: async () => undefined,
      countAppointmentsForPatient: async () => 0,
      deletePatient: async () => false,
    },
    appointments: {
      findAppointmentById: async () => undefined,
      findActiveDoctorInClinic: async () => undefined,
      listDoctorsInClinic: async () => [],
      hasOverlap: async () => false,
      insertAppointment: async () => ({}),
      updateAppointment: async () => undefined,
      listAppointments: async () => ({ rows: [], total: 0 }),
      createAppointmentAtomic: async () => ({}),
      updateAppointmentAtomic: async () => ({}),
    },
    sessions: { findActiveSessionBySid: async () => undefined },
    runInTransaction: async (work) => work(fakeAdapter),
    close: async () => {},
  };
  const fakeSessionStore = new (require('express-session').Store)();

  const dbPath = tempDbPath();
  await withEnv({ DB_DRIVER: 'mongo', DATABASE_PATH: dbPath }, () => {
    const app = createApp({ persistence: fakeAdapter, sessionStore: fakeSessionStore, demoMode: false });
    assert.equal(app.get('persistence').driver, 'mongo');
  });
  assert.equal(fs.existsSync(dbPath), false, 'createApp() con mongo nunca debe abrir SQLite');
});

test('createApp(): un DB_DRIVER desconocido falla al iniciar', async () => {
  await withEnv({ DB_DRIVER: 'firebase' }, () => {
    assert.throws(() => createApp({ demoMode: true }), /Unknown DB_DRIVER/);
  });
});

test('createApp(): demoMode no es compatible con DB_DRIVER=mongo (falla con un mensaje claro, no con un TypeError)', async () => {
  await withEnv({ DB_DRIVER: 'mongo' }, () => {
    assert.throws(() => createApp({ demoMode: true }), /demoMode is only supported with DB_DRIVER=sqlite/);
  });
});

// ---------------------------------------------------------------------
// sqlite explícito e implícito siguen funcionando, e inyectan un
// adaptador funcional y asíncrono recuperable desde la app.
// ---------------------------------------------------------------------

test('createApp(): sin DB_DRIVER definido, usa sqlite por defecto y expone un adaptador asíncrono funcional', async () => {
  await withEnv({ DB_DRIVER: undefined }, async () => {
    const db = getDatabase(':memory:');
    try {
      const app = createApp({ db, demoMode: true });
      const persistence = app.get('persistence');
      assert.equal(persistence.driver, 'sqlite');
      assert.equal(typeof persistence.runInTransaction, 'function');
      // Confirma que de verdad devuelve una Promise (contrato Fase 2),
      // no un valor directo como en Fase 1.
      const result = persistence.auth.findActiveUserById(999999);
      assert.ok(typeof result.then === 'function');
      assert.equal(await result, undefined);
    } finally {
      closeDatabase(':memory:');
    }
  });
});

test('createApp(): con DB_DRIVER=sqlite explícito, el comportamiento es idéntico', async () => {
  await withEnv({ DB_DRIVER: 'sqlite' }, async () => {
    const db = getDatabase(':memory:');
    try {
      const app = createApp({ db, demoMode: true });
      assert.equal(app.get('persistence').driver, 'sqlite');
    } finally {
      closeDatabase(':memory:');
    }
  });
});

// ---------------------------------------------------------------------
// Contrato del adaptador SQLite.
// ---------------------------------------------------------------------

test('el SqliteAdapter implementa el contrato de persistencia completo (incluidos sessions y close)', () => {
  const db = getDatabase(':memory:');
  try {
    const adapter = createSqliteAdapter({ db });
    const { ok, missing } = checkContract(adapter);
    assert.deepEqual(missing, []);
    assert.equal(ok, true);
  } finally {
    closeDatabase(':memory:');
  }
});

test('checkContract() detecta de verdad un adaptador incompleto (no es un cheque vacío)', () => {
  const fakeAdapter = { auth: {}, patients: {}, appointments: {}, sessions: {} };
  const { ok, missing } = checkContract(fakeAdapter);
  assert.equal(ok, false);
  assert.ok(missing.includes('runInTransaction'));
  assert.ok(missing.includes('close'));
  assert.ok(missing.includes('auth.findUserByEmail'));
  assert.ok(missing.includes('sessions.findActiveSessionBySid'));
});

// ---------------------------------------------------------------------
// El adaptador delega (no reimplementa) y da los mismos resultados que
// llamar al repositorio directamente, incluido el aislamiento entre
// consultorios.
// ---------------------------------------------------------------------

test('patients: el adaptador y el repositorio directo ven exactamente los mismos datos', async () => {
  const dbPath = tempDbPath();
  try {
    const db = getDatabase(dbPath);
    const adapter = createSqliteAdapter({ db });
    const clinicId = seedClinic(db, 'Consultorio A');
    const otherClinicId = seedClinic(db, 'Consultorio B');

    const created = await adapter.patients.insertPatient({ clinicId, first_name: 'Ana', last_name: 'Ruiz' });

    const viaRepository = patientsRepository.findPatientById(db, { id: created.id, clinicId });
    const viaAdapter = await adapter.patients.findPatientById({ id: created.id, clinicId });
    assert.deepEqual(viaAdapter, viaRepository);
    assert.equal(viaAdapter.first_name, 'Ana');

    // Aislamiento entre consultorios: el mismo id, pidiendo otro clinicId.
    assert.equal(await adapter.patients.findPatientById({ id: created.id, clinicId: otherClinicId }), undefined);
  } finally {
    cleanupDb(dbPath);
  }
});

test('appointments: hasOverlap vía el adaptador coincide con el repositorio directo', async () => {
  const dbPath = tempDbPath();
  try {
    const db = getDatabase(dbPath);
    const adapter = createSqliteAdapter({ db });
    const clinicId = seedClinic(db, 'Consultorio Central');
    const doctor = seedUser(db, { name: 'Dra. Paz' });
    seedMembership(db, { clinicId, userId: doctor.id, role: 'doctor' });
    const patientId = seedPatient(db, clinicId, { firstName: 'Luis', lastName: 'Vega' });

    await adapter.appointments.insertAppointment({
      clinicId,
      patientId,
      doctorId: doctor.id,
      startsAt: '2027-01-10T09:00:00.000Z',
      endsAt: '2027-01-10T09:30:00.000Z',
    });

    const overlapParams = {
      clinicId,
      doctorId: doctor.id,
      startsAt: '2027-01-10T09:15:00.000Z',
      endsAt: '2027-01-10T09:45:00.000Z',
    };
    assert.equal(
      await adapter.appointments.hasOverlap(overlapParams),
      appointmentsRepository.hasOverlap(db, overlapParams),
    );
    assert.equal(await adapter.appointments.hasOverlap(overlapParams), true);

    const freeParams = { ...overlapParams, startsAt: '2027-01-10T10:00:00.000Z', endsAt: '2027-01-10T10:30:00.000Z' };
    assert.equal(await adapter.appointments.hasOverlap(freeParams), false);
  } finally {
    cleanupDb(dbPath);
  }
});

// ---------------------------------------------------------------------
// runInTransaction preserva la atomicidad de db.transaction(...)
// .immediate(): IMPORTANTE — `work` debe seguir siendo una función
// SÍNCRONA (sin await en su interior) para SQLite; por eso usa el
// repositorio directamente, no los métodos async del propio adaptador
// (llamarlos sin `await` dentro de `work` devolvería una Promise siempre
// "truthy", rompiendo el `if`) — ver persistenceContract.js, sección
// "Por qué las citas NO usan un callback work(tx) genérico". El código
// de producción real (createAppointmentAtomic) ya no usa este patrón
// genérico; se prueba aquí porque sigue siendo parte del contrato.
// ---------------------------------------------------------------------

test('runInTransaction: atómico con una función de trabajo síncrona (contrato heredado de Fase 1)', async () => {
  const dbPath = tempDbPath();
  try {
    const db = getDatabase(dbPath);
    const adapter = createSqliteAdapter({ db });
    const clinicId = seedClinic(db, 'Consultorio Transaccional');
    const doctor = seedUser(db, { name: 'Dr. Soto' });
    seedMembership(db, { clinicId, userId: doctor.id, role: 'doctor' });
    const patientId = seedPatient(db, clinicId, { firstName: 'Noa', lastName: 'Diaz' });

    function bookOrThrow({ startsAt, endsAt }) {
      return adapter.runInTransaction(() => {
        if (appointmentsRepository.hasOverlap(db, { clinicId, doctorId: doctor.id, startsAt, endsAt })) {
          throw new Error('conflict');
        }
        return appointmentsRepository.insertAppointment(db, { clinicId, patientId, doctorId: doctor.id, startsAt, endsAt });
      });
    }

    const first = await bookOrThrow({ startsAt: '2027-02-01T08:00:00.000Z', endsAt: '2027-02-01T08:30:00.000Z' });
    assert.ok(first.id);

    await assert.rejects(
      bookOrThrow({ startsAt: '2027-02-01T08:15:00.000Z', endsAt: '2027-02-01T08:45:00.000Z' }),
      /conflict/,
    );

    const { total } = appointmentsRepository.listAppointments(db, { clinicId, page: 1, limit: 50 });
    assert.equal(total, 1, 'la cita en conflicto no debió quedar persistida');
  } finally {
    cleanupDb(dbPath);
  }
});

test('createAppointmentAtomic: todo-o-nada real (código de producción, no el genérico de arriba)', async () => {
  const dbPath = tempDbPath();
  try {
    const db = getDatabase(dbPath);
    const adapter = createSqliteAdapter({ db });
    const clinicId = seedClinic(db, 'Consultorio Atomico');
    const doctor = seedUser(db, { name: 'Dra. Vera' });
    seedMembership(db, { clinicId, userId: doctor.id, role: 'doctor' });
    const patientId = seedPatient(db, clinicId, { firstName: 'Iris', lastName: 'Mora' });

    const first = await adapter.appointments.createAppointmentAtomic({
      clinicId,
      patientId,
      doctorId: doctor.id,
      startsAt: '2027-03-01T08:00:00.000Z',
      endsAt: '2027-03-01T08:30:00.000Z',
    });
    assert.ok(first.id);

    await assert.rejects(
      adapter.appointments.createAppointmentAtomic({
        clinicId,
        patientId,
        doctorId: doctor.id,
        startsAt: '2027-03-01T08:15:00.000Z',
        endsAt: '2027-03-01T08:45:00.000Z',
      }),
      (err) => err.status === 409,
    );

    const { total } = appointmentsRepository.listAppointments(db, { clinicId, page: 1, limit: 50 });
    assert.equal(total, 1);
  } finally {
    cleanupDb(dbPath);
  }
});

// ---------------------------------------------------------------------
// Autenticación y sesiones siguen funcionando con la persistencia ya
// instanciada (no se rompió el arranque real de la app).
// ---------------------------------------------------------------------

test('login real sigue funcionando con la persistencia asíncrona', async () => {
  const dbPath = tempDbPath();
  try {
    const db = getDatabase(dbPath);
    const clinicId = seedClinic(db, 'Consultorio Login');
    const { id: userId, email, password } = seedUser(db, { name: 'Dra. Reyes' });
    seedMembership(db, { clinicId, userId, role: 'doctor' });

    const app = createApp({ db });
    const res = await request(app).post('/api/auth/login').send({ email, password });

    assert.equal(res.status, 200);
    assert.equal(res.body.user.email, email);
    assert.ok(res.headers['set-cookie'], 'se esperaba la cookie de sesión medicontrol.sid');
  } finally {
    cleanupDb(dbPath);
  }
});

// ---------------------------------------------------------------------
// Cierre ordenado: la persistencia no retiene handles que impidan cerrar
// la conexión subyacente, y adapter.close() no lanza.
// ---------------------------------------------------------------------

test('cerrar la conexión después de usar la persistencia no lanza', async () => {
  const dbPath = tempDbPath();
  const db = getDatabase(dbPath);
  const adapter = createSqliteAdapter({ db });
  const clinicId = seedClinic(db, 'Consultorio Cierre');
  await adapter.patients.insertPatient({ clinicId, first_name: 'Eva', last_name: 'Nuñez' });

  await assert.doesNotReject(adapter.close());
  assert.doesNotThrow(() => cleanupDb(dbPath));
});
