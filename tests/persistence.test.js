'use strict';

// Pruebas de la interfaz de persistencia (Unidad 4, Fase 1) — ver
// src/db/persistence/README.md. Cubren: selección de motor por
// DB_DRIVER, ausencia de fallback silencioso a SQLite cuando se pide
// mongo, el contrato del adaptador SQLite, y que delega (no duplica) la
// lógica real de los repositorios, incluida la atomicidad de
// runInTransaction.
//
// Como el resto de la suite, nunca tocan data/medicontrol.db: cada
// prueba abre su propio archivo temporal (o :memory:) y lo limpia al
// terminar.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const { createApp } = require('../src/app');
const { getDatabase, closeDatabase } = require('../src/db/database');
const { createPersistence, assertSupportedDriver, SUPPORTED_DRIVERS } = require('../src/db/persistence/persistenceFactory');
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
function withEnv(vars, fn) {
  const previous = {};
  for (const key of Object.keys(vars)) {
    previous[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

// ---------------------------------------------------------------------
// 1-3, 13 — selección de motor: por defecto, explícito, desconocido, y
// ausencia de fallback silencioso (a nivel de la fábrica, sin Express).
// ---------------------------------------------------------------------

test('assertSupportedDriver: "sqlite" (por defecto o explícito) nunca lanza', () => {
  assert.doesNotThrow(() => assertSupportedDriver('sqlite'));
  assert.ok(SUPPORTED_DRIVERS.includes('sqlite'));
});

test('assertSupportedDriver: un motor desconocido lanza un error de configuración claro', () => {
  assert.throws(() => assertSupportedDriver('postgres'), /Unknown DB_DRIVER/);
  assert.throws(() => assertSupportedDriver(''), /Unknown DB_DRIVER/);
});

test('assertSupportedDriver: "mongo" lanza el mensaje exacto de "no implementado todavía", nunca cae a sqlite', () => {
  assert.throws(() => assertSupportedDriver('mongo'), (err) => err.message === 'MongoDB adapter is not implemented yet');
});

test('createPersistence: "mongo" lanza antes de requerir ninguna conexión db', () => {
  // Ni siquiera se pasa `db` — si createPersistence intentara construir
  // un SqliteAdapter de todos modos, fallaría con un error DISTINTO
  // (createSqliteAdapter exige `db`). El mensaje esperado prueba que
  // nunca llegó a intentarlo.
  assert.throws(
    () => createPersistence({ driver: 'mongo', db: undefined }),
    (err) => err.message === 'MongoDB adapter is not implemented yet',
  );
});

// ---------------------------------------------------------------------
// 4, 13 — integración con createApp(): DB_DRIVER=mongo falla al
// construir la app, y SQLite nunca se toca (el archivo nunca se crea).
// ---------------------------------------------------------------------

test('createApp(): DB_DRIVER=mongo falla al iniciar sin crear el archivo SQLite', () => {
  const dbPath = tempDbPath();
  assert.equal(fs.existsSync(dbPath), false);

  withEnv({ DB_DRIVER: 'mongo', DATABASE_PATH: dbPath }, () => {
    assert.throws(() => createApp({ demoMode: true }), (err) => err.message === 'MongoDB adapter is not implemented yet');
  });

  // Ni el archivo principal ni los auxiliares de WAL se crearon: la
  // guardia corrió ANTES de getDatabase().
  assert.equal(fs.existsSync(dbPath), false, 'getDatabase() no debió ejecutarse en absoluto');
  assert.equal(fs.existsSync(`${dbPath}-wal`), false);
});

test('createApp(): DB_DRIVER=mongo falla incluso si el llamador ya pasa una conexión SQLite propia', () => {
  // Ningún override puede rescatar una configuración que pide mongo —
  // ver la guardia en src/app.js, que corre antes de mirar overrides.db.
  const db = getDatabase(':memory:');
  try {
    withEnv({ DB_DRIVER: 'mongo' }, () => {
      assert.throws(() => createApp({ db, demoMode: true }), (err) => err.message === 'MongoDB adapter is not implemented yet');
    });
  } finally {
    closeDatabase(':memory:');
  }
});

test('createApp(): un DB_DRIVER desconocido también falla al iniciar, con un mensaje distinto al de mongo', () => {
  withEnv({ DB_DRIVER: 'firebase' }, () => {
    assert.throws(() => createApp({ demoMode: true }), /Unknown DB_DRIVER/);
  });
});

// ---------------------------------------------------------------------
// 2, 5, 6 — sqlite explícito e implícito siguen funcionando, e inyectan
// un adaptador recuperable desde la app.
// ---------------------------------------------------------------------

test('createApp(): sin DB_DRIVER definido, usa sqlite por defecto y expone un adaptador funcional', () => {
  withEnv({ DB_DRIVER: undefined }, () => {
    const db = getDatabase(':memory:');
    try {
      const app = createApp({ db, demoMode: true });
      const persistence = app.get('persistence');
      assert.equal(persistence.driver, 'sqlite');
      assert.equal(typeof persistence.runInTransaction, 'function');
    } finally {
      closeDatabase(':memory:');
    }
  });
});

test('createApp(): con DB_DRIVER=sqlite explícito, el comportamiento es idéntico', () => {
  withEnv({ DB_DRIVER: 'sqlite' }, () => {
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
// 7 — contrato del adaptador SQLite.
// ---------------------------------------------------------------------

test('el SqliteAdapter implementa el contrato de persistencia completo', () => {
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
  const fakeAdapter = { auth: {}, patients: {}, appointments: {} };
  const { ok, missing } = checkContract(fakeAdapter);
  assert.equal(ok, false);
  assert.ok(missing.includes('runInTransaction'));
  assert.ok(missing.includes('auth.findUserByEmail'));
});

// ---------------------------------------------------------------------
// 8, 9, 11 — el adaptador delega (no reimplementa) y da los mismos
// resultados que llamar al repositorio directamente, incluido el
// aislamiento entre consultorios.
// ---------------------------------------------------------------------

test('patients: el adaptador y el repositorio directo ven exactamente los mismos datos', () => {
  const dbPath = tempDbPath();
  try {
    const db = getDatabase(dbPath);
    const adapter = createSqliteAdapter({ db });
    const clinicId = seedClinic(db, 'Consultorio A');
    const otherClinicId = seedClinic(db, 'Consultorio B');

    const created = adapter.patients.insertPatient({ clinicId, first_name: 'Ana', last_name: 'Ruiz' });

    const viaRepository = patientsRepository.findPatientById(db, { id: created.id, clinicId });
    const viaAdapter = adapter.patients.findPatientById({ id: created.id, clinicId });
    assert.deepEqual(viaAdapter, viaRepository);
    assert.equal(viaAdapter.first_name, 'Ana');

    // Aislamiento entre consultorios: el mismo id, pidiendo otro clinicId.
    assert.equal(adapter.patients.findPatientById({ id: created.id, clinicId: otherClinicId }), undefined);
  } finally {
    cleanupDb(dbPath);
  }
});

test('appointments: hasOverlap vía el adaptador coincide con el repositorio directo', () => {
  const dbPath = tempDbPath();
  try {
    const db = getDatabase(dbPath);
    const adapter = createSqliteAdapter({ db });
    const clinicId = seedClinic(db, 'Consultorio Central');
    const doctor = seedUser(db, { name: 'Dra. Paz' });
    seedMembership(db, { clinicId, userId: doctor.id, role: 'doctor' });
    const patientId = seedPatient(db, clinicId, { firstName: 'Luis', lastName: 'Vega' });

    adapter.appointments.insertAppointment({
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
    assert.equal(adapter.appointments.hasOverlap(overlapParams), appointmentsRepository.hasOverlap(db, overlapParams));
    assert.equal(adapter.appointments.hasOverlap(overlapParams), true);

    const freeParams = { ...overlapParams, startsAt: '2027-01-10T10:00:00.000Z', endsAt: '2027-01-10T10:30:00.000Z' };
    assert.equal(adapter.appointments.hasOverlap(freeParams), false);
  } finally {
    cleanupDb(dbPath);
  }
});

// ---------------------------------------------------------------------
// 10 — runInTransaction preserva la atomicidad de
// db.transaction(...).immediate(): un conflicto de solapamiento no debe
// dejar ninguna fila a medio escribir.
// ---------------------------------------------------------------------

test('runInTransaction: una cita solapada no se inserta (todo o nada, igual que .immediate())', () => {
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
        if (adapter.appointments.hasOverlap({ clinicId, doctorId: doctor.id, startsAt, endsAt })) {
          throw new Error('conflict');
        }
        return adapter.appointments.insertAppointment({ clinicId, patientId, doctorId: doctor.id, startsAt, endsAt });
      });
    }

    const first = bookOrThrow({ startsAt: '2027-02-01T08:00:00.000Z', endsAt: '2027-02-01T08:30:00.000Z' });
    assert.ok(first.id);

    assert.throws(
      () => bookOrThrow({ startsAt: '2027-02-01T08:15:00.000Z', endsAt: '2027-02-01T08:45:00.000Z' }),
      /conflict/,
    );

    const { total } = appointmentsRepository.listAppointments(db, { clinicId, page: 1, limit: 50 });
    assert.equal(total, 1, 'la cita en conflicto no debió quedar persistida');
  } finally {
    cleanupDb(dbPath);
  }
});

// ---------------------------------------------------------------------
// 12 — autenticación y sesiones siguen funcionando con la persistencia
// ya instanciada (no se rompió el arranque real de la app).
// ---------------------------------------------------------------------

test('login real sigue funcionando con la fábrica de persistencia ya conectada', async () => {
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
// 14 — cierre ordenado: la persistencia no retiene handles que impidan
// cerrar la conexión subyacente.
// ---------------------------------------------------------------------

test('cerrar la conexión después de usar la persistencia no lanza', () => {
  const dbPath = tempDbPath();
  const db = getDatabase(dbPath);
  const adapter = createSqliteAdapter({ db });
  const clinicId = seedClinic(db, 'Consultorio Cierre');
  adapter.patients.insertPatient({ clinicId, first_name: 'Eva', last_name: 'Nuñez' });

  assert.doesNotThrow(() => cleanupDb(dbPath));
});
