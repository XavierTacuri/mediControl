'use strict';

/**
 * Reglas de negocio PURAS de citas (Unidad 4, Fase 2).
 *
 * Nada en este archivo toca una base de datos. Cada función recibe datos
 * YA LEÍDOS (una fila de paciente, un booleano de solapamiento, etc.) y
 * decide si son válidos, lanzando el error HTTP correspondiente si no.
 *
 * Por qué existe este archivo separado de appointments.service.js: las
 * mismas reglas deben aplicarse DENTRO de la transacción tanto del
 * SqliteAdapter (síncrono) como del MongoAdapter (asíncrono, ligado a una
 * sesión) — ver src/db/persistence/README.md, sección "Dónde viven las
 * reglas de negocio ahora". En vez de que cada adaptador reimplemente
 * "¿qué significa que un paciente no sea válido?", ambos importan estas
 * mismas funciones. El servicio (appointments.service.js) también las usa
 * para los chequeos que SÍ puede hacer sin ir a la base de datos. Ninguna
 * regla existe en dos sitios.
 */

class NotFoundError extends Error {
  constructor(message = 'Appointment not found') {
    super(message);
    this.status = 404;
  }
}

class ForbiddenError extends Error {
  constructor(message = 'Forbidden') {
    super(message);
    this.status = 403;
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

// Máquina de estados (ver README, sección "Reprogramar cita"). completed y
// cancelled son terminales: no admiten ninguna transición de salida.
const TRANSITIONS = Object.freeze({
  scheduled: Object.freeze(['confirmed', 'cancelled']),
  confirmed: Object.freeze(['completed', 'cancelled']),
  completed: Object.freeze([]),
  cancelled: Object.freeze([]),
});

// Alcance por recurso (Fase 5, sección 7): un usuario cuyo único rol
// clínico en este consultorio es 'doctor' solo puede ver/crear/gestionar
// SUS PROPIAS citas. 'secretary' gestiona la agenda completa.
function hasClinicWideScheduling(context) {
  return context.roles.includes('secretary');
}

// `patient` es la fila YA FILTRADA por clinicId (o undefined si no existe
// con ese id EN ESE consultorio) — tanto SqliteAdapter como MongoAdapter
// la obtienen así, cada uno con su propia consulta, antes de llamar aquí.
function assertPatientBelongsToClinic(patient) {
  if (!patient) {
    throw new UnprocessableEntityError('patient_id does not reference a patient in this clinic');
  }
}

// `doctor` es la fila YA FILTRADA por clinicId + role='doctor' + active=1.
function assertDoctorIsValidInClinic(doctor) {
  if (!doctor) {
    throw new UnprocessableEntityError(
      'doctor_id does not reference an active doctor with the doctor role in this clinic',
    );
  }
}

function assertNoOverlap(hasOverlap) {
  if (hasOverlap) {
    throw new ConflictError('The doctor already has an appointment that overlaps this time slot');
  }
}

function assertNotInThePast(startsAt, clock) {
  if (new Date(startsAt).getTime() < clock.now().getTime()) {
    throw new UnprocessableEntityError('Appointments cannot be scheduled in the past');
  }
}

function assertCanActOnDoctor(context, doctorId) {
  if (!hasClinicWideScheduling(context) && doctorId !== context.userId) {
    throw new ForbiddenError('A doctor can only manage their own appointments');
  }
}

function isRescheduling(existing, data) {
  return data.starts_at !== undefined || data.ends_at !== undefined;
}

// Valida el intervalo COMPLETO resultante (no solo el campo enviado) y
// calcula los valores finales de starts_at/ends_at para una reprogramación
// parcial. Lanza si el intervalo es inválido.
function resolveRescheduleWindow(existing, data) {
  const nextStartsAt = data.starts_at ?? existing.starts_at;
  const nextEndsAt = data.ends_at ?? existing.ends_at;
  if (!(nextEndsAt > nextStartsAt)) {
    throw new UnprocessableEntityError('ends_at must be strictly after starts_at');
  }
  return { nextStartsAt, nextEndsAt };
}

function assertNotTerminal(existing) {
  if (existing.status === 'completed' || existing.status === 'cancelled') {
    throw new ConflictError(`Cannot modify an appointment with status '${existing.status}'`);
  }
}

function assertValidTransition(existing, nextStatus) {
  if (nextStatus === undefined || nextStatus === existing.status) return;
  const allowed = TRANSITIONS[existing.status];
  if (!allowed.includes(nextStatus)) {
    throw new ConflictError(`Invalid status transition from '${existing.status}' to '${nextStatus}'`);
  }
}

module.exports = {
  NotFoundError,
  ForbiddenError,
  ConflictError,
  UnprocessableEntityError,
  TRANSITIONS,
  hasClinicWideScheduling,
  assertPatientBelongsToClinic,
  assertDoctorIsValidInClinic,
  assertNoOverlap,
  assertNotInThePast,
  assertCanActOnDoctor,
  isRescheduling,
  resolveRescheduleWindow,
  assertNotTerminal,
  assertValidTransition,
};
