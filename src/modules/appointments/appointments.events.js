'use strict';

const { computePermissions } = require('../../middlewares/requirePermission');
const { hasClinicWideScheduling } = require('./appointments.service');

const DEFAULT_HEARTBEAT_MS = 15000;
const REQUIRED_PERMISSION = 'appointments:read';

function formatSseMessage(type, data) {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Revalida la autorización de una conexión SSE ya abierta. No basta con
 * comprobarla al conectar (Fase 6, sección 10): una conexión puede durar
 * minutos, y mientras tanto el usuario puede cerrar sesión (en otra
 * pestaña/petición), su sesión puede vencer, su membresía puede revocarse,
 * o puede cambiar de consultorio activo con POST /api/auth/clinic. Esta
 * función detecta los cuatro casos consultando directamente la sesión
 * real a través de `persistence.sessions` (nunca el `req.session`
 * capturado al conectar, que es solo una fotografía del momento en que
 * se abrió el EventSource).
 *
 * Fase 2: usa `persistence.sessions.findActiveSessionBySid` en vez de
 * `db.prepare(...)` directo — el mismo código revalida igual con SQLite o
 * con MongoDB (sección 14: "Revisar especialmente la revalidación SSE").
 * Por eso ahora es async: el contrato de persistencia lo es para
 * cualquier motor.
 *
 * En modo DEMO (pruebas con contexto inyectado, sin sesión real) siempre
 * es válida: no hay sesión que revalidar.
 */
function createRevalidator({ persistence, sid, userId, clinicId, isDemo }) {
  if (isDemo) {
    return async () => true;
  }

  return async function revalidate() {
    const sessionData = await persistence.sessions.findActiveSessionBySid(sid);
    if (!sessionData) {
      return false; // logout, o sesión vencida
    }

    if (!sessionData.user || sessionData.user.id !== userId) return false;
    if (sessionData.activeClinicId !== clinicId) return false; // cambió de consultorio

    const user = await persistence.auth.findActiveUserById(userId);
    if (!user) return false; // cuenta desactivada

    const roles = await persistence.auth.findRolesForUserInClinic({ userId, clinicId });
    if (roles.length === 0) return false; // membresía revocada

    return computePermissions(roles).has(REQUIRED_PERMISSION);
  };
}

/**
 * GET /api/appointments/events — canal SSE de notificaciones de citas.
 *
 * Se monta DETRÁS de requireAuth + csrfProtection + clinicContext (o del
 * contexto DEMO, en pruebas) igual que el resto de /api/appointments —
 * ver src/app.js. requirePermission('appointments:read') ya se aplica a
 * nivel de ruta (appointments.routes.js); esta función además filtra, por
 * cada evento, lo que puede ver un médico "puro" (solo sus propias
 * citas) frente a quien gestiona toda la agenda del consultorio.
 */
function appointmentEvents(req, res, next) {
  const persistence = req.app.get('persistence');
  const broker = req.app.get('appointmentBroker');
  const heartbeatMs = req.app.get('sseHeartbeatMs') || DEFAULT_HEARTBEAT_MS;
  const context = req.context;
  const isDemo = context.source === 'demo';
  const userKey = context.userId ?? 'demo';

  if (!broker.tryAcquireConnection(userKey)) {
    const err = new Error('Too many concurrent SSE connections for this account');
    err.status = 429;
    return next(err);
  }

  const revalidate = createRevalidator({
    persistence,
    sid: req.sessionID,
    userId: context.userId,
    clinicId: context.clinicId,
    isDemo,
  });

  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Evita que un proxy inverso (p. ej. nginx) almacene en búfer la
    // respuesta en vez de transmitirla de inmediato.
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }
  // Comentario inicial de conexión (formato SSE: una línea que empieza con
  // ':' se ignora como dato, pero confirma al cliente que el canal está
  // abierto). Nunca lleva información sensible.
  res.write(': connected\n\n');

  let closed = false;
  let heartbeatTimer = null;
  let unsubscribe = () => {};

  function close() {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    unsubscribe();
    broker.releaseConnection(userKey);
    res.end();
  }

  // El broker llama deliver() de forma sincrónica/"fire-and-forget" (ver
  // appointmentBroker.js#publish); que esta función sea async no requiere
  // que el broker la espere — cada suscriptor entrega su evento de forma
  // independiente, nunca bloquea a los demás ni a quien publicó.
  async function deliver(event) {
    if (closed) return;

    // Alcance por recurso: un médico "puro" solo recibe eventos de SUS
    // propias citas, igual que en la API REST (ver
    // appointments.service.js / hasClinicWideScheduling). El broker ya
    // filtró por consultorio; esto filtra además por médico.
    if (!hasClinicWideScheduling(context) && event.data.doctor_id !== context.userId) {
      return;
    }

    if (!(await revalidate())) {
      close();
      return;
    }

    try {
      res.write(formatSseMessage(event.type, event.data));
    } catch {
      close();
    }
  }

  unsubscribe = broker.subscribe(context.clinicId, { deliver, close });

  heartbeatTimer = setInterval(async () => {
    if (!(await revalidate())) {
      close();
      return;
    }
    try {
      res.write(': heartbeat\n\n');
    } catch {
      close();
    }
  }, heartbeatMs);

  req.on('close', close);
}

module.exports = { appointmentEvents, formatSseMessage, createRevalidator };
