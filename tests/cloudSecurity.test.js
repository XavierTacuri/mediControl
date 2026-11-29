'use strict';

// Unidad 4, Fase 3 — CORS, cookies por modalidad, trust proxy y health
// check "profundo". Las pruebas de CSRF/sesión/RBAC/SSE ya existentes
// (app.test.js, rbac.test.js, docs.test.js, ...) siguen cubriendo que
// nada de esto rompió lo construido en Fases 1 y 2; este archivo cubre
// SOLO el comportamiento nuevo de esta fase.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config/env');
const { getDatabase, closeDatabase } = require('../src/db/database');
const { seedClinic, seedUser, seedMembership } = require('./helpers/authSeed');

// API_CONNECTION_MODE, CORS_ALLOWED_ORIGINS, FRONTEND_URL, TRUST_PROXY y
// HOST se leen de process.env en cada loadConfig()/createApp(): cada
// prueba que los toca los restaura siempre, incluso si falla.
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

function withIsolatedApp(overrides = {}) {
  const dbPath = ':memory:';
  const db = getDatabase(dbPath);
  const app = createApp({ db, demoMode: true, ...overrides });
  return { app, cleanup: () => closeDatabase(dbPath) };
}

// --- Configuración (src/config/env.js) ---------------------------------

test('loadConfig: API_CONNECTION_MODE por defecto es same-origin', async () => {
  await withEnv({ API_CONNECTION_MODE: undefined }, () => {
    assert.equal(loadConfig().API_CONNECTION_MODE, 'same-origin');
  });
});

test('loadConfig: un API_CONNECTION_MODE desconocido falla al cargar la configuración', async () => {
  await withEnv({ API_CONNECTION_MODE: 'anything-else' }, () => {
    assert.throws(() => loadConfig(), /Unknown API_CONNECTION_MODE/);
  });
});

test('loadConfig: TRUST_PROXY sin definir es false (ninguna confianza implícita en el proxy)', async () => {
  await withEnv({ TRUST_PROXY: undefined }, () => {
    assert.equal(loadConfig().TRUST_PROXY, false);
  });
});

test('loadConfig: TRUST_PROXY=1 se interpreta como número (un único salto de proxy)', async () => {
  await withEnv({ TRUST_PROXY: '1' }, () => {
    assert.equal(loadConfig().TRUST_PROXY, 1);
  });
});

// --- CORS (src/middlewares/cors.js, montado por src/app.js) ------------

test('modo same-origin: CORS está desactivado, ni siquiera responde cabeceras Access-Control-*', async () => {
  await withEnv({ API_CONNECTION_MODE: 'same-origin' }, async () => {
    const { app, cleanup } = withIsolatedApp();
    try {
      const res = await request(app).get('/api/health').set('Origin', 'https://frontend.example.netlify.app');
      assert.equal(res.status, 200);
      assert.equal(res.headers['access-control-allow-origin'], undefined);
    } finally {
      cleanup();
    }
  });
});

test('modo cross-origin: un origen en la allowlist recibe Access-Control-Allow-Origin reflejado + credentials', async () => {
  await withEnv(
    { API_CONNECTION_MODE: 'cross-origin', CORS_ALLOWED_ORIGINS: 'https://frontend.example.netlify.app' },
    async () => {
      const { app, cleanup } = withIsolatedApp();
      try {
        const res = await request(app).get('/api/health').set('Origin', 'https://frontend.example.netlify.app');
        assert.equal(res.status, 200);
        assert.equal(res.headers['access-control-allow-origin'], 'https://frontend.example.netlify.app');
        assert.equal(res.headers['access-control-allow-credentials'], 'true');
        assert.equal(res.headers['vary'], 'Origin');
      } finally {
        cleanup();
      }
    },
  );
});

test('modo cross-origin: un origen fuera de la allowlist se rechaza con 403 y nunca ve su origen reflejado', async () => {
  await withEnv(
    { API_CONNECTION_MODE: 'cross-origin', CORS_ALLOWED_ORIGINS: 'https://frontend.example.netlify.app' },
    async () => {
      const { app, cleanup } = withIsolatedApp();
      try {
        const res = await request(app).get('/api/health').set('Origin', 'https://attacker.example.com');
        assert.equal(res.status, 403);
        assert.equal(res.headers['access-control-allow-origin'], undefined);
        assert.equal(res.body.status, 'error');
      } finally {
        cleanup();
      }
    },
  );
});

test('modo cross-origin: no acepta automáticamente un subdominio parecido al permitido', async () => {
  await withEnv(
    { API_CONNECTION_MODE: 'cross-origin', CORS_ALLOWED_ORIGINS: 'https://frontend.example.netlify.app' },
    async () => {
      const { app, cleanup } = withIsolatedApp();
      try {
        const res = await request(app).get('/api/health').set('Origin', 'https://evil.frontend.example.netlify.app');
        assert.equal(res.status, 403);
      } finally {
        cleanup();
      }
    },
  );
});

test('modo cross-origin: preflight OPTIONS de un origen permitido responde 204 con los headers esperados', async () => {
  await withEnv(
    { API_CONNECTION_MODE: 'cross-origin', CORS_ALLOWED_ORIGINS: 'https://frontend.example.netlify.app' },
    async () => {
      const { app, cleanup } = withIsolatedApp();
      try {
        const res = await request(app)
          .options('/api/patients')
          .set('Origin', 'https://frontend.example.netlify.app')
          .set('Access-Control-Request-Method', 'POST')
          .set('Access-Control-Request-Headers', 'content-type,x-csrf-token');
        assert.equal(res.status, 204);
        assert.match(res.headers['access-control-allow-methods'], /POST/);
        assert.match(res.headers['access-control-allow-headers'], /X-CSRF-Token/i);
      } finally {
        cleanup();
      }
    },
  );
});

test('modo cross-origin: preflight OPTIONS de un origen no permitido se rechaza (403), nunca cae a la ruta real', async () => {
  await withEnv(
    { API_CONNECTION_MODE: 'cross-origin', CORS_ALLOWED_ORIGINS: 'https://frontend.example.netlify.app' },
    async () => {
      const { app, cleanup } = withIsolatedApp();
      try {
        const res = await request(app)
          .options('/api/patients')
          .set('Origin', 'https://attacker.example.com')
          .set('Access-Control-Request-Method', 'POST');
        assert.equal(res.status, 403);
      } finally {
        cleanup();
      }
    },
  );
});

// --- Cookies por modalidad ----------------------------------------------

test('modo cross-origin: la cookie de sesión se fuerza a SameSite=None; Secure, incluso fuera de producción', async () => {
  await withEnv(
    {
      API_CONNECTION_MODE: 'cross-origin',
      CORS_ALLOWED_ORIGINS: 'https://frontend.example.netlify.app',
      NODE_ENV: 'development',
      // express-session solo emite Set-Cookie para cookie.secure:true si
      // la conexión se reconoce como segura — real detrás de Railway
      // (TLS terminado por el proxy, que reenvía X-Forwarded-Proto:
      // https) pero inalcanzable en una prueba sin TRUST_PROXY + esa
      // cabecera, igual que en producción real (ver sección "Trust
      // proxy").
      TRUST_PROXY: '1',
    },
    async () => {
      const dbPath = ':memory:';
      const db = getDatabase(dbPath);
      const clinicId = seedClinic(db, 'Clinic A');
      const doctor = seedUser(db, { password: 'correct-password' });
      seedMembership(db, { clinicId, userId: doctor.id, role: 'doctor' });
      const app = createApp({ db, demoMode: false });
      try {
        const res = await request(app)
          .post('/api/auth/login')
          .set('Origin', 'https://frontend.example.netlify.app')
          .set('X-Forwarded-Proto', 'https')
          .send({ email: doctor.email, password: doctor.password });
        assert.equal(res.status, 200, 'login should succeed with seeded credentials');
        const setCookie = res.headers['set-cookie'];
        assert.ok(setCookie, 'esperaba una cookie de sesión en la respuesta');
        const sessionCookie = setCookie.find((c) => c.startsWith('medicontrol.sid='));
        assert.ok(sessionCookie);
        assert.match(sessionCookie, /SameSite=None/i);
        assert.match(sessionCookie, /Secure/i);
      } finally {
        closeDatabase(dbPath);
      }
    },
  );
});

test('modo same-origin fuera de producción: la cookie de sesión NO lleva Secure (HTTP local)', async () => {
  await withEnv({ API_CONNECTION_MODE: 'same-origin', NODE_ENV: 'development' }, async () => {
    const dbPath = ':memory:';
    const db = getDatabase(dbPath);
    const clinicId = seedClinic(db, 'Clinic A');
    const doctor = seedUser(db, { password: 'correct-password' });
    seedMembership(db, { clinicId, userId: doctor.id, role: 'doctor' });
    const app = createApp({ db, demoMode: false });
    try {
      const res = await request(app).post('/api/auth/login').send({ email: doctor.email, password: doctor.password });
      assert.equal(res.status, 200);
      const sessionCookie = res.headers['set-cookie'].find((c) => c.startsWith('medicontrol.sid='));
      assert.match(sessionCookie, /SameSite=Lax/i);
      assert.doesNotMatch(sessionCookie, /Secure/i);
    } finally {
      closeDatabase(dbPath);
    }
  });
});

// --- Trust proxy ---------------------------------------------------------

test('sin TRUST_PROXY: un cliente no puede falsificar X-Forwarded-Proto para obtener una cookie Secure sobre HTTP', async () => {
  await withEnv({ API_CONNECTION_MODE: 'cross-origin', CORS_ALLOWED_ORIGINS: 'https://frontend.example.netlify.app', TRUST_PROXY: undefined }, async () => {
    const dbPath = ':memory:';
    const db = getDatabase(dbPath);
    const clinicId = seedClinic(db, 'Clinic A');
    const doctor = seedUser(db, { password: 'correct-password' });
    seedMembership(db, { clinicId, userId: doctor.id, role: 'doctor' });
    const app = createApp({ db, demoMode: false });
    try {
      assert.equal(app.get('trust proxy'), false);
      const res = await request(app)
        .post('/api/auth/login')
        .set('Origin', 'https://frontend.example.netlify.app')
        .set('X-Forwarded-Proto', 'https') // intento de falsificación, sin proxy real delante
        .send({ email: doctor.email, password: doctor.password });
      assert.equal(res.status, 200);
      // Sin trust proxy, Express ignora la cabecera: la conexión sigue
      // sin ser "segura" a sus ojos, así que express-session nunca llega
      // a emitir la cookie SameSite=None;Secure.
      assert.equal(res.headers['set-cookie'], undefined);
    } finally {
      closeDatabase(dbPath);
    }
  });
});

// --- Health check profundo (/api/health/db) ------------------------------

test('GET /api/health/db responde ok cuando la base de datos está disponible', async () => {
  const { app, cleanup } = withIsolatedApp();
  try {
    const res = await request(app).get('/api/health/db');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: 'ok', database: 'connected' });
  } finally {
    cleanup();
  }
});

test('GET /api/health/db no expone detalles internos cuando la base de datos falla', async () => {
  const dbPath = ':memory:';
  const db = getDatabase(dbPath);
  const brokenPersistence = {
    auth: {
      findUserByEmail: async () => {
        throw new Error('connection string mongodb://user:secret@host/db failed');
      },
    },
  };
  const app = createApp({ db, demoMode: true, persistence: undefined });
  // Sustituye la persistencia ya construida por una que falla, sin pasar
  // por overrides.persistence (reservado a DB_DRIVER=mongo) — basta con
  // app.set, que es exactamente lo que createApp ya usó internamente.
  app.set('persistence', brokenPersistence);
  try {
    const res = await request(app).get('/api/health/db');
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { status: 'error', database: 'unavailable' });
    assert.doesNotMatch(JSON.stringify(res.body), /mongodb:\/\//);
  } finally {
    closeDatabase(dbPath);
  }
});
