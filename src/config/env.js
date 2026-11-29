'use strict';

const path = require('node:path');

const APP_NAME = 'MediControl';
const APP_VERSION = '1.0.0';

function loadConfig() {
  const NODE_ENV = process.env.NODE_ENV || 'development';
  const isProduction = NODE_ENV === 'production';

  // El modo DEMO sustituye a la autenticación real mientras esta no exista
  // (ver src/middlewares/demoContext.js). Por defecto está activo fuera de
  // producción y se puede desactivar explícitamente con DEMO_MODE=false.
  // En producción se fuerza a false sin excepción, sin importar el valor
  // de la variable de entorno: no hay autenticación real todavía, así que
  // no hay forma segura de ofrecer el modo DEMO fuera de un entorno local.
  const demoModeRequested = process.env.DEMO_MODE === undefined ? true : process.env.DEMO_MODE === 'true';

  // SESSION_SECRET firma la cookie de sesión (express-session). En
  // producción es obligatorio definirlo por variable de entorno: fallar
  // rápido en el arranque es preferible a correr con un secreto conocido.
  // Fuera de producción, se usa un valor fijo de desarrollo si no se
  // definió uno (sesiones solo locales, nunca persisten datos reales).
  if (isProduction && !process.env.SESSION_SECRET) {
    throw new Error('SESSION_SECRET must be set via environment variables in production');
  }
  const SESSION_SECRET = process.env.SESSION_SECRET || 'dev-insecure-secret-change-me-in-.env';

  // Motor de persistencia (Unidad 4, Fase 1 — ver src/db/persistence/).
  // Solo se NORMALIZA aquí (valor por defecto "sqlite" si no se define);
  // deliberadamente NO se valida ni se rechaza un valor desconocido en
  // este punto, porque "mongo" es un valor reconocido pero todavía no
  // implementado, y esa distinción (desconocido vs. no implementado
  // todavía) la decide src/db/persistence/persistenceFactory.js con un
  // mensaje de error distinto para cada caso. Separar "leer config" de
  // "decidir si se puede usar" evita que loadConfig() —que se llama en
  // muchos lugares, incluidos los tests— tenga que conocer esa matriz.
  const DB_DRIVER = (process.env.DB_DRIVER || 'sqlite').trim();

  // Variables de Mongo (Unidad 4, Fase 2 — ver src/db/persistence/).
  // Igual que DB_DRIVER: solo se LEEN aquí, sin validar. Si DB_DRIVER es
  // "sqlite" (el caso normal), MONGODB_URI puede faltar por completo sin
  // que loadConfig() se queje — connectMongo() es quien exige una URI
  // válida, y SOLO cuando el driver pedido es realmente "mongo" (ver
  // src/db/persistence/mongoConnection.js). MONGODB_URI nunca se imprime
  // ni se registra en logs desde aquí: puede contener credenciales.
  const MONGODB_URI = process.env.MONGODB_URI || '';
  const MONGODB_DB_NAME = process.env.MONGODB_DB_NAME || 'medicontrol';

  // Modalidad de comunicación frontend <-> backend (Unidad 4, Fase 3 — ver
  // README, sección "Same-origin proxy vs. cross-origin"). "same-origin"
  // (por defecto) cubre tanto el desarrollo local (proxy de Vite) como un
  // despliegue donde Netlify reenvía /api/* al backend: en ambos casos el
  // navegador nunca ve un origen distinto, así que CORS no se activa y la
  // cookie de sesión sigue viajando como de primer partido (SameSite=lax).
  // "cross-origin" es el único valor que activa el middleware de CORS
  // (ver src/middlewares/cors.js) y cambia la cookie a SameSite=None;
  // Secure=true. Cualquier otro valor es un error de configuración: mejor
  // fallar aquí, en el arranque, que servir CORS mal configurado.
  const API_CONNECTION_MODE = (process.env.API_CONNECTION_MODE || 'same-origin').trim();
  if (API_CONNECTION_MODE !== 'same-origin' && API_CONNECTION_MODE !== 'cross-origin') {
    throw new Error(`Unknown API_CONNECTION_MODE "${API_CONNECTION_MODE}" (expected "same-origin" or "cross-origin")`);
  }

  // Allowlist explícita de orígenes para CORS — SOLO tiene efecto con
  // API_CONNECTION_MODE=cross-origin (ver src/middlewares/cors.js). Lista
  // separada por comas de orígenes EXACTOS (esquema+host+puerto, sin ruta
  // ni barra final), p. ej. "https://mi-frontend.netlify.app". Nunca se
  // acepta un comodín ni un patrón de subdominio: cada origen real debe
  // declararse explícitamente.
  const CORS_ALLOWED_ORIGINS = process.env.CORS_ALLOWED_ORIGINS || '';

  // Origen canónico del frontend desplegado (informativo/documentación y,
  // si se define, se añade a la allowlist de CORS automáticamente — ver
  // src/app.js). No sustituye a CORS_ALLOWED_ORIGINS si se necesitan
  // varios orígenes (p. ej. preview deploys de Netlify).
  const FRONTEND_URL = process.env.FRONTEND_URL || '';

  // Confianza en el proxy inverso (Railway, Netlify, etc.) delante de
  // Express — ver README, sección "Trust proxy". Sin definir (por
  // defecto), Express NO confía en ningún proxy: req.secure y
  // X-Forwarded-* se ignoran, que es lo correcto en local (sin proxy
  // delante). En producción detrás de Railway (un único salto HTTPS-> HTTP
  // interno) se espera TRUST_PROXY=1. Valores aceptados: "true"/"false",
  // un número de saltos, o cualquier preset/lista que entienda Express
  // (ver su documentación de "trust proxy"); nunca se activa "true" de
  // forma implícita, porque eso permitiría que cualquier cliente externo
  // falsifique X-Forwarded-Proto.
  const rawTrustProxy = process.env.TRUST_PROXY;
  let TRUST_PROXY = false;
  if (rawTrustProxy !== undefined && rawTrustProxy.trim() !== '') {
    const trimmed = rawTrustProxy.trim();
    if (trimmed === 'true') TRUST_PROXY = true;
    else if (trimmed === 'false') TRUST_PROXY = false;
    else if (/^\d+$/.test(trimmed)) TRUST_PROXY = Number(trimmed);
    else TRUST_PROXY = trimmed;
  }

  // Interfaz de red donde escucha Express. Railway (y la mayoría de PaaS)
  // requieren escuchar en todas las interfaces, no solo en loopback — ver
  // src/server.js. En local se deja sin definir (undefined) para no
  // cambiar el comportamiento ya probado de `app.listen(PORT)`.
  const HOST = process.env.HOST || (isProduction ? '0.0.0.0' : undefined);

  return {
    APP_NAME,
    APP_VERSION,
    NODE_ENV,
    PORT: Number(process.env.PORT) || 3000,
    DATABASE_PATH: process.env.DATABASE_PATH || path.join(process.cwd(), 'data', 'medicontrol.db'),
    DEMO_MODE: demoModeRequested && !isProduction,
    DEMO_CLINIC_NAME: process.env.DEMO_CLINIC_NAME || 'Consultorio Demo (Fase 3)',
    SESSION_SECRET,
    SESSION_TTL_MS: Number(process.env.SESSION_TTL_MS) || 30 * 60 * 1000,
    DB_DRIVER,
    MONGODB_URI,
    MONGODB_DB_NAME,
    API_CONNECTION_MODE,
    CORS_ALLOWED_ORIGINS,
    FRONTEND_URL,
    TRUST_PROXY,
    HOST,
    isProduction,
  };
}

module.exports = { loadConfig, APP_NAME, APP_VERSION };
