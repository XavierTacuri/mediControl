'use strict';

const rules = require('./appointments.rules');

const { NotFoundError, ForbiddenError, ConflictError, UnprocessableEntityError, TRANSITIONS, hasClinicWideScheduling } =
  rules;

// Publica un evento SOLO después de que la operación atómica ya confirmó
// el cambio (ver createAppointment/updateAppointment/cancelAppointment:
// esta función se llama siempre DESPUÉS de que `await persistence
// .appointments.*Atomic(...)` resuelve, nunca dentro de la transacción
// de ningún adaptador) y solo cuando representa un cambio real — un
// `broker` ausente (p. ej. código que llama al servicio sin pasar por
// HTTP) no debe romper nada, por eso se tolera `undefined`.
function publishAppointmentEvent(broker, clinicId, type, appointment, clock) {
  if (!broker) return;
  const now = clock ? clock.now() : new Date();
  broker.publish(clinicId, {
    type,
    data: {
      appointment_id: appointment.id,
      patient_id: appointment.patient_id,
      doctor_id: appointment.doctor_id,
      status: appointment.status,
      occurred_at: now.toISOString(),
    },
  });
}

// Fase 2: la comprobación de disponibilidad + inserción ya NO se compone
// aquí con un `db.transaction(...)`/callback genérico (ver
// src/db/persistence/persistenceContract.js, sección "Por qué las citas
// NO usan un callback work(tx) genérico") — `createAppointmentAtomic`
// hace TODO el trabajo transaccional (bloqueo del médico, solapamiento,
// referencias, escritura) dentro del adaptador correspondiente. Este
// servicio solo hace los chequeos que NO dependen de una lectura fresca
// de la base (alcance del usuario sobre el recurso, fecha en el pasado)
// y después delega.
async function createAppointment(persistence, { context, data, clock, broker }) {
  const { clinicId } = context;
  const patientId = data.patient_id;
  const doctorId = data.doctor_id;
  const { starts_at: startsAt, ends_at: endsAt } = data;

  rules.assertCanActOnDoctor(context, doctorId);
  rules.assertNotInThePast(startsAt, clock);

  // Si el adaptador lanza (conflicto de solapamiento, referencia
  // inválida, etc.), la operación deshace lo escrito y esta línea nunca
  // se alcanza: no se publica ningún evento por una operación fallida.
  const appointment = await persistence.appointments.createAppointmentAtomic({
    clinicId,
    patientId,
    doctorId,
    startsAt,
    endsAt,
  });
  publishAppointmentEvent(broker, clinicId, 'appointment.created', appointment, clock);
  return appointment;
}

async function listAppointments(persistence, { context, query }) {
  const { clinicId } = context;
  const { patient_id: patientId, status, from, to, page, limit } = query;

  // Un médico "puro" (sin secretary) siempre ve su propia agenda,
  // ignorando cualquier doctor_id recibido por query: nunca se filtra por
  // la agenda de otro médico, se seleccione lo que se seleccione.
  const doctorId = hasClinicWideScheduling(context) ? query.doctor_id : context.userId;

  const { rows, total } = await persistence.appointments.listAppointments({
    clinicId,
    doctorId,
    patientId,
    status,
    from,
    to,
    page,
    limit,
  });
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

  return { items: rows, page, limit, total, totalPages };
}

// No distingue "no existe" de "pertenece a otro consultorio": ambos casos
// filtran por clinicId y responden el mismo 404 (ver patients.service.js
// para la misma convención). El acceso entre médicos del MISMO consultorio
// sí se distingue (403, ver assertCanActOnDoctor): el recurso existe y es
// de este consultorio, solo que este usuario no tiene alcance sobre él.
async function getAppointmentById(persistence, { context, id }) {
  const appointment = await persistence.appointments.findAppointmentById({ id, clinicId: context.clinicId });
  if (!appointment) {
    throw new NotFoundError();
  }
  rules.assertCanActOnDoctor(context, appointment.doctor_id);
  return appointment;
}

async function updateAppointment(persistence, { context, id, data, clock, broker }) {
  const { clinicId } = context;

  if (Object.keys(data).length === 0) {
    throw new UnprocessableEntityError('At least one field must be provided to update an appointment');
  }

  const existing = await persistence.appointments.findAppointmentById({ id, clinicId });
  if (!existing) {
    throw new NotFoundError();
  }
  rules.assertCanActOnDoctor(context, existing.doctor_id);
  rules.assertNotTerminal(existing);

  const fields = {};

  if (data.status !== undefined && data.status !== existing.status) {
    rules.assertValidTransition(existing, data.status);
    fields.status = data.status;
  }

  const isRescheduling = rules.isRescheduling(existing, data);
  let nextStartsAt = existing.starts_at;
  let nextEndsAt = existing.ends_at;

  if (isRescheduling) {
    ({ nextStartsAt, nextEndsAt } = rules.resolveRescheduleWindow(existing, data));
    // Corrección de la Fase 4: crear una cita en el pasado ya se rechazaba,
    // pero reprogramar una cita existente hacia el pasado no se revalidaba.
    // Solo se comprueba cuando el horario realmente cambia: un cambio de
    // status (confirmar/cancelar) sobre una cita cuya hora ya pasó con el
    // tiempo no debe bloquearse por esto.
    rules.assertNotInThePast(nextStartsAt, clock);
    fields.starts_at = nextStartsAt;
    fields.ends_at = nextEndsAt;
  }

  // La comprobación de solapamiento (solo si se reprograma) vuelve a
  // vivir DENTRO de la operación atómica del adaptador — ver
  // createAppointment más arriba para la misma razón.
  const appointment = await persistence.appointments.updateAppointmentAtomic({
    id,
    clinicId,
    doctorId: existing.doctor_id,
    fields,
    isRescheduling,
    startsAt: nextStartsAt,
    endsAt: nextEndsAt,
  });

  // Solo se publica si `fields` tenía algo que escribir realmente: un
  // PATCH que no cambia nada (p. ej. status igual al actual, sin
  // reprogramar) no debe generar un evento duplicado/fantasma.
  if (Object.keys(fields).length > 0) {
    const type =
      fields.status === 'cancelled'
        ? 'appointment.cancelled'
        : fields.status === 'completed'
          ? 'appointment.completed'
          : 'appointment.updated';
    publishAppointmentEvent(broker, clinicId, type, appointment, clock);
  }

  return appointment;
}

// DELETE es una cancelación lógica (nunca se borra la fila). Es idempotente:
// cancelar una cita ya cancelada responde éxito sin volver a escribir.
// Un solo documento/fila escrita -> atómica por sí misma en ambos
// motores, sin necesitar ninguna operación "atómica" de alto nivel.
async function cancelAppointment(persistence, { context, id, clock, broker }) {
  const { clinicId } = context;
  const existing = await persistence.appointments.findAppointmentById({ id, clinicId });
  if (!existing) {
    throw new NotFoundError();
  }
  rules.assertCanActOnDoctor(context, existing.doctor_id);

  // Idempotente: ya estaba cancelada, no hay cambio real -> no se publica
  // ningún evento (evita duplicados en operaciones idempotentes).
  if (existing.status === 'cancelled') {
    return existing;
  }
  if (existing.status === 'completed') {
    throw new ConflictError('Cannot cancel a completed appointment');
  }

  const appointment = await persistence.appointments.updateAppointment({
    id,
    clinicId,
    fields: { status: 'cancelled' },
  });
  publishAppointmentEvent(broker, clinicId, 'appointment.cancelled', appointment, clock);
  return appointment;
}

module.exports = {
  createAppointment,
  listAppointments,
  getAppointmentById,
  updateAppointment,
  cancelAppointment,
  TRANSITIONS,
  hasClinicWideScheduling,
  NotFoundError,
  ForbiddenError,
  ConflictError,
  UnprocessableEntityError,
};
