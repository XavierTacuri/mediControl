'use strict';

const bcrypt = require('bcryptjs');

// Espejo de tests/helpers/authSeed.js, pero escribiendo documentos Mongo
// directamente (bypass deliberado del adaptador, igual que authSeed.js
// hace `db.prepare(...)` directo en vez de pasar por los repositorios —
// ver ese archivo). Usa la MISMA colección `counters` que mongoAdapter.js
// para asignar ids, así los ids sembrados aquí y los que el adaptador
// genere después durante la prueba nunca colisionan.

let emailCounter = 0;
function uniqueEmail(prefix) {
  emailCounter += 1;
  return `${prefix}-${emailCounter}@example.test`;
}

async function nextId(db, name) {
  const doc = await db.collection('counters').findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' },
  );
  return doc.seq;
}

async function seedClinic(db, name) {
  const id = await nextId(db, 'clinics');
  await db.collection('clinics').insertOne({ _id: id, name, created_at: new Date().toISOString() });
  return id;
}

async function seedUser(db, { name = 'Test User', email, password = 'correct-password', active = true } = {}) {
  const resolvedEmail = email || uniqueEmail('user');
  const passwordHash = bcrypt.hashSync(password, 10);
  const id = await nextId(db, 'users');
  await db.collection('users').insertOne({
    _id: id,
    name,
    email: resolvedEmail,
    password_hash: passwordHash,
    active,
    created_at: new Date().toISOString(),
  });
  return { id, email: resolvedEmail, password };
}

async function seedMembership(db, { clinicId, userId, role }) {
  await db.collection('memberships').insertOne({
    _id: `${clinicId}:${userId}:${role}`,
    clinic_id: clinicId,
    user_id: userId,
    role,
    created_at: new Date().toISOString(),
  });
}

async function seedPatient(db, clinicId, { firstName = 'Paciente', lastName = 'Demo' } = {}) {
  const id = await nextId(db, 'patients');
  await db.collection('patients').insertOne({
    _id: id,
    clinic_id: clinicId,
    first_name: firstName,
    last_name: lastName,
    phone: null,
    email: null,
    created_at: new Date().toISOString(),
  });
  return id;
}

module.exports = { uniqueEmail, seedClinic, seedUser, seedMembership, seedPatient };
