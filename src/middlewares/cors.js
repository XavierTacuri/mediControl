'use strict';

const { CSRF_HEADER } = require('./csrf');

const ALLOWED_METHODS = 'GET,POST,PATCH,DELETE,OPTIONS';
const ALLOWED_HEADERS = `Content-Type,${CSRF_HEADER}`;
const PREFLIGHT_MAX_AGE_SECONDS = '600';

/**
 * CORS con allowlist explícita — SOLO se monta cuando
 * API_CONNECTION_MODE=cross-origin (ver src/app.js y src/config/env.js).
 * En modo same-origin (local con proxy de Vite, o Netlify reenviando
 * /api/* al backend) este middleware ni siquiera se registra: no hace
 * falta negociar un origen distinto porque, desde el navegador, nunca lo
 * hay.
 *
 * Reglas (sección 4 del prompt de Fase 3):
 *   - Nunca `Access-Control-Allow-Origin: *` junto con credenciales: el
 *     origen permitido se refleja EXACTO, nunca un comodín, y solo si está
 *     en la allowlist.
 *   - Ningún subdominio de Netlify/Railway se acepta automáticamente — la
 *     allowlist exige el origen completo, exacto, configurado por
 *     variable de entorno.
 *   - `Vary: Origin` en toda respuesta que pasa por aquí, para que
 *     cualquier caché intermedio (CDN, navegador) no sirva una respuesta
 *     pensada para un origen a un origen distinto.
 *   - Preflight OPTIONS se responde aquí mismo (204, sin cuerpo) — nunca
 *     llega a sesión/CSRF/rutas reales.
 *   - Un origen fuera de la allowlist nunca ve reflejado su propio valor
 *     en la respuesta (eso delataría que el servidor "sabe" quién
 *     preguntó); se rechaza con 403 genérico, igual para cualquier origen
 *     no autorizado.
 *
 * @param {object} options
 * @param {boolean} options.enabled
 * @param {string} options.allowedOrigins Lista separada por comas.
 */
function createCorsMiddleware({ enabled, allowedOrigins }) {
  const allowlist = parseAllowlist(allowedOrigins);

  return function cors(req, res, next) {
    if (!enabled) return next();

    // Toda respuesta de este middleware depende del Origin de la
    // petición — nunca debe servirse cacheada para un origen distinto.
    res.setHeader('Vary', 'Origin');

    const origin = req.get('origin');
    if (!origin) {
      // Petición sin cabecera Origin (cliente no-navegador, misma pestaña
      // navegando directo, etc.): no hay nada que negociar.
      return next();
    }

    if (!allowlist.has(origin)) {
      const err = new Error('Origin not allowed');
      err.status = 403;
      return next(err);
    }

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS);
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
      res.setHeader('Access-Control-Max-Age', PREFLIGHT_MAX_AGE_SECONDS);
      return res.status(204).end();
    }

    next();
  };
}

function parseAllowlist(raw) {
  return new Set(
    (raw || '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
}

module.exports = { createCorsMiddleware, parseAllowlist };
