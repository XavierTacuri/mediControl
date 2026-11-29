'use strict';

const express = require('express');
const session = require('express-session');
const { loadConfig } = require('./config/env');
const { notFoundHandler, errorHandler } = require('./middlewares/errorHandler');
const { createDemoContext } = require('./middlewares/demoContext');
const { requireAuth } = require('./middlewares/requireAuth');
const { createClinicContext } = require('./middlewares/clinicContext');
const { csrfProtection } = require('./middlewares/csrf');
const { createCorsMiddleware } = require('./middlewares/cors');
const { SqliteSessionStore } = require('./middlewares/sqliteSessionStore');
const { getDatabase } = require('./db/database');
const { assertSupportedDriver } = require('./db/persistence/persistenceFactory');
const { createSqliteAdapter } = require('./db/persistence/sqliteAdapter');
const { LoginRateLimiter } = require('./modules/auth/auth.service');
const { AppointmentBroker } = require('./events/appointmentBroker');
const { createDocsRouter } = require('./docs/docs.routes');
const authRouter = require('./modules/auth/auth.routes');
const patientsRouter = require('./modules/patients/patients.routes');
const appointmentsRouter = require('./modules/appointments/appointments.routes');

/**
 * `createApp()` es y sigue siendo SÍNCRONA (Unidad 4, Fase 2) — a
 * propósito, para no romper ninguna de las ~140 pruebas existentes que la
 * llaman sin `await`. Conectar a MongoDB es inherentemente asíncrono
 * (MongoClient.connect()), así que esa conexión NUNCA ocurre aquí: ocurre
 * en src/server.js (o en el bootstrap de pruebas de Mongo, ver
 * tests/mongo/), que SÍ es async, y el resultado (`persistence` +
 * `sessionStore` ya conectados) se pasa a `createApp()` por `overrides` —
 * el mismo mecanismo de inyección que esta función ya tenía desde Fase 1.
 *
 * Para `DB_DRIVER=sqlite` (el único que no necesita ninguna espera real),
 * `createApp()` sigue construyendo todo ella misma, igual que siempre.
 * Para `DB_DRIVER=mongo`, EXIGE que el llamador ya traiga
 * `overrides.persistence` y `overrides.sessionStore` construidos — si no,
 * lanza un error claro en vez de intentar conectar a medias.
 *
 * @param {object} [overrides]
 * @param {import('better-sqlite3').Database} [overrides.db] Conexión SQLite
 *   a usar (inyectable para pruebas con bases de datos aisladas). Solo
 *   tiene efecto con DB_DRIVER=sqlite; se ignora con mongo. Si se omite
 *   (y el driver es sqlite), se reutiliza la conexión por defecto según
 *   DATABASE_PATH.
 * @param {object} [overrides.persistence] Adaptador de persistencia (ver
 *   src/db/persistence/) que cumple persistenceContract.js.
 *   OBLIGATORIO con DB_DRIVER=mongo (createApp no puede conectar a Mongo
 *   por sí misma, ver arriba); opcional con sqlite.
 * @param {import('express-session').Store} [overrides.sessionStore]
 *   Almacén de sesión ya construido. OBLIGATORIO con DB_DRIVER=mongo;
 *   opcional con sqlite (por defecto, SqliteSessionStore).
 * @param {boolean} [overrides.demoMode] Activa el contexto DEMO (inyección
 *   directa de clinic_id, sin pasar por sesión/login) en vez de la
 *   autenticación real — SOLO para pruebas automatizadas y demostración
 *   local, y SOLO con DB_DRIVER=sqlite (demoContext.js siembra el
 *   consultorio demo con SQL directo; ver la guardia más abajo). Ignorado
 *   (forzado a false) cuando NODE_ENV=production, sin importar lo que
 *   pida el llamador.
 * @param {number} [overrides.demoClinicId] Fija el clinic_id del contexto
 *   DEMO en lugar de resolverlo/crearlo automáticamente.
 * @param {{ now: () => Date }} [overrides.clock] Fuente de tiempo inyectable
 *   (citas en el pasado, expiración de sesión, límite de intentos de
 *   login). Por defecto usa el reloj real del sistema.
 * @param {import('./modules/auth/auth.service').LoginRateLimiter} [overrides.loginRateLimiter]
 *   Limitador de intentos de login inyectable (pruebas deterministas).
 * @param {import('./events/appointmentBroker').AppointmentBroker} [overrides.appointmentBroker]
 *   Broker SSE inyectable (pruebas aisladas; cada createApp() crea uno
 *   propio por defecto, nunca comparten estado entre sí).
 * @param {number} [overrides.sseHeartbeatMs] Intervalo del heartbeat SSE y
 *   de la revalidación periódica de sesión (por defecto 15000 ms; las
 *   pruebas usan un valor mucho menor para no esperar segundos reales).
 * @param {boolean} [overrides.enableDocs] Fuerza /api/docs y
 *   /api/openapi.json on/off. Por defecto, activos fuera de producción.
 *   Igual que demoMode: en producción SIEMPRE quedan desactivados, sin
 *   importar este override (ver la guardia más abajo) — la documentación
 *   interactiva no debe quedar expuesta públicamente por defecto.
 */
function createApp(overrides = {}) {
  const config = loadConfig();

  // Fail fast ANTES de abrir ninguna base de datos: si DB_DRIVER pide un
  // motor desconocido, esta línea lanza aquí y getDatabase() nunca se
  // ejecuta (ver src/db/persistence/README.md).
  assertSupportedDriver(config.DB_DRIVER);

  // Guardia de defensa en profundidad: en producción el modo DEMO está
  // SIEMPRE desactivado, incluso si algo pasara `demoMode: true` por error
  // (código propio, un script, etc.) — nunca solo por config, también en
  // el punto exacto donde se decide la rama de autorización. El modo DEMO
  // únicamente puede activarlo código del propio proceso (tests, scripts
  // locales); ninguna petición HTTP puede activarlo por sí misma.
  const demoMode = config.isProduction ? false : overrides.demoMode !== undefined ? overrides.demoMode : config.DEMO_MODE;

  // demoContext.js siembra el consultorio DEMO con SQL directo contra
  // SQLite (ver ese archivo) — nunca se adaptó a Mongo porque el modo
  // DEMO es exclusivamente una comodidad de desarrollo/pruebas, ya
  // desactivada en producción; con DB_DRIVER=mongo, las pruebas usan
  // sesiones reales (ver tests/mongo/), igual que ya hace
  // tests/rbac.test.js para SQLite. Mejor fallar aquí con un mensaje
  // claro que con un TypeError dentro de demoContext.js.
  if (demoMode && config.DB_DRIVER !== 'sqlite') {
    throw new Error(`demoMode is only supported with DB_DRIVER=sqlite (got "${config.DB_DRIVER}")`);
  }

  let db;
  let persistence;
  let sessionStore;

  if (config.DB_DRIVER === 'sqlite') {
    db = overrides.db || getDatabase(config.DATABASE_PATH);
    persistence = overrides.persistence || createSqliteAdapter({ db });
    sessionStore = overrides.sessionStore || new SqliteSessionStore({ db, ttlMs: config.SESSION_TTL_MS });
  } else {
    // mongo: createApp() nunca conecta por sí misma (ver el comentario de
    // la función) — ambas piezas deben llegar ya construidas.
    if (!overrides.persistence || !overrides.sessionStore) {
      throw new Error(
        'DB_DRIVER=mongo requires overrides.persistence and overrides.sessionStore already connected ' +
          '(see createPersistence() in src/db/persistence/persistenceFactory.js and src/server.js) — ' +
          'createApp() cannot open an async MongoDB connection synchronously.',
      );
    }
    persistence = overrides.persistence;
    sessionStore = overrides.sessionStore;
  }

  const clock = overrides.clock || { now: () => new Date() };
  const loginRateLimiter = overrides.loginRateLimiter || new LoginRateLimiter({ clock });
  const appointmentBroker = overrides.appointmentBroker || new AppointmentBroker();
  const docsEnabled = config.isProduction ? false : overrides.enableDocs !== undefined ? overrides.enableDocs : true;

  const app = express();

  app.disable('x-powered-by');

  // Confianza explícita y acotada en el proxy inverso real (Railway, etc.)
  // — ver README, sección "Trust proxy", y src/config/env.js. `false` por
  // defecto: sin esto, req.secure y X-Forwarded-Proto vienen de un cliente
  // que podría falsificarlos. Debe fijarse ANTES de montar cualquier
  // middleware que dependa de req.secure (la cookie Secure de la sesión,
  // justo abajo).
  app.set('trust proxy', config.TRUST_PROXY);

  app.set('db', db);
  app.set('persistence', persistence);
  app.set('clock', clock);
  app.set('loginRateLimiter', loginRateLimiter);
  app.set('appointmentBroker', appointmentBroker);
  app.set('sseHeartbeatMs', overrides.sseHeartbeatMs || 15000);

  // CORS solo existe en modo cross-origin (ver src/middlewares/cors.js);
  // en same-origin (local con proxy de Vite, o Netlify reenviando /api/*)
  // este middleware es un no-op (enabled: false) para no mezclar ambas
  // modalidades por accidente. Se monta ANTES de express.json()/session
  // para que el preflight OPTIONS se resuelva aquí mismo, sin tocarlos.
  const crossOrigin = config.API_CONNECTION_MODE === 'cross-origin';
  const allowedOrigins = [config.CORS_ALLOWED_ORIGINS, config.FRONTEND_URL].filter(Boolean).join(',');
  app.use(createCorsMiddleware({ enabled: crossOrigin, allowedOrigins }));

  app.use(express.json({ limit: '32kb' }));

  app.use(
    session({
      store: sessionStore,
      secret: config.SESSION_SECRET,
      name: 'medicontrol.sid',
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        // Same-origin (local o proxy Netlify->Railway): 'lax' basta y es
        // más compatible (no exige Secure fuera de producción). Cross-
        // origin: el navegador exige SameSite=None para adjuntar la
        // cookie en una petición entre sitios, y SameSite=None exige
        // Secure=true sin excepción (ver README, sección "Seguridad y
        // sesiones" y "Same-origin proxy vs. cross-origin").
        sameSite: crossOrigin ? 'none' : 'lax',
        secure: crossOrigin || config.isProduction,
        maxAge: config.SESSION_TTL_MS,
      },
    }),
  );

  app.get('/api/health', (req, res) => {
    res.status(200).json({ status: 'ok', application: config.APP_NAME, version: config.APP_VERSION });
  });

  // Comprobación "profunda": a diferencia de /api/health (solo prueba que
  // el proceso HTTP responde), esta ruta hace un viaje real de ida y
  // vuelta a la base de datos — con la MISMA operación de solo lectura en
  // ambos motores (findUserByEmail con un correo inexistente, ya parte del
  // contrato de persistencia: ver src/db/persistence/persistenceContract.js)
  // para no necesitar un método "ping" aparte en cada adaptador. Nunca
  // expone el error real (podría contener fragmentos de la cadena de
  // conexión) — solo distingue "disponible" de "no disponible".
  app.get('/api/health/db', async (req, res) => {
    try {
      await req.app.get('persistence').auth.findUserByEmail('healthcheck@medicontrol.invalid');
      res.status(200).json({ status: 'ok', database: 'connected' });
    } catch (err) {
      console.error('Health check: database unavailable');
      res.status(503).json({ status: 'error', database: 'unavailable' });
    }
  });

  // Documentación interactiva (Scalar + OpenAPI): GET /api/docs y
  // GET /api/openapi.json. Pública (sin sesión/CSRF: es el CONTRATO de la
  // API, no un dato protegido) pero solo fuera de producción — ver
  // docsEnabled arriba y src/docs/docs.routes.js.
  if (docsEnabled) {
    app.use('/api', createDocsRouter());
  }

  app.use('/api/auth', authRouter);

  // Rama DEMO (pruebas/demo local) vs. rama de autenticación real. Nunca
  // ambas a la vez: el modo DEMO sustituye por completo a requireAuth +
  // clinicContext (incluida la protección CSRF, que no aplica sin sesión
  // real) — ver demoContext.js y csrf.js para el razonamiento completo.
  const protectedContext = demoMode
    ? [createDemoContext({ db, clinicId: overrides.demoClinicId, clinicName: config.DEMO_CLINIC_NAME })]
    : [requireAuth, csrfProtection, createClinicContext({ persistence })];

  app.use('/api/patients', ...protectedContext, patientsRouter);
  app.use('/api/appointments', ...protectedContext, appointmentsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
