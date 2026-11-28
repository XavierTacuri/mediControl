'use strict';

class NotFoundError extends Error {
  constructor(message = 'Patient not found') {
    super(message);
    this.status = 404;
  }
}

class ConflictError extends Error {
  constructor(message = 'Conflict') {
    super(message);
    this.status = 409;
  }
}

class UnprocessableEntityError extends Error {
  constructor(message = 'Unprocessable entity') {
    super(message);
    this.status = 422;
  }
}

// Fase 2: `persistence` (ver src/db/persistence/) sustituye a `db` +
// patients.repository.js — mismas reglas, ahora con `await` porque el
// contrato de persistencia es asíncrono para cualquier motor.
async function createPatient(persistence, { clinicId, data }) {
  return persistence.patients.insertPatient({ clinicId, ...data });
}

async function listPatients(persistence, { clinicId, query }) {
  const { search, page, limit } = query;
  const { rows, total } = await persistence.patients.listPatients({ clinicId, search, page, limit });
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

  return { items: rows, page, limit, total, totalPages };
}

// No distingue entre "no existe" y "pertenece a otro consultorio": ambos
// casos filtran por clinicId y responden el mismo 404, para no revelar
// la existencia de registros de otros consultorios.
async function getPatientById(persistence, { clinicId, id }) {
  const patient = await persistence.patients.findPatientById({ id, clinicId });
  if (!patient) {
    throw new NotFoundError();
  }
  return patient;
}

async function updatePatient(persistence, { clinicId, id, data }) {
  if (Object.keys(data).length === 0) {
    throw new UnprocessableEntityError('At least one field must be provided to update a patient');
  }

  const existing = await persistence.patients.findPatientById({ id, clinicId });
  if (!existing) {
    throw new NotFoundError();
  }

  return persistence.patients.updatePatient({ id, clinicId, fields: data });
}

async function deletePatient(persistence, { clinicId, id }) {
  const existing = await persistence.patients.findPatientById({ id, clinicId });
  if (!existing) {
    throw new NotFoundError();
  }

  const appointmentsCount = await persistence.patients.countAppointmentsForPatient({ id, clinicId });
  if (appointmentsCount > 0) {
    throw new ConflictError('Cannot delete a patient with appointments on record');
  }

  await persistence.patients.deletePatient({ id, clinicId });
}

module.exports = {
  createPatient,
  listPatients,
  getPatientById,
  updatePatient,
  deletePatient,
  NotFoundError,
  ConflictError,
  UnprocessableEntityError,
};
