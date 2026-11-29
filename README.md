# MediControl

Sistema de gestión de consultorios médicos. **Proyecto académico** desarrollado
para la Unidad 2 de Aplicaciones Web (Universidad Politécnica Salesiana).

> ⚠️ **Alcance académico.** Esta versión (V1.0, Fase 7) utiliza exclusivamente
> datos ficticios y **no está autorizada para uso clínico real**. No implementa
> historias clínicas, recetas, signos vitales ni facturación. Aunque ya
> incluye autenticación y RBAC reales, **no está pensada para exponerse en
> una red pública** sin una revisión de seguridad adicional (HTTPS real,
> rotación de secretos, almacén de sesiones multi-instancia, etc. — ver
> [Riesgos y limitaciones pendientes](#funcionalidades-pendientes)).

## Objetivo

Permitir que consultorios médicos administren pacientes y agenden citas. La
arquitectura está pensada para escalar desde un médico independiente hasta
clínicas con varios profesionales (médico, secretaria, enfermera), adaptando
funciones según el personal disponible en fases futuras.

## Alcance por fase

**Fase 2** entregó la base de datos y el esqueleto del backend: esquema
SQLite (consultorios, usuarios, membresías, pacientes, citas), conexión
reutilizable, servidor Express con `/api/health` y manejo centralizado de
errores.

**Fase 3** añadió el primer módulo funcional completo: **registro y gestión
de pacientes** (`POST/GET/PATCH/DELETE /api/patients`), con validación Zod,
aislamiento por consultorio mediante un contexto DEMO explícito, y sus
pruebas automatizadas.

**Fase 4** añadió el segundo módulo funcional: **agendamiento y gestión de
citas médicas** (`POST/GET/PATCH/DELETE /api/appointments`), con
prevención transaccional de solapamientos, una máquina de estados para las
transiciones de la cita, y cancelación lógica (sin borrado físico).

**Fase 5** (esta entrega) añade **autenticación con sesiones HTTP y permisos
RBAC reales**: login/logout/`me` (`/api/auth/*`), selección de consultorio
para usuarios con varias membresías, una matriz de permisos por rol,
restricciones por recurso (un médico solo gestiona sus propias citas, salvo
que también tenga rol `secretary`), protección CSRF, límite de intentos de
login, y una corrección de un bug de Fase 4 (reprogramar una cita hacia el
pasado ahora se rechaza igual que crearla en el pasado). El contexto DEMO de
las fases anteriores sigue existiendo, pero ahora exclusivamente como
mecanismo de inyección de contexto para pruebas automatizadas — ver
[Seguridad, sesiones y modo DEMO](#seguridad-sesiones-y-modo-demo).

**Fase 6** añadió **notificaciones en tiempo real mediante Server-Sent
Events**: `GET /api/appointments/events` emite
`appointment.created`/`updated`/`cancelled`/`completed` justo después de
que cada operación exitosa se confirma en SQLite, respetando el mismo
aislamiento por consultorio y por médico que ya tenía la API REST, con
revalidación periódica de la sesión (detecta logout, expiración, cambio de
consultorio o pérdida de membresía mientras la conexión sigue abierta) y
un broker en memoria reemplazable (ver
[Notificaciones en tiempo real (SSE)](#notificaciones-en-tiempo-real-sse)).

**Fase 7** (esta entrega) añade el **frontend**: una interfaz en React 19 +
Vite (carpeta `frontend/`) que consume el backend existente sin
modificarlo salvo dos integraciones mínimas y justificadas — ver
[Frontend (React + Vite)](#frontend-react--vite). Incluye login, dashboard
con indicadores reales, gestión de pacientes y citas con los mismos
controles RBAC del backend, selector de consultorio, y un cliente SSE que
refresca la interfaz en vivo.

**No incluye todavía:** zona horaria por consultorio, ni endpoints de
administración de usuarios/consultorio (aunque los permisos
`users:manage`/`clinic:configure` ya existen en la matriz) — ver
[Funcionalidades pendientes](#funcionalidades-pendientes).

**Unidad 4, Fase 1** (esta entrega) prepara, sin implementarlo todavía,
el camino hacia MongoDB Atlas: una variable `DB_DRIVER` que elige el
motor de persistencia (`sqlite`, el único funcional por ahora) y una
interfaz de persistencia con su adaptador SQLite — ver
[Motor de persistencia (DB_DRIVER)](#motor-de-persistencia-db_driver).
SQLite sigue siendo el motor real; nada de este backend cambió de
comportamiento.

## Tecnologías

- Node.js 24.19.0 / npm 11.17.0
- Express 5.3.0
- better-sqlite3 13.0.3
- dotenv 18.0.9
- Zod 4.6.7 — validación de entrada de pacientes, citas y autenticación
- bcryptjs 3.0.3 — hash de contraseñas
- express-session 1.19.0 — sesiones HTTP, con un almacén propio sobre SQLite
  (`SqliteSessionStore`, ver [Sesiones HTTP](#sesiones-http)); no se añadió
  ninguna dependencia nueva para esta fase
- swagger-jsdoc 6.3.0 + @scalar/express-api-reference 0.10.34 —
  documentación interactiva de la API (OpenAPI 3.0.3 generado desde
  anotaciones + interfaz Scalar), solo fuera de producción — ver
  [Documentación interactiva (Scalar)](#documentación-interactiva-scalar)
- Node.js Test Runner (`node:test`) + Supertest + @apidevtools/swagger-parser
  (validación del documento OpenAPI en pruebas) para pruebas HTTP

**Frontend** (`frontend/`, Fase 7):

- React 19 + Vite 8 (`@vitejs/plugin-react`)
- React Router 7
- lucide-react — iconos
- Fetch API nativa (sin cliente HTTP de terceros)
- Vitest + Testing Library (`@testing-library/react`, `/user-event`,
  `/jest-dom`) + jsdom — pruebas de componentes
- Sin Next.js, sin CSS-in-JS, sin gestor de estado global de terceros: CSS
  plano (`src/styles/global.css`) y Context API de React

## Estructura del proyecto

Backend:

```
MediControl/
├── src/
│   ├── app.js                       # Configuración de Express (DI de la conexión SQLite)
│   ├── server.js                    # Arranque del servidor, señales, cierre limpio
│   ├── config/
│   │   └── env.js                   # Variables de entorno + reglas del modo DEMO
│   ├── db/
│   │   ├── database.js              # Conexión SQLite reutilizable (WAL, FKs, busy_timeout)
│   │   └── schema.js                # DDL: tablas, índices, triggers de integridad
│   ├── middlewares/
│   │   ├── errorHandler.js          # 404 y manejador de errores centralizado
│   │   ├── demoContext.js           # Inyección de contexto para pruebas/demo (NO es auth real)
│   │   ├── requireAuth.js           # Exige sesión autenticada (401)
│   │   ├── clinicContext.js         # Resuelve clinic_id/roles desde la sesión (403), revalida por request
│   │   ├── requirePermission.js     # Matriz de permisos RBAC centralizada (403)
│   │   ├── csrf.js                  # Protección CSRF (synchronizer token)
│   │   └── sqliteSessionStore.js    # Almacén de sesiones persistente sobre SQLite
│   └── modules/
│       ├── auth/
│       │   ├── auth.routes.js          # /api/auth/login, /logout, /me, /clinic
│       │   ├── auth.controller.js      # Parseo de request / construcción de response
│       │   ├── auth.service.js         # Login, rate limiting, selección de consultorio
│       │   ├── auth.repository.js      # SQL parametrizado (users, clinic_memberships)
│       │   └── auth.schema.js          # Validaciones Zod
│       ├── patients/
│       │   ├── patients.routes.js      # Endpoints HTTP
│       │   ├── patients.controller.js  # Parseo de request / construcción de response
│       │   ├── patients.service.js     # Reglas de negocio (404/409/422)
│       │   ├── patients.repository.js  # SQL parametrizado
│       │   └── patients.schema.js      # Validaciones Zod
│       └── appointments/
│           ├── appointments.routes.js      # Endpoints HTTP (incluye GET /events)
│           ├── appointments.controller.js  # Parseo de request / construcción de response
│           ├── appointments.service.js     # Transacciones, solapamientos, transiciones, alcance por médico, publica eventos
│           ├── appointments.repository.js  # SQL parametrizado
│           ├── appointments.schema.js      # Validaciones Zod
│           └── appointments.events.js      # Handler SSE: auth, revalidación periódica, heartbeat, limpieza
│   ├── events/
│   │   └── appointmentBroker.js     # Pub/sub en memoria por clinic_id (reemplazable)
│   └── docs/
│       ├── openapiSpec.js           # Construye (y memoiza) el documento OpenAPI con swagger-jsdoc
│       ├── scalarReference.js       # Wrapper de import() perezoso para el paquete ESM-only de Scalar
│       ├── docs.routes.js           # GET /docs y /openapi.json (montadas solo fuera de producción)
│       └── openapi/                 # Solo anotaciones @openapi (sin lógica): health.js, auth.js, patients.js, appointments.js
├── public/                          # Recursos estáticos (sin UI todavía en esta fase)
├── scripts/
│   └── seedDemoUsers.js             # Crea usuarios ficticios locales (ver "Usuarios ficticios")
├── tests/
│   ├── helpers/
│   │   ├── authSeed.js              # Helpers de siembra compartidos por auth/rbac/events
│   │   └── sse.js                   # Cliente SSE mínimo para pruebas (sobre http nativo)
│   ├── app.test.js                  # /api/health y 404
│   ├── database.test.js             # Esquema, restricciones y triggers
│   ├── patients.test.js             # CRUD, validaciones, aislamiento y contexto DEMO
│   ├── appointments.test.js         # CRUD, solapamientos, transiciones, aislamiento
│   ├── auth.test.js                 # Login/logout/me, sesiones, CSRF, rate limiting
│   ├── rbac.test.js                 # Permisos por rol, alcance por médico, consultorios
│   ├── appointments.events.test.js  # SSE: auth, aislamiento, revalidación, limpieza, concurrencia
│   └── docs.test.js                 # Documento OpenAPI válido + GET /docs y /openapi.json
├── data/                            # Base de datos SQLite (ignorada por git)
├── .env.example
└── package.json
```

`src/modules/auth/` ya no es un directorio reservado (se implementó en la
Fase 5); no quedan directorios reservados vacíos en esta fase.

Frontend (Fase 7) — ver detalle completo en
[Frontend (React + Vite)](#frontend-react--vite):

```
frontend/
├── index.html
├── vite.config.js                   # Proxy /api -> http://localhost:3000, config de Vitest
├── src/
│   ├── main.jsx
│   ├── app/
│   │   ├── App.jsx                  # Providers (Auth, Notifications) + Router
│   │   └── router.jsx               # Rutas de la aplicación
│   ├── pages/                       # LoginPage, DashboardPage, PatientsPage, AppointmentsPage, NotFoundPage
│   ├── components/
│   │   ├── layout/                  # AppLayout, Sidebar, Header, ClinicPicker
│   │   ├── ui/                      # Button, Modal, ConfirmDialog, Pagination, StatusBadge, Spinner, EmptyState, ToastStack
│   │   └── forms/                   # Field, PatientForm, AppointmentForm
│   ├── features/
│   │   ├── auth/                    # AuthContext (sesión, roles, permisos espejo)
│   │   ├── patients/                # patientsApi.js
│   │   ├── appointments/            # appointmentsApi.js, useDoctors.js
│   │   └── notifications/           # useAppointmentEvents.js (SSE), NotificationsContext
│   ├── services/apiClient.js        # fetch centralizado, CSRF, manejo de errores
│   ├── utils/formatDate.js
│   ├── styles/global.css
│   └── test/                        # setup.js, mockApi.js, testUtils.jsx, fakeEventSource.js
└── package.json
```

## Instalación

```bash
# Backend (raíz del proyecto)
npm install
cp .env.example .env

# Frontend (React, Fase 7)
cd frontend
npm install

# Frontend Vue (Unidad 3, Fase 1 — ver frontend-vue/README.md)
cd ../frontend-vue
npm install
```

## Ejecución

MediControl corre como dos procesos independientes en desarrollo: el
backend Express (API + SSE) y el frontend Vite (solo interfaz, sin lógica
de servidor). Necesitas **dos terminales**:

```bash
# Terminal 1 — backend, desde la raíz del proyecto
npm start      # producción: node src/server.js
npm run dev    # desarrollo: node --watch src/server.js (recarga automática)
```

```bash
# Terminal 2 — frontend, desde frontend/
cd frontend
npm run dev    # http://localhost:5173, con proxy /api -> http://localhost:3000
```

Abre `http://localhost:5173` (no 3000): ahí vive la interfaz, y el proxy
de Vite reenvía `/api/*` al backend conservando cookies y protección CSRF
— ver [Configuración de Vite y el proxy /api](#configuración-de-vite-y-el-proxy-api).

Para una build de producción del frontend:

```bash
cd frontend
npm run build    # genera frontend/dist
npm run preview  # sirve esa build localmente para verificarla
```

Esta fase no despliega esa build detrás del propio Express (serviría como
una integración adicional no solicitada); documentado como limitación.

### Frontend Vue (`frontend-vue/`, Unidad 3 — Fase 3)

Además del frontend React (Fase 7) existe un segundo frontend académico,
construido con Vue 3 + Vite + Pinia, para la actividad de la Unidad 3. Vive
en `frontend-vue/`, es independiente del frontend React (no lo modifica ni
reutiliza su código) y consume el mismo backend Express — autenticación
real, CRUD completo de pacientes/citas, dashboard con datos reales, SSE,
RBAC, multiconsultorio, y ahora también **PWA instalable** (manifest,
Service Worker, experiencia offline limitada y segura — nunca se cachean
datos de pacientes/citas ni respuestas de `/api`):

```bash
# Terminal 3 (opcional) — frontend Vue, desde frontend-vue/
cd frontend-vue
npm run dev      # http://localhost:5174, con proxy /api -> http://localhost:3000
npm run build && npm run preview  # build real + PWA, en http://localhost:4174
```

Arquitectura de componentes, vistas, estado compartido (Pinia), consumo de
la API real, PWA/offline y pruebas están documentados en
`frontend-vue/README.md`.

> Igual que con el frontend React, backend y frontend Vue comparten la
> misma cookie de sesión (`medicontrol.sid`) sin distinguir origen: evita
> tener sesiones activas simultáneas en `:5173` y `:5174` del mismo
> navegador al probar.

El servidor escucha en `PORT` (por defecto `3000`) y muestra en consola la
URL local, por ejemplo `http://localhost:3000`.

Al arrancar, `src/server.js`:

1. Carga variables de entorno con `dotenv`.
2. Obtiene la conexión SQLite (`src/db/database.js`), creando `data/` y
   `medicontrol.db` si no existen, y aplicando el esquema (`CREATE TABLE IF
   NOT EXISTS`).
3. Inicia Express (`createApp({ db })`), inyectando esa misma conexión.
4. Registra manejadores de `SIGINT`/`SIGTERM` para cerrar el servidor HTTP y
   la conexión SQLite antes de salir.

> Nota de plataforma: en Windows, `SIGINT`/`SIGTERM` enviados mediante
> `Ctrl+C` en una consola interactiva son interceptados correctamente por
> Node.js. Herramientas que terminan el proceso de forma forzada (p. ej.
> `Stop-Process` sin manejo de señales) pueden omitir el cierre ordenado;
> esto es una limitación del sistema operativo, no del código.

### Variables de entorno (`.env.example`)

```
PORT=3000
NODE_ENV=development
DATABASE_PATH=./data/medicontrol.db
DEMO_MODE=true
SESSION_SECRET=replace-this-with-a-random-64-char-hex-string
SESSION_TTL_MS=1800000
DEMO_USERS_PASSWORD=
```

No contiene secretos reales. `SESSION_SECRET` es **obligatoria en
producción** (el servidor falla al arrancar si falta, ver `src/config/env.js`)
y debe generarse con algo como:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

`DEMO_USERS_PASSWORD` solo la usa `npm run seed:demo` (ver
[Usuarios ficticios de demostración](#usuarios-ficticios-de-demostración));
déjala vacía si no vas a sembrar usuarios de prueba.

## Base de datos

- Motor: SQLite vía `better-sqlite3`.
- `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL`, `busy_timeout` de
  5000 ms.
- Ruta configurable mediante `DATABASE_PATH`; `src/db/database.js` reutiliza
  conexiones por ruta resuelta y permite bases de datos aisladas (por
  ejemplo, archivos temporales o `:memory:`) para pruebas, sin afectar la
  base real. `src/app.js` recibe esa conexión por inyección de dependencias
  (`createApp({ db })`), que es también el mecanismo que usan las pruebas
  para trabajar con una base aislada por caso de prueba.
- Fechas y horas de citas: se almacenan como **instantes UTC en formato ISO
  8601** (`YYYY-MM-DDTHH:MM:SS.sssZ`). La zona horaria del consultorio
  (identificador IANA, p. ej. `America/Guayaquil`) se añadirá cuando se
  implemente la configuración de `CLINICS`; por ahora no se asume que todos
  los consultorios comparten zona horaria.

### Modelo de datos (`src/db/schema.js`)

| Tabla | Propósito | Restricciones clave |
|---|---|---|
| `clinics` | Consultorios/clínicas | nombre no vacío |
| `users` | Personas que acceden al sistema | email único y normalizado en minúsculas, `active` booleano |
| `clinic_memberships` | Relación N:N usuario↔consultorio con rol | `role IN ('admin','doctor','secretary','nurse')`; único por `(clinic_id, user_id, role)` → un usuario puede tener varios roles |
| `patients` | Pacientes de un consultorio | `clinic_id` obligatorio, nombre/apellido no vacíos |
| `appointments` | Citas médicas | `status IN ('scheduled','confirmed','completed','cancelled')`; `CHECK (ends_at > starts_at)` |

Índices: por `clinic_id` en pacientes/citas/membresías, por `doctor_id` y
`patient_id` en citas, y un índice parcial
`(doctor_id, starts_at, ends_at) WHERE status IN ('scheduled','confirmed')`
pensado para acelerar la futura detección de solapamientos.

### Integridad entre tablas

Una clave foránea `doctor_id → users(id)` no garantiza que ese usuario
pertenezca al consultorio de la cita ni que tenga el rol `doctor` (SQLite no
permite subconsultas dentro de un `CHECK`). Por eso se añaden **triggers**
`BEFORE INSERT/UPDATE` sobre `appointments` que:

1. Verifican que el `patient_id` pertenezca al mismo `clinic_id` de la cita.
2. Verifican que exista una fila en `clinic_memberships` con
   `clinic_id = appointments.clinic_id`, `user_id = appointments.doctor_id`
   y `role = 'doctor'`.

Si alguna condición falla, el trigger aborta la transacción con
`RAISE(ABORT, ...)`.

**Cambio de Fase 3:** `appointments.patient_id` pasó de `ON DELETE CASCADE`
a `ON DELETE RESTRICT`. Con `CASCADE`, borrar un paciente borraba en
silencio sus citas; el módulo de pacientes exige impedir ese borrado
mientras existan citas asociadas (`409 Conflict`), así que ahora la base de
datos lo rechaza también como segunda barrera (igual que ya ocurría con
`doctor_id`). Como el esquema usa `CREATE TABLE IF NOT EXISTS`, un archivo
`.db` creado con el esquema de Fase 2 conserva el `CASCADE` original; al ser
datos ficticios sin sistema de migraciones todavía, basta con borrar ese
archivo local para que se recree con la restricción nueva.

### Funcionalidades pendientes

- Endpoints de administración de usuarios/consultorio (`users:manage`,
  `clinic:configure` ya existen como permisos en la matriz, pero ningún
  endpoint los usa todavía — solo se alcanzan mediante `npm run seed:demo`
  o inserciones SQL directas).
- Asignación verificable de enfermería: `nurse` no tiene ningún permiso
  sobre pacientes/citas en esta fase porque el modelo de datos no
  registra todavía "qué agenda/pacientes puede ver esta enfermera"; se
  deniega en vez de inventar un acceso (ver Fase 5, sección 7). Cuando
  exista esa relación, podrá limitarse por recurso igual que ya se hace
  con `doctor_id` en `appointments.service.js`.
- El limitador de intentos de login (`LoginRateLimiter`) vive en memoria de
  un solo proceso: no protege entre réplicas de la aplicación ni sobrevive
  un reinicio. Para un despliegue multi-instancia necesitaría moverse a un
  almacén compartido.
- Zona horaria por consultorio (columna IANA en `clinics`); por ahora todas
  las fechas de citas se normalizan a UTC sin convertir a hora local.
- Los filtros `from`/`to` de `GET /api/appointments` exigen una fecha-hora
  ISO 8601 completa con zona horaria; no admiten todavía un formato corto
  `YYYY-MM-DD`.
- No hay una tarea de limpieza periódica de sesiones vencidas en la tabla
  `sessions` (se borran de forma perezosa, al leer una sesión vencida —
  ver `SqliteSessionStore.clearExpired`, que existe pero no se programa
  automáticamente).
- El broker de eventos SSE (`AppointmentBroker`) es **en memoria y de un
  solo proceso** (ver
  [Notificaciones en tiempo real (SSE)](#notificaciones-en-tiempo-real-sse)):
  no comparte eventos entre varias instancias de la aplicación, no
  persiste eventos (sin "replay" para quien se conecta después de un
  cambio) y no sustituye una cola de mensajes. Apto para esta fase
  académica (una sola instancia de Node), no para producción con
  escalado horizontal sin un mecanismo externo de distribución
  (p. ej. Redis pub/sub), que queda fuera de alcance aquí.
- El límite de conexiones SSE concurrentes por usuario (3 por defecto) es
  un valor fijo del prototipo, no configurable todavía por variable de
  entorno.
- **Frontend (Fase 7):** el build de producción (`frontend/dist`) no se
  sirve todavía desde el propio Express — hoy son dos procesos separados
  en desarrollo (Vite + backend); empaquetarlos detrás de un solo origen
  en producción queda pendiente. La verificación de diseño responsivo en
  375/768/1440px se hizo por revisión del CSS, no con un navegador real
  (ver [Frontend (React + Vite)](#frontend-react--vite)). No hay pruebas
  end-to-end en un navegador real (Playwright/Cypress) — las pruebas de
  frontend son de componentes (Vitest + Testing Library + jsdom), con la
  API siempre mockeada. La vista "por día" de la agenda no soporta
  arrastrar/soltar ni una vista semanal/mensual.
- **Documentación (Scalar/OpenAPI):** `swagger-jsdoc@6.3.0` arrastra
  advertencias moderadas de `npm audit` en dependencias transitivas
  (`glob`, `minimatch`) por una versión antigua de `glob`. El arreglo
  automático (`npm audit fix --force`) degradaría `swagger-jsdoc` a una
  versión anterior ("breaking change" según el propio `npm audit`), así
  que no se aplicó sin que el usuario lo pida explícitamente. El riesgo
  real aquí es bajo: el patrón glob que usa `src/docs/openapiSpec.js` es
  fijo (`src/docs/openapi/*.js`), nunca proviene de una entrada del
  usuario ni de una petición HTTP. `/api/docs` y `/api/openapi.json` son
  además de solo lectura e informativos (no modifican nada, no aceptan
  parámetros), y quedan apagados en producción — ver
  [Documentación interactiva (Scalar)](#documentación-interactiva-scalar).
- Historias clínicas, diagnósticos, recetas, signos vitales, facturación e
  inventario (fuera de alcance del producto académico actual).
- **MongoDB (Unidad 4, Fase 2):** el adaptador Mongo, sus índices, sus
  transacciones y el mecanismo de bloqueo por médico para prevenir
  solapamientos concurrentes no existen todavía — ver
  [Motor de persistencia (DB_DRIVER)](#motor-de-persistencia-db_driver) y
  `src/db/persistence/README.md`. Hoy, definir `DB_DRIVER=mongo` hace que
  el servidor falle al iniciar en vez de intentarlo.

## Motor de persistencia (DB_DRIVER)

Dos motores reales, elegidos por variable de entorno (ver `.env.example`):

| Valor | Efecto |
|---|---|
| *(sin definir)* o `sqlite` | Motor por defecto. `better-sqlite3`, sin cambios de comportamiento respecto a fases anteriores. |
| `mongo` | MongoDB, con transacciones multidocumento, bloqueo por médico para prevenir solapamientos concurrentes, e índices (ver `MONGODB_URI`/`MONGODB_DB_NAME`). Exige una conexión real y disponible — nunca cae a SQLite en silencio. |
| cualquier otro valor | Falla al iniciar con un error de configuración (`Unknown DB_DRIVER`). |

Los tres servicios de negocio (`auth`/`patients`/`appointments`) llaman a
`persistence.*` (`src/db/persistence/`), nunca a SQL ni al driver de
Mongo directamente — el mismo código de negocio corre con cualquiera de
los dos motores. El porqué técnico completo (namespaces, cómo se
preserva la prevención de solapamientos bajo concurrencia real, por qué
las citas no comparten un callback genérico entre motores, cómo se
asignan los ids numéricos en Mongo) está en
`src/db/persistence/README.md`, no repetido aquí.

**Variables para `DB_DRIVER=mongo`:**

```
MONGODB_URI=mongodb://localhost:27017/?replicaSet=rs0
MONGODB_DB_NAME=medicontrol
```

Un servidor Mongo **standalone no admite transacciones** — se necesita
un replica set (basta uno de un solo nodo para desarrollo/pruebas).

Comandos: `npm run dev` / `npm start` arrancan con `DB_DRIVER=sqlite`
salvo que se defina otra cosa en `.env`; `npm test` corre la suite
SQLite de siempre (no necesita red ni Mongo); `npm run test:mongo` corre
la suite de Mongo contra un servidor real y efímero
(`mongodb-memory-server`, replica set de un nodo) — ver
`src/db/persistence/README.md`, sección "Cómo correr tests:mongo", para
el procedimiento y qué hacer si el binario no puede descargarse.

**Limitaciones conocidas:** el modo DEMO (`demoMode`) solo funciona con
`DB_DRIVER=sqlite` (falla al iniciar con un mensaje claro si se combina
con `mongo` — el modo DEMO es una comodidad de pruebas/desarrollo que
nunca necesitó generalizarse); el broker de eventos SSE sigue siendo en
memoria y de un solo proceso con cualquiera de los dos motores (sin
Redis todavía — fuera de alcance de esta fase); CORS y cookies
cross-origin no cambiaron (eso es la Fase 3, junto con el despliegue a
Netlify/Railway/Atlas).

## Endpoints disponibles

### `GET /api/health`

Respuesta `200 OK`:

```json
{ "status": "ok", "application": "MediControl", "version": "1.0.0" }
```

### Autenticación (`/api/auth`)

Ver [Autenticación, sesiones y RBAC](#autenticación-sesiones-y-rbac) para
el detalle completo. Resumen de endpoints:

| Método y ruta | Requiere sesión | Requiere CSRF | Descripción |
|---|---|---|---|
| `POST /api/auth/login` | No | No | Inicia sesión, regenera el id de sesión, devuelve `csrfToken` |
| `POST /api/auth/logout` | Sí | Sí | Destruye la sesión |
| `GET /api/auth/me` | Sí | No | Perfil autenticado + consultorios/roles |
| `POST /api/auth/clinic` | Sí | Sí | Selecciona el consultorio activo entre los autorizados |

### Módulo de pacientes (`/api/patients`)

Todas las rutas de pacientes requieren una sesión autenticada
(`requireAuth`) con un consultorio activo válido (`clinicContext`, que
resuelve `clinic_id` **en el servidor**, nunca del cliente) y el permiso
RBAC correspondiente (`requirePermission`, ver
[Matriz de permisos](#matriz-de-permisos-rbac)). Sin sesión → `401`; con
sesión pero sin consultorio seleccionado o sin membresía en él → `403`; con
sesión y consultorio pero sin el permiso del rol → `403`.

#### `POST /api/patients` — crear paciente

```bash
curl -X POST http://localhost:3000/api/patients \
  -H "Content-Type: application/json" \
  -d '{"first_name":"Ana","last_name":"Ejemplo","phone":"0991234567","email":"ana@example.test"}'
```

`201 Created`:

```json
{
  "id": 1,
  "first_name": "Ana",
  "last_name": "Ejemplo",
  "phone": "0991234567",
  "email": "ana@example.test",
  "created_at": "2026-11-01T20:45:20.890Z"
}
```

#### `GET /api/patients` — listar / buscar / paginar

```bash
curl "http://localhost:3000/api/patients?search=ana&page=1&limit=20"
```

`200 OK`:

```json
{
  "patients": [{ "id": 1, "first_name": "Ana", "last_name": "Ejemplo", "phone": "0991234567", "email": "ana@example.test", "created_at": "2026-11-01T20:45:20.890Z" }],
  "page": 1,
  "limit": 20,
  "total": 1,
  "totalPages": 1
}
```

Solo devuelve pacientes del consultorio del contexto autorizado. `limit`
tiene un máximo de 100 por página.

#### `GET /api/patients/:id` — consultar uno

`200 OK` con el paciente, o `404` si no existe **o pertenece a otro
consultorio** (se responde el mismo mensaje en ambos casos para no revelar
la existencia de datos ajenos).

#### `PATCH /api/patients/:id` — actualizar

```bash
curl -X PATCH http://localhost:3000/api/patients/1 \
  -H "Content-Type: application/json" \
  -d '{"phone":"0987654321"}'
```

Acepta `first_name`, `last_name`, `phone`, `email` de forma parcial.
Rechaza `id`/`clinic_id` y cualquier campo desconocido (`400`), y un objeto
vacío `{}` (`422`, es sintácticamente válido pero no cumple la regla de
negocio "al menos un campo"). `200 OK` con el paciente actualizado.

#### `DELETE /api/patients/:id` — eliminar

`204 No Content` si se elimina. `404` si no existe en el consultorio.
`409 Conflict` si el paciente tiene citas registradas — esta versión
académica **no borra en cascada** las citas de un paciente.

### Módulo de citas (`/api/appointments`)

Mismo esquema de protección que pacientes (`requireAuth` + `clinicContext`
+ `requirePermission`). El `clinic_id` nunca se acepta del cliente;
`patient_id` y `doctor_id` se validan contra ese mismo consultorio. Además,
un usuario cuyo único rol clínico es `doctor` (sin `secretary`) solo puede
crear/ver/reprogramar/cancelar **sus propias** citas (`doctor_id` igual al
usuario autenticado) — ver
[Alcance por recurso: citas propias del médico](#alcance-por-recurso-citas-propias-del-médico).

Desde la Fase 6, `GET /api/appointments/events` (en el mismo router) abre
un canal de notificaciones en tiempo real — ver
[Notificaciones en tiempo real (SSE)](#notificaciones-en-tiempo-real-sse).

#### `GET /api/appointments/doctors` — médicos autorizados (Fase 7)

```bash
curl -b cookies.txt http://localhost:3000/api/appointments/doctors
```

```json
{ "doctors": [{ "id": 1, "name": "Dra. Ana Pérez" }] }
```

Requiere `appointments:read`, igual que listar la agenda. Se agregó en
esta fase porque el formulario de "nueva cita" del frontend necesita un
selector de médico autorizado y no existía ningún endpoint para listarlos
— es la única consulta de solo lectura que se añadió al backend para la
Fase 7 (ver [Frontend (React + Vite)](#frontend-react--vite)); no expone
nada que un usuario con ese permiso no pudiera ya inferir creando o
listando citas.

#### `POST /api/appointments` — crear cita

```bash
curl -X POST http://localhost:3000/api/appointments \
  -H "Content-Type: application/json" \
  -d '{"patient_id":1,"doctor_id":1,"starts_at":"2030-01-10T14:00:00Z","ends_at":"2030-01-10T14:30:00Z"}'
```

`201 Created`:

```json
{
  "id": 1,
  "patient_id": 1,
  "doctor_id": 1,
  "starts_at": "2030-01-10T14:00:00.000Z",
  "ends_at": "2030-01-10T14:30:00.000Z",
  "status": "scheduled",
  "created_at": "2026-11-01T21:05:49.804Z"
}
```

Antes de crear la cita se comprueba, en este orden:

1. `starts_at`/`ends_at` son ISO 8601 con zona horaria explícita (`Z` o
   `±HH:MM`) y `ends_at > starts_at` — si no, `400`. Se normalizan siempre a
   UTC en formato `YYYY-MM-DDTHH:MM:SS.sssZ`.
2. `patient_id` referencia un paciente que existe **en este consultorio**
   — si no, `422`.
3. `doctor_id` referencia un usuario **activo**, con membresía de rol
   `doctor` **en este consultorio** — si no, `422`. Ni "médico de otro
   consultorio" ni "usuario sin rol doctor" bastan para pasar esta
   comprobación.
4. Si quien llama es un médico "puro" (sin `secretary`), `doctor_id` debe
   ser igual a su propio id — si no, `403` (no puede crear citas para
   otro médico).
5. `starts_at` no puede ser anterior al instante actual (fuente de tiempo
   inyectable, ver [Pruebas](#pruebas)) — si no, `422`.
6. El médico no puede tener ya otra cita `scheduled`/`confirmed` que se
   solape con el nuevo horario — si no, `409` (ver
   [Prevención de solapamientos](#prevención-de-solapamientos)).

#### `GET /api/appointments` — listar / filtrar / paginar

```bash
curl "http://localhost:3000/api/appointments?doctor_id=1&status=scheduled&from=2030-01-01T00:00:00Z&to=2030-01-31T23:59:59Z&page=1&limit=20"
```

Filtros soportados (todos opcionales y combinables): `doctor_id`,
`patient_id`, `status` (`scheduled`/`confirmed`/`completed`/`cancelled`),
`from`/`to` (rango sobre `starts_at`, ISO 8601 con zona horaria). `limit`
máximo 100.

`200 OK`:

```json
{
  "appointments": [{ "id": 1, "patient_id": 1, "doctor_id": 1, "starts_at": "2030-01-10T14:00:00.000Z", "ends_at": "2030-01-10T14:30:00.000Z", "status": "scheduled", "created_at": "2026-11-01T21:05:49.804Z" }],
  "page": 1,
  "limit": 20,
  "total": 1,
  "totalPages": 1
}
```

Solo devuelve citas del consultorio autorizado.

#### `GET /api/appointments/:id` — consultar una

`200 OK` con la cita; `404` si no existe **o pertenece a otro consultorio**
(mismo mensaje en ambos casos, para no revelar su existencia); `403` si
existe y es de este consultorio pero quien llama es un médico "puro" que no
es el `doctor_id` de esa cita.

#### `PATCH /api/appointments/:id` — reprogramar / cambiar de estado

```bash
# Reprogramar horario
curl -X PATCH http://localhost:3000/api/appointments/1 \
  -H "Content-Type: application/json" \
  -d '{"starts_at":"2030-01-10T16:00:00Z","ends_at":"2030-01-10T16:30:00Z"}'

# Confirmar
curl -X PATCH http://localhost:3000/api/appointments/1 -H "Content-Type: application/json" -d '{"status":"confirmed"}'
```

Acepta `starts_at`, `ends_at`, `status` de forma parcial. Reglas (en este
orden):

- La cita debe existir en este consultorio → si no, `404`.
- Si quien llama es un médico "puro" y no es el `doctor_id` de esa cita →
  `403`.
- Objeto vacío `{}` → `422` (igual que en pacientes: sintaxis válida, regla
  de negocio "al menos un campo" incumplida).
- Campos desconocidos o `id`/`clinic_id`/`patient_id`/`doctor_id` → `400`
  (no se pueden reasignar el paciente o el médico de una cita ya creada en
  esta fase).
- Si la cita está `completed` o `cancelled`, **cualquier** modificación se
  rechaza con `409` (son estados terminales).
- Un cambio de `status` debe ser una transición válida (ver
  [Transiciones de estado](#transiciones-de-estado)) → `409` si no lo es.
- Si solo se envía `starts_at` o solo `ends_at`, se valida el **intervalo
  completo resultante** (combinando con el valor existente del otro
  campo), no solo el campo recibido → `422` si `ends_at <= starts_at`.
- Si el horario cambia, el nuevo `starts_at` tampoco puede quedar en el
  pasado → `422` (corrección de un bug de Fase 4: antes solo se validaba
  al crear, no al reprogramar). Un cambio que solo toca `status` (p. ej.
  confirmar o cancelar una cita cuya hora ya pasó con el tiempo) no se
  bloquea por esto.
- Si cambia el horario, se vuelve a comprobar el solapamiento (excluyendo
  la propia cita) → `409` si choca con otra cita activa del mismo médico.

`200 OK` con la cita actualizada.

#### `DELETE /api/appointments/:id` — cancelar (cancelación lógica)

`DELETE` **no borra la fila**: cambia su `status` a `cancelled`. Una cita
cancelada deja de bloquear el horario del médico, pero sigue siendo
consultable por `GET /api/appointments/:id` (con `status: "cancelled"`).

- `204 No Content` si la cita estaba `scheduled` o `confirmed` y queda
  `cancelled`.
- `204 No Content` también si ya estaba `cancelled` — **la operación es
  idempotente**: cancelar dos veces no es un error, la segunda llamada no
  cambia nada y responde igual.
- `409 Conflict` si la cita está `completed` (no se puede cancelar una cita
  ya completada).
- `404` si no existe en el consultorio autorizado.
- `403` si existe y es de este consultorio pero quien llama es un médico
  "puro" que no es el `doctor_id` de esa cita.

### Transiciones de estado

```
scheduled ──▶ confirmed ──▶ completed
    │              │
    └────────▶ cancelled ◀──┘
```

| Desde \ Hacia | confirmed | cancelled | completed |
|---|---|---|---|
| `scheduled` | ✅ | ✅ | ❌ |
| `confirmed` | — | ✅ | ✅ |
| `completed` | ❌ (terminal) | ❌ (terminal) | — |
| `cancelled` | ❌ (terminal) | — | ❌ (terminal) |

Cualquier transición fuera de esta tabla (incluida "volver atrás", p. ej.
`confirmed → scheduled`, o cualquier cambio desde `completed`/`cancelled`)
responde `409 Conflict`. La tabla vive en
`appointments.service.js` (`TRANSITIONS`).

### Prevención de solapamientos

Un médico no puede tener dos citas **activas** (`scheduled` o `confirmed`)
que se superpongan en el mismo consultorio. Las citas `completed` o
`cancelled` nunca bloquean horario.

Condición de solapamiento (se usa tanto al crear como al reprogramar):

```
nueva_inicio < existente_fin  AND  nueva_fin > existente_inicio
```

Ejemplo: con una cita existente de `14:00` a `14:30`, una nueva de `14:15`
a `14:45` solapa (`409`); una nueva de `14:30` a `15:00` **no** solapa
(horarios consecutivos, se permite).

La comprobación y la inserción/actualización ocurren dentro de una misma
transacción SQLite iniciada con `BEGIN IMMEDIATE`
(`db.transaction(fn).immediate()` de better-sqlite3): eso adquiere el
bloqueo de escritura *antes* de leer, de modo que ninguna otra conexión
pueda insertar una cita en el hueco entre la comprobación de
disponibilidad y la escritura ("check-then-act"). `busy_timeout` (ver
[Base de datos](#base-de-datos)) hace que una segunda conexión que choque
con ese bloqueo espere en vez de fallar inmediatamente.

## Notificaciones en tiempo real (SSE)

### `GET /api/appointments/events`

Canal de notificaciones push mediante **Server-Sent Events** (no WebSockets:
SSE basta para este caso — un flujo unidireccional servidor→cliente — y lo
soporta Express de forma nativa, sin dependencias nuevas). Pasa por la
misma cadena de protección que el resto de `/api/appointments`
(`requireAuth` + `clinicContext` o el contexto DEMO, más
`requirePermission('appointments:read')` a nivel de ruta): sin sesión →
`401`; sin consultorio autorizado o sin ese permiso → `403`.

```bash
curl -N -b cookies.txt http://localhost:3000/api/appointments/events
```

Cabeceras de la respuesta:

```
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

(`X-Accel-Buffering: no` evita que un proxy inverso tipo nginx almacene en
búfer la respuesta en vez de transmitirla de inmediato; no hace falta en
desarrollo directo contra Express, pero no sobra tenerla.)

Al conectar, el servidor escribe un comentario SSE de confirmación (una
línea que empieza con `:`, que el cliente ignora como dato) sin ninguna
información sensible:

```
: connected

```

### Formato de los eventos

```
event: appointment.created
data: {"appointment_id":1,"patient_id":1,"doctor_id":1,"status":"scheduled","occurred_at":"2026-11-01T21:45:37.771Z"}

```

Cada mensaje: una línea `event: <tipo>`, una línea `data: <JSON>`, y una
línea vacía como separador (formato SSE estándar). Tipos de evento,
exactamente los cuatro que pide el enunciado académico:

| Evento | Cuándo se emite |
|---|---|
| `appointment.created` | `POST /api/appointments` exitoso |
| `appointment.updated` | `PATCH` exitoso que cambia el horario, o que confirma (`scheduled→confirmed`), sin terminar la cita |
| `appointment.completed` | `PATCH` exitoso con `status: "completed"` |
| `appointment.cancelled` | `PATCH` con `status: "cancelled"`, o `DELETE /api/appointments/:id` (cancelación lógica) exitosos |

El payload (`appointments.service.js`, función `publishAppointmentEvent`)
es deliberadamente mínimo: `appointment_id`, `patient_id`, `doctor_id`,
`status`, `occurred_at`. **Nunca** incluye nombre/correo del paciente,
diagnósticos, historias clínicas, recetas, contraseñas ni tokens — si el
frontend necesita más detalle, debe pedirlo después por la API REST, que
vuelve a aplicar sus propios controles RBAC (`GET /api/patients/:id`,
`GET /api/appointments/:id`).

### Reglas de publicación

- Solo se publica **después** de que la transacción SQLite ya confirmó el
  cambio (`db.transaction(fn).immediate()` ya retornó) — nunca dentro de
  la transacción, nunca si la operación lanza un error. Una validación
  rechazada (`400`/`403`/`404`/`409`/`422`) no genera ningún evento.
- Una operación idempotente sin cambio real tampoco publica nada: cancelar
  una cita ya `cancelled` por segunda vez no emite un segundo
  `appointment.cancelled`; un `PATCH` cuyo único campo coincide con el
  valor que ya tenía la cita (sin reprogramar) tampoco publica nada.

### Autorización también al distribuir, no solo al conectar

Reutiliza la [matriz de permisos RBAC](#matriz-de-permisos-rbac) y el
mismo [alcance por recurso](#alcance-por-recurso-citas-propias-del-médico)
que ya tenía la API REST — no es un mecanismo de autorización nuevo:

- **`secretary`** (y por lo tanto un "médico independiente" que también
  tenga ese rol): recibe los eventos de **todas** las citas del
  consultorio activo.
- **`doctor`** sin `secretary`: recibe únicamente eventos de citas donde
  `doctor_id` es su propio id. El broker ya separa los eventos por
  consultorio; el filtro por médico se aplica además por cada suscriptor
  (`appointments.events.js`, dentro de `deliver()`) antes de escribir
  nada al stream — si una cita es de otro médico, el mensaje ni siquiera
  se construye para esa conexión.
- **`nurse`**: no tiene `appointments:read` en esta fase (sin un modelo de
  asignación verificable, ver [Funcionalidades pendientes](#funcionalidades-pendientes)),
  así que ni siquiera puede abrir la conexión (`403`).
- **`admin`** solo: tampoco tiene `appointments:read` por sí solo —
  mismo `403` que en la API REST.
- Reasignar una cita a otro médico (que exigiría re-evaluar a quién
  pertenece el evento) **no es una operación soportada**: `PATCH` rechaza
  `doctor_id` como campo desconocido desde la Fase 4/5, sin cambios en
  esta fase — por diseño, no hay "cambio de agenda" que filtrar.

### Aislamiento multiconsultorio

Cada conexión se suscribe al `clinic_id` resuelto por `clinicContext` (o
por el contexto DEMO) en el momento de conectar — nunca a un `clinic_id`
enviado por el cliente. El broker (`AppointmentBroker.publish`) solo
reparte un evento entre los suscriptores de **ese mismo** consultorio; un
evento del consultorio B nunca llega a una conexión abierta para el
consultorio A, sin excepciones.

### Revalidación durante la conexión (sesiones, logout, cambio de consultorio)

Una conexión SSE puede durar bastante — no basta con validar la sesión una
sola vez al conectar. `appointments.events.js` revalida, tanto **antes de
cada evento que se va a entregar** como en cada **heartbeat** periódico
(cada 15 s por defecto; configurable con `createApp({ sseHeartbeatMs })`,
y mucho más corto en las pruebas), consultando directamente la fila de la
sesión en la tabla `sessions` (nunca el `req.session` capturado al abrir
la conexión, que es solo una fotografía de ese instante):

1. ¿Sigue existiendo esa sesión y no ha vencido? (detecta **logout** y
   **expiración**).
2. ¿El usuario de esa sesión sigue siendo el mismo? ¿Sigue **activo**?
3. ¿El consultorio activo de la sesión sigue siendo el mismo con el que se
   abrió esta conexión? (detecta un **cambio de consultorio** mediante
   `POST /api/auth/clinic` en otra pestaña/petición).
4. ¿Sigue siendo miembro de ese consultorio, con el permiso
   `appointments:read`? (detecta una **membresía revocada**).

Si cualquiera falla, la conexión se cierra (`res.end()`) de inmediato — no
se envían eventos a una conexión que ya perdió su autorización. El envío
de un heartbeat (un comentario `: heartbeat`, sin datos) cumple dos
funciones a la vez: mantiene el socket vivo a través de proxies/balanceadores
que cierran conexiones inactivas, y es el disparador de esta revalidación
periódica incluso cuando no hay ningún evento de citas que entregar.

### Conexiones y limpieza de recursos

- Al desconectarse el cliente (cierre de pestaña, `EventSource.close()`,
  pérdida de red), Express emite `'close'` sobre el request; el handler
  limpia su temporizador de heartbeat, se desuscribe del broker y libera
  su cupo de conexión — sin fugas de memoria ni de temporizadores.
- Límite de conexiones SSE concurrentes por usuario: 3 (prototipo,
  `AppointmentBroker`); al superarlo, el intento de conexión responde
  `429 Too Many Requests` sin llegar a abrir el stream.
- Cierre ordenado del servidor (`SIGINT`/`SIGTERM`, ver `src/server.js`):
  antes de cerrar el servidor HTTP se llama a
  `appointmentBroker.closeAll()`, que termina todas las conexiones SSE
  abiertas; si no se hiciera así, esas conexiones (que nunca terminan por
  sí solas) dejarían a `server.close()` esperando indefinidamente.

### Arquitectura y límites del broker

`src/events/appointmentBroker.js` implementa un **pub/sub en memoria**,
agrupado por `clinic_id`, con una interfaz pequeña (`subscribe`,
`publish`, `closeAll`, límite de conexiones) pensada para poder
sustituirse por una implementación respaldada por infraestructura
compartida en una fase futura sin cambiar a quienes la consumen. Para esta
Unidad 2 es intencionalmente simple — ver las limitaciones completas en
[Funcionalidades pendientes](#funcionalidades-pendientes) (funciona en una
sola instancia de Node, sin persistencia de eventos, no es una cola de
mensajes, no apto para escalado horizontal sin Redis/una cola externa, que
quedan fuera de alcance de esta fase).

### Probar SSE manualmente

Con el servidor corriendo con autenticación real (`DEMO_MODE=false`, ver
[Probar el módulo manualmente (autenticación real)](#probar-el-módulo-manualmente-autenticación-real)):

```bash
# 1. Inicia sesión y guarda la cookie (igual que para REST)
curl -i -c cookies.txt -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"medico.independiente@example.test","password":"<DEMO_USERS_PASSWORD>"}'

# 2. Abre el canal SSE en una terminal (-N desactiva el buffering de curl)
curl -N -b cookies.txt http://localhost:3000/api/appointments/events

# 3. En OTRA terminal, con la misma cookie, crea/actualiza/cancela una cita
CSRF="<csrfToken de la respuesta del login>"
curl -b cookies.txt -X POST http://localhost:3000/api/appointments \
  -H "Content-Type: application/json" -H "X-CSRF-Token: $CSRF" \
  -d '{"patient_id":1,"doctor_id":1,"starts_at":"2030-01-10T14:00:00Z","ends_at":"2030-01-10T14:30:00Z"}'
```

El evento `appointment.created` debería aparecer en la terminal del paso 2
casi de inmediato.

### Ejemplo de cliente (`EventSource`, para la futura interfaz)

Solo ilustrativo — esta fase no implementa el frontend completo. Como
`EventSource` no permite enviar cabeceras personalizadas, la sesión viaja
por la cookie (`credentials: 'include'`), nunca por un token en la URL:

```html
<script>
  const events = new EventSource('/api/appointments/events', { withCredentials: true });

  events.addEventListener('appointment.created', (e) => {
    const data = JSON.parse(e.data);
    console.log('Nueva cita', data.appointment_id, 'para el médico', data.doctor_id);
    // Refrescar la vista de la agenda llamando a GET /api/appointments,
    // que sí trae los datos completos autorizados por RBAC.
  });

  for (const type of ['appointment.updated', 'appointment.completed', 'appointment.cancelled']) {
    events.addEventListener(type, (e) => console.log(type, JSON.parse(e.data)));
  }

  events.onerror = () => {
    // EventSource reintenta solo; aquí solo se registra para depuración.
    console.warn('SSE connection error (EventSource reintentará automáticamente)');
  };
</script>
```

## Validaciones (Zod)

**Pacientes** (`patients.schema.js`):

| Campo | Regla |
|---|---|
| `first_name`, `last_name` | Obligatorios al crear, 2–100 caracteres, se recortan espacios exteriores |
| `phone` | Opcional, 6–20 caracteres, solo dígitos/espacios/guiones/paréntesis y un `+` inicial opcional |
| `email` | Opcional, formato válido, se normaliza a minúsculas |
| `id` (ruta) | Entero positivo |
| `page`, `limit` | Enteros ≥ 1; `limit` máximo 100 |

**Citas** (`appointments.schema.js`):

| Campo | Regla |
|---|---|
| `patient_id`, `doctor_id` | Enteros positivos (la existencia/pertenencia al consultorio se valida en el servicio, no en Zod) |
| `starts_at`, `ends_at` | ISO 8601 con zona horaria explícita (`Z` o `±HH:MM`); se normalizan a UTC; al crear, `ends_at` debe ser estrictamente posterior a `starts_at` |
| `status` | Uno de `scheduled`/`confirmed`/`completed`/`cancelled` |
| `id` (ruta) | Entero positivo |
| `doctor_id`, `patient_id` (filtros) | Enteros positivos opcionales |
| `from`, `to` (filtros) | ISO 8601 con zona horaria, opcionales; si ambos están presentes, `from <= to` |
| `page`, `limit` | Enteros ≥ 1; `limit` máximo 100 |

**Autenticación** (`auth.schema.js`):

| Campo | Regla |
|---|---|
| `email` (login) | Formato válido, se normaliza a minúsculas |
| `password` (login) | 1–200 caracteres (la política de complejidad de contraseñas queda fuera de alcance de esta fase académica) |
| `clinic_id` (selección de consultorio) | Entero positivo |

Los errores de **formato/tipo de entrada** (nombre vacío, email inválido,
fecha no-ISO, intervalo invertido, campo desconocido, id no numérico)
responden `400` con `details` (lista de `{ path, message }`). Los errores
de **reglas de negocio** dependientes del estado de los datos (en base de
datos o en el reloj) responden `404` (recurso inexistente), `409`
(conflicto: solapamiento, transición de estado inválida, modificar una cita
terminal) o `422` (payload semánticamente inválido — actualización vacía,
paciente/médico no válido para este consultorio, cita en el pasado). Los
errores de **autenticación/autorización** responden `401` (sin sesión),
`403` (sesión válida pero sin autorización suficiente — rol, consultorio o
CSRF) o `429` (demasiados intentos de login fallidos).

## Autenticación, sesiones y RBAC

### Flujo de login

```bash
curl -i -c cookies.txt -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"medico@example.test","password":"contraseña-de-demostracion"}'
```

`200 OK`:

```json
{
  "user": { "id": 1, "name": "Dra. Ana Pérez", "email": "medico@example.test" },
  "clinics": [{ "clinic_id": 1, "clinic_name": "Consultorio Demo", "roles": ["doctor"] }],
  "activeClinicId": 1,
  "csrfToken": "3f9c2b7e..."
}
```

Credenciales inválidas (usuario inexistente, contraseña incorrecta o
cuenta desactivada) responden siempre `401` con **el mismo mensaje
genérico** (`"Invalid email or password"`): nunca se revela cuál de los
tres casos ocurrió, para no permitir enumerar cuentas. Internamente,
`auth.service.js` compara la contraseña con un hash bcrypt "señuelo"
incluso cuando el email no existe, para que el tiempo de respuesta tampoco
lo delate.

El `password_hash` **nunca** aparece en ninguna respuesta (`login`, `me`),
ni en el modelo que `auth.controller.js` serializa.

`activeClinicId` se auto-selecciona cuando el usuario pertenece a un único
consultorio; si pertenece a varios, viene `null` y hay que elegir uno con
`POST /api/auth/clinic` (ver [Selección de consultorio](#selección-de-consultorio-multiconsultorio)).

### Límite de intentos de login

`auth.service.js` incluye `LoginRateLimiter`: 5 intentos fallidos
consecutivos por correo bloquean nuevos intentos (incluso con la
contraseña correcta) durante 60 segundos, respondiendo `429 Too Many
Requests`. Un login exitoso reinicia el contador. Es en memoria, por
proceso — ver limitación en
[Funcionalidades pendientes](#funcionalidades-pendientes).

### `POST /api/auth/logout`

Requiere sesión y CSRF. Destruye la sesión en el servidor (se borra la fila
de la tabla `sessions`) y limpia la cookie `medicontrol.sid`. `204 No
Content`.

### `GET /api/auth/me`

Requiere sesión. Revalida que el usuario siga activo en ese momento (no
solo en el login) y devuelve el mismo `user`/`clinics`/`activeClinicId`
que el login. **Desde la Fase 7 también incluye `csrfToken`** (el mismo
que ya vivía en la sesión desde el login, no se genera uno nuevo): el
frontend nunca persiste ese token en el cliente (ni localStorage ni
sessionStorage), así que lo pierde en cada recarga de página; `/me` es
cómo lo recupera sin tener que iniciar sesión de nuevo. `401` sin sesión
válida.

### Selección de consultorio (multiconsultorio)

```bash
curl -X POST http://localhost:3000/api/auth/clinic \
  -H "Content-Type: application/json" -H "X-CSRF-Token: <csrfToken>" \
  -b cookies.txt -d '{"clinic_id": 2}'
```

`200 OK` con `{ "activeClinicId": 2 }` si el usuario tiene una membresía en
ese consultorio; `403` si no la tiene. El `clinic_id` activo se guarda en
la sesión del servidor (`req.session.activeClinicId`), nunca en un dato que
el cliente pueda falsificar en una petición posterior: `clinicContext`
(ver más abajo) vuelve a comprobar la membresía **en cada request**, no
solo al seleccionar el consultorio — si la membresía se revoca después de
seleccionarlo, la siguiente petición ya responde `403`.

### Matriz de permisos (RBAC)

Centralizada en `src/middlewares/requirePermission.js`. Un usuario con
varios roles en el mismo consultorio obtiene la **unión** de los permisos
de todos sus roles — nunca permisos que no vengan de un rol realmente
almacenado en `clinic_memberships`.

| Rol | Permisos por defecto |
|---|---|
| `doctor` | `patients:create`, `patients:read`, `patients:update`, `appointments:create`, `appointments:read`, `appointments:update`, `appointments:cancel` — y solo sobre **sus propias** citas (ver abajo) |
| `secretary` | Todo lo anterior + `patients:delete`, sobre **todo el consultorio** (incluida la agenda de cualquier médico) |
| `nurse` | Ninguno sobre `patients`/`appointments` en esta fase (ver [Funcionalidades pendientes](#funcionalidades-pendientes)) |
| `admin` | `users:manage`, `clinic:configure` — **sin acceso clínico** por sí solo |

Decisiones documentadas en el propio código (`requirePermission.js`):
`patients:delete` se trata como una operación administrativa (solo
`secretary`, no `doctor`); `admin` nunca otorga acceso clínico por sí
mismo; un "médico independiente" obtiene acceso clínico completo porque
**también** tiene el rol `secretary` (o `doctor`), no por combinarlo con
`admin`.

### Alcance por recurso: citas propias del médico

La matriz de permisos por sí sola no basta (Fase 5, sección 7): un usuario
cuyos roles en el consultorio activo son solo `doctor` (sin `secretary`)
tiene `appointments:read`/`update`/`cancel`/`create`, pero
`appointments.service.js` (`hasClinicWideScheduling`) además exige que
`doctor_id` de la cita sea igual a su propio id:

- `POST /api/appointments` con `doctor_id` de otro médico → `403`.
- `GET /api/appointments` filtra siempre por su propio `doctor_id`,
  ignorando cualquier `doctor_id` recibido por query.
- `GET/PATCH/DELETE /api/appointments/:id` sobre una cita de otro médico
  (del mismo consultorio) → `403` (existe y es de este consultorio, por
  eso no es `404`; simplemente este rol no alcanza ese recurso).

Un usuario con rol `secretary` (con o sin `doctor` además) no tiene esta
restricción: gestiona la agenda de **todo** el consultorio.

### Sesiones HTTP

`express-session` con un **almacén propio sobre SQLite**
(`src/middlewares/sqliteSessionStore.js`, tabla `sessions` —
ver `src/db/schema.js`), en vez del `MemoryStore` por defecto (no apto para
producción: pierde todo al reiniciar el proceso) y sin añadir ninguna
dependencia nueva.

Configuración (`src/app.js`):

- Cookie `medicontrol.sid`, `httpOnly: true` (no accesible desde JavaScript
  del cliente).
- `sameSite: 'lax'` — apropiado para un frontend del mismo sitio; **no** se
  debilita a `'none'` para facilitar pruebas cross-site.
- `secure: true` solo cuando `NODE_ENV=production` (requiere HTTPS real en
  ese caso).
- `resave: false`, `saveUninitialized: false`.
- Expiración (`SESSION_TTL_MS`, por defecto 30 minutos): al vencer, el
  store trata la sesión como inexistente y la borra al leerla (expiración
  perezosa).
- `SESSION_SECRET` desde variable de entorno, **obligatoria en producción**
  (el arranque falla si falta).
- No se guarda ningún dato de pacientes/citas en la sesión — solo
  `{ user: { id }, activeClinicId, csrfToken }`.

No se añadió ningún middleware CORS: la API es same-origin únicamente (no
hay que "relajar" nada para facilitar pruebas, y así se evita la superficie
de ataque de un CORS mal configurado).

### Protección CSRF

`src/middlewares/csrf.js` implementa el patrón *synchronizer token*: al
iniciar sesión se genera un token aleatorio (`crypto.randomBytes(32)`) que
se guarda en `req.session.csrfToken` y se devuelve en la respuesta del
login. Toda petición que **modifique datos** (métodos distintos de
GET/HEAD/OPTIONS) bajo `/api/patients`, `/api/appointments`, y
`/api/auth/logout`/`/api/auth/clinic`, debe repetir ese valor en la
cabecera `X-CSRF-Token`; si falta o no coincide, `403`.

No se implementó mediante una librería dedicada (el paquete histórico
`csurf` está deprecado) para no añadir una dependencia nueva; es un
middleware propio, pequeño y documentado en el propio archivo.

### Transición desde el modo DEMO

El contexto DEMO de las Fases 3/4 (`src/middlewares/demoContext.js`) sigue
existiendo, pero **cambió de propósito**: ya no es una forma de "apagar la
autenticación" en la API real, sino un mecanismo de **inyección directa de
contexto para pruebas automatizadas y demostración local**, que solo puede
activarlo el propio proceso (`createApp({ demoMode: true, ... })`) — nunca
una petición HTTP. Dos barreras independientes impiden que llegue a
producción:

1. `loadConfig()` siempre calcula `DEMO_MODE: false` cuando
   `NODE_ENV=production`, sin importar la variable de entorno `DEMO_MODE`.
2. `createApp()` vuelve a forzar `demoMode` a `false` en producción
   **incluso si alguien pasara `demoMode: true` explícitamente** como
   `override` — defensa en profundidad, para que un error de programación
   en un script o en código propio no pueda saltarse la autenticación real
   (ver prueba `ignores an explicit demoMode:true override when
   NODE_ENV=production` en `tests/patients.test.js`).

Cuando el modo DEMO está activo, el contexto resultante tiene **todos los
permisos** (no se le pide a cada prueba de Fase 3/4 que simule roles): esas
pruebas verifican lógica de negocio (CRUD, solapamientos, transiciones), no
RBAC. Las pruebas de autenticación y de RBAC (`tests/auth.test.js`,
`tests/rbac.test.js`) usan siempre sesiones reales, nunca el modo DEMO.

### Usuarios ficticios de demostración

```bash
# En tu .env local (nunca en git):
# DEMO_USERS_PASSWORD=una-contraseña-solo-para-tu-máquina

npm run seed:demo
```

Crea (de forma idempotente — puedes volver a ejecutarlo sin duplicar nada)
cuatro perfiles con contraseñas con hash bcrypt y correos `@example.test`:

| Email | Rol(es) | Consultorio |
|---|---|---|
| `medico.independiente@example.test` | `admin` + `doctor` + `secretary` | Consultorio propio (médico independiente) |
| `doctora.demo@example.test` | `doctor` | Consultorio compartido |
| `secretaria.demo@example.test` | `secretary` | Consultorio compartido |
| `enfermera.demo@example.test` | `nurse` | Consultorio compartido |
| `admin.demo@example.test` | `admin` | Consultorio compartido |

El script se niega a correr con `NODE_ENV=production` y nunca escribe la
contraseña en el código fuente (la lee de `DEMO_USERS_PASSWORD`).

## Frontend (React + Vite)

Interfaz de MediControl (`frontend/`), independiente del backend —
proceso, `package.json` y dependencias propios. Consume exclusivamente los
endpoints reales documentados arriba; no inventa ningún contrato.

### Identidad visual

"Modern Healthcare SaaS Dashboard": fondo `#F8FAFC`, tarjetas blancas,
azul primario `#2563EB` y turquesa de acento `#0D9488`, texto `#0F172A`/
`#64748B`, bordes `#E2E8F0` (`src/styles/global.css`, variables CSS en
`:root`). Navegación lateral fija en escritorio, colapsable en móvil;
tarjetas con `border-radius` grande y sombra sutil; un solo tono de
animación (transición de 0.2s en el panel lateral, deshabilitada por
completo si el sistema pide `prefers-reduced-motion: reduce`).

### Pantallas

| Ruta | Componente | Qué muestra |
|---|---|---|
| `/login` | `LoginPage` | Correo + contraseña, validación, error de login, redirección si ya hay sesión |
| `/dashboard` | `DashboardPage` | Indicadores reales (pacientes, citas por estado), próximas citas, accesos rápidos, notificaciones de la sesión |
| `/patients` | `PatientsPage` | Listado, búsqueda, paginación, alta/edición (modal), eliminación (confirmación) |
| `/appointments` | `AppointmentsPage` | Vista de lista y vista por día, filtro por estado, alta, confirmar/reprogramar/completar/cancelar |
| `*` | `NotFoundPage` | 404 de la propia SPA |

No hay enlaces ni rutas hacia historias clínicas, recetas, facturación ni
gestión de usuarios: esas pantallas no existen todavía en el backend y no
se simulan en el frontend.

### Integración con la API (`src/services/apiClient.js`)

- Rutas siempre relativas (`/api/...`); nunca un host/puerto fijo — en
  desarrollo las resuelve el proxy de Vite, en una build de producción las
  resolvería el servidor que la sirva.
- `credentials: 'include'` en cada petición: la sesión vive en la cookie
  `HttpOnly` del backend. El frontend **nunca** guarda la sesión ni el
  token CSRF en `localStorage`/`sessionStorage` — el CSRF token vive en
  una variable de módulo en memoria (se pierde en cada recarga de página
  a propósito, y se recupera llamando a `GET /api/auth/me`, que desde
  esta fase también lo devuelve).
- El token CSRF se adjunta automáticamente (`X-CSRF-Token`) en toda
  petición que no sea GET/HEAD/OPTIONS.
- Errores del backend (`{ status: 'error', message, details? }`) se
  normalizan en una `ApiError` con `.status`, `.message` y `.details`;
  cada pantalla decide qué mostrar (401 → redirigir a login; 403 → ocultar
  o explicar; 404 → estado vacío; 409 → "horario ocupado"/"tiene citas
  asociadas"; 422 → mensaje de validación de negocio). Un fallo de red
  (backend caído) nunca muestra una traza interna, solo un mensaje
  genérico.
- Las búsquedas con `AbortController` (p. ej. el buscador de pacientes del
  formulario de citas, con debounce de 250 ms) cancelan la petición
  anterior antes de lanzar la siguiente, para no acumular respuestas
  fuera de orden ni peticiones duplicadas.

### Sesión, roles y permisos en el cliente

`features/auth/AuthContext.jsx` recupera la sesión llamando a
`GET /api/auth/me` al montar la aplicación (nunca asume nada por defecto)
y expone `user`, `clinics`, `activeClinicId`, `roles` (los del consultorio
activo) y `permissions`. `features/auth/permissions.js` es un **espejo**,
solo para la interfaz, de la matriz RBAC real del backend
(`requirePermission.js`): se usa para decidir qué botones mostrar, nunca
para decidir si una operación es válida — el backend vuelve a validar cada
petición y sigue siendo la única autoridad. Si el espejo quedara
desactualizado, en el peor caso la interfaz ofrecería un botón que el
servidor seguiría rechazando (nunca al revés); por eso, además, la
interfaz también maneja con claridad los `403` que el servidor devuelva
aunque un botón se haya mostrado por error.

Comportamiento por rol (igual que en el backend, ver
[Matriz de permisos](#matriz-de-permisos-rbac)):

- **doctor**: ve y gestiona solo sus propias citas (el backend ya filtra
  la lista; el selector de médico del formulario de citas se deshabilita
  en su propio id cuando no tiene también `secretary`).
- **secretary**: gestiona pacientes y la agenda completa del consultorio.
- **nurse**: sin permisos clínicos en esta fase — `PatientsPage` y
  `AppointmentsPage` muestran el error de autorización del backend en vez
  de simular datos o capacidades que no existen.
- **admin** solo: igual que nurse para lo clínico; no se asume que
  "administrador" implica acceso a pacientes/citas.
- Un usuario con varios roles obtiene la unión de sus permisos (lo decide
  el backend; el frontend solo lee `clinics[].roles`).

### Multiconsultorio

`AppLayout` (ver `src/components/layout/AppLayout.jsx`) decide qué
mostrar según lo que ya reportó `/api/auth/me`: si hay un único
consultorio, ya viene auto-seleccionado (nada que elegir); si hay varios y
ninguno activo, muestra `ClinicPicker`, que **solo** puede ofrecer los
consultorios de `clinics` (nunca uno arbitrario) y llama a
`POST /api/auth/clinic`. Al cambiar de consultorio:

- `PatientsPage`/`AppointmentsPage` vuelven a pedir sus listas (están
  en un efecto con `activeClinicId` como dependencia), reemplazando los
  datos anteriores — no queda nada del consultorio previo en pantalla.
- La conexión SSE se cierra y se vuelve a abrir para el nuevo consultorio
  (ver más abajo): nunca sigue escuchando el consultorio anterior.

### Notificaciones en tiempo real (SSE) en el cliente

`features/notifications/useAppointmentEvents.js` abre **un solo**
`EventSource` hacia `/api/appointments/events` (con `withCredentials:
true`, nunca un token en la URL) mientras haya sesión, consultorio activo
y permiso `appointments:read`; un `useRef` evita que un re-render de React
abra una segunda conexión por accidente. Se cierra y se reabre cuando:

- el componente se desmonta,
- `enabled` pasa a `false` (logout, o se pierde el permiso),
- cambia `clinicKey` (`activeClinicId`) — se cierra la anterior ANTES de
  abrir la nueva, nunca ambas a la vez.

La reconexión ante caídas de red la maneja el propio `EventSource` de
forma nativa (reintenta solo, sin un bucle manual). Cuando el backend
cierra la conexión porque la sesión deja de ser válida (logout o
expiración en otra pestaña — ver Fase 6, revalidación periódica del
servidor), el reintento automático del navegador recibe un 401/403 y el
`EventSource` pasa a `CLOSED` sin más reintentos; ahí `onSessionInvalid`
dispara `refreshSession()` en `AuthContext` para que la interfaz refleje
el cierre de sesión sin esperar a la próxima acción del usuario.

`NotificationsContext.jsx` envuelve ese hook y, al llegar un evento:

- muestra un aviso discreto (`ToastStack`, se autodescarta a los 6s) con
  **solo** el tipo de evento y el id de la cita — nunca nombres de
  pacientes ni datos clínicos (el payload del backend ya viene
  minimizado);
- refresca la lista de citas y los indicadores del dashboard
  (`useRefetchOnAppointmentEvent`, un pequeño hook que vuelve a llamar a
  la función de carga de la pantalla activa dentro de un efecto, nunca
  durante el render).

### Formularios

- `PatientForm`: valida en el cliente las mismas reglas que
  `patients.schema.js` (nombre/apellido ≥2 caracteres, teléfono con el
  mismo patrón, email válido) solo para dar feedback inmediato — el
  backend vuelve a validar y manda la última palabra; los errores de
  `details` del backend también se reflejan en el campo correspondiente.
- `AppointmentForm`: selector de paciente (búsqueda con debounce),
  selector de médico (`GET /api/appointments/doctors`, deshabilitado para
  un médico sin `secretary`), fecha + hora + duración. La fecha/hora se
  construye con los componentes **locales** del navegador
  (`getFullYear`/`getHours`/...) y se convierte a UTC con
  `.toISOString()` justo antes de enviarla — nunca asume una zona horaria
  fija para todos los usuarios. No permite elegir una fecha anterior a
  hoy (`min` del `<input type="date">` + validación explícita) y traduce
  un `409` del backend en "ese médico ya tiene una cita en ese horario".

### Configuración de Vite y el proxy `/api`

```js
// frontend/vite.config.js (resumen)
server: {
  port: 5173,
  proxy: { '/api': { target: 'http://localhost:3000', changeOrigin: true } },
}
```

El backend (puerto 3000) y Vite (puerto 5173) son procesos distintos, pero
el proxy hace que, **desde el navegador**, todo viva bajo
`http://localhost:5173`: la cookie de sesión (`HttpOnly`, `SameSite=lax`),
la protección CSRF y el stream SSE funcionan exactamente igual que si el
frontend lo sirviera el propio backend — sin añadir CORS con credenciales
ni relajar ningún control. Verificado manualmente con `curl` contra el
proxy (login, CSRF, creación de paciente/cita, y el stream SSE recibiendo
`appointment.created` en vivo) antes de dar por buena la integración.

### Accesibilidad y diseño responsivo

Mobile-first (`global.css`: estilos base para ~375px, `min-width: 640px`
para formularios en dos columnas, `min-width: 768px` para la navegación
lateral fija y las tarjetas de indicadores en cuatro columnas). Medidas
concretas:

- Foco visible (`:focus-visible`) en todo elemento interactivo, con un
  mismo anillo de color en toda la app.
- Formularios con `<label>` asociada a su campo (`Field.jsx` usa
  `useId`/`cloneElement` para enlazar `id`/`for` y `aria-describedby`);
  los mensajes de error llevan `role="alert"`.
- `Modal`/`ConfirmDialog`: `role="dialog"`, `aria-modal`, foco inicial en
  el panel, cierre con Escape, y el foco vuelve al disparador al cerrar.
- Tablas dentro de un contenedor con `overflow-x: auto` propio (nunca
  scroll horizontal de toda la página).
- `@media (prefers-reduced-motion: reduce)` reduce toda animación/transición
  a prácticamente cero.
- Navegación lateral operable por teclado (son `<NavLink>`/`<button>`
  reales, nunca un `<div onClick>`).

**Limitación honesta:** esta verificación se hizo revisando el CSS
mobile-first y sus breakpoints, y comprobando con `curl` que la build y el
proxy funcionan — esta sesión no tuvo acceso a un navegador real (la
extensión Claude in Chrome no estaba disponible), así que **no hay una
inspección visual en 375/768/1440px confirmada por captura de pantalla**.
Antes de dar esto por definitivo, confirma visualmente en un navegador.

## Documentación interactiva (Scalar)

MediControl expone su propio contrato OpenAPI y una interfaz interactiva
para explorarlo y probarlo, generados a partir de anotaciones
`@openapi` reales (`src/docs/openapi/*.js`) — nada inventado: cada
operación documentada corresponde a una ruta real de `src/app.js` /
`*.routes.js`.

| Endpoint | Qué es |
|---|---|
| `GET /api/openapi.json` | El documento OpenAPI 3.0.3 completo, en JSON. |
| `GET /api/docs` | La interfaz de Scalar (HTML), que carga ese documento y permite "Try it" contra el backend real. |

### Cómo acceder

```bash
npm start   # o npm run dev
```

Abre `http://localhost:3000/api/docs` en el navegador. **Solo está
disponible fuera de producción** (`NODE_ENV=production` lo apaga, con la
misma defensa en profundidad que el modo DEMO: aunque algo forzara
`enableDocs: true` por error, en producción `createApp()` lo ignora — ver
`src/app.js`); en ese caso, tanto `/api/docs` como `/api/openapi.json`
responden `404` como cualquier ruta inexistente, sin revelar que la
funcionalidad existe.

### Qué documenta

Las 11 operaciones reales del backend, agrupadas por las mismas
etiquetas que usa el propio contrato:

- **Salud** — `GET /health`.
- **Autenticación** — `POST /auth/login`, `POST /auth/logout`,
  `GET /auth/me`, `POST /auth/clinic`.
- **Pacientes** — `POST /patients`, `GET /patients`, `GET /patients/{id}`,
  `PATCH /patients/{id}`, `DELETE /patients/{id}`.
- **Citas** — `GET /appointments/doctors`, `POST /appointments`,
  `GET /appointments`, `GET /appointments/{id}`, `PATCH /appointments/{id}`,
  `DELETE /appointments/{id}`.
- **Eventos en tiempo real** — `GET /appointments/events` (SSE).

Cada operación incluye parámetros, el esquema JSON del cuerpo/respuesta,
los códigos de error reales (400/401/403/404/409/422/429 según
corresponda, con el mismo formato `{ status, message, details? }` que usa
`src/middlewares/errorHandler.js`) y ejemplos con **pacientes y citas
ficticios** (p. ej. "Ana Ejemplo", horarios en 2030).

### Autenticación por cookie y CSRF desde Scalar

El documento declara dos esquemas de seguridad reutilizados (no
inventados: son los mismos mecanismos reales, ver
[Autenticación, sesiones y RBAC](#autenticación-sesiones-y-rbac)):

- `sessionCookie` (`apiKey` en la cookie `medicontrol.sid`): Scalar reusa
  automáticamente las cookies del navegador cuando "Try it" se ejecuta
  desde la propia pestaña — primero ejecuta `POST /auth/login` ahí mismo
  (con un usuario de `npm run seed:demo`, ver
  [Usuarios ficticios de demostración](#usuarios-ficticios-de-demostración)),
  y las siguientes llamadas ya van autenticadas.
- `csrfToken` (`apiKey` en la cabecera `X-CSRF-Token`): copia el
  `csrfToken` de la respuesta del login y pégalo en el panel de
  autenticación de Scalar (candado superior) antes de probar cualquier
  `POST`/`PATCH`/`DELETE`. **Nada de esto desactiva CSRF ni debilita las
  sesiones** — Scalar simplemente actúa como un cliente HTTP más, sujeto
  a los mismos controles que el frontend React o `curl`.

### SSE desde Scalar — y por qué también hay que probarlo fuera de Scalar

`GET /appointments/events` está documentado (tipo de respuesta
`text/event-stream`, los cuatro tipos de evento, el payload mínimo), pero
es un **stream persistente que nunca termina por sí solo** — no una
respuesta JSON de una sola vez. La UI de "Try it" de Scalar está pensada
para request/response y no renderiza bien un flujo que sigue abierto
indefinidamente. Para ver los eventos llegar de verdad:

```bash
# Terminal 1: abre el canal (requiere la cookie de una sesión con appointments:read)
curl -N -b cookies.txt http://localhost:3000/api/appointments/events

# Terminal 2: dispara un cambio con la misma cookie + csrfToken
curl -b cookies.txt -X POST http://localhost:3000/api/appointments \
  -H "Content-Type: application/json" -H "X-CSRF-Token: <csrfToken>" \
  -d '{"patient_id":1,"doctor_id":1,"starts_at":"2030-01-10T14:00:00Z","ends_at":"2030-01-10T14:30:00Z"}'
```

En la Terminal 1 debería aparecer, casi de inmediato:

```
: connected

event: appointment.created
data: {"appointment_id":1,"patient_id":1,"doctor_id":1,"status":"scheduled","occurred_at":"2026-11-02T01:28:37.046Z"}
```

Verificado así en esta sesión (`curl -N` real contra el servidor
corriendo, con un paciente y una cita ficticios creados y luego
eliminados). También puede probarse con un `EventSource` real desde el
navegador — ver el ejemplo en
[Notificaciones en tiempo real (SSE)](#ejemplo-de-cliente-eventsource-para-la-futura-interfaz)
o la integración ya hecha en el frontend React (`useAppointmentEvents.js`).

### Capturas académicas

Para incluir evidencia visual en una entrega académica:

1. `npm start` y abre `http://localhost:3000/api/docs`.
2. Captura la página de inicio (lista de operaciones agrupadas por
   etiqueta en la barra lateral de Scalar).
3. Expande `POST /patients`, pulsa "Try it", inicia sesión primero contra
   `POST /auth/login` con un usuario de `npm run seed:demo`, copia el
   `csrfToken` al candado de autenticación, y ejecuta la petición —
   captura la respuesta `201` con el paciente ficticio.
4. Repite con una operación que use `GET /appointments/doctors` o
   `GET /patients` para mostrar una respuesta `200` con datos.
5. Para el stream SSE, la captura más representativa es la de una
   terminal con `curl -N` mostrando los eventos llegando en vivo (la
   sección anterior), ya que Scalar no renderiza bien un stream que nunca
   termina.

No se incluyen capturas dentro de este README (no hay acceso a un
navegador en esta sesión); los pasos anteriores son para que las generes
tú con tus propios datos ficticios.

## Despliegue en la nube (Netlify + Railway + MongoDB Atlas) — Unidad 4, Fase 3

Esta sección deja el backend y el frontend Vue técnicamente preparados
para desplegarse con Netlify (frontend), Railway (backend) y MongoDB
Atlas (`DB_DRIVER=mongo`, ya implementado en la Fase 2). **Ningún
servicio cloud se crea en esta fase** — solo configuración y código; el
comportamiento local de las Unidades 2 y 3 no cambia si no se define
ninguna variable nueva (todas tienen un valor por defecto que preserva
lo existente).

### Same-origin proxy vs. cross-origin

Dos modalidades de comunicación entre el frontend y la API, elegidas con
`API_CONNECTION_MODE` (ver `.env.example`):

- **`same-origin` (por defecto).** El navegador consume `/api/...` en el
  MISMO origen que sirve el frontend — en local, vía el proxy de Vite
  (`vite.config.js`); en producción, porque Netlify reenvía `/api/*` al
  backend en Railway (ver `frontend-vue/netlify.toml`). Como el navegador
  nunca ve un origen distinto, CORS no hace falta y la cookie de sesión
  sigue siendo de primer partido (`SameSite=Lax`).
- **`cross-origin`.** El navegador llama directo a la URL pública del
  backend en Railway, sin pasar por Netlify. Requiere CORS con allowlist
  (`CORS_ALLOWED_ORIGINS`, ver `src/middlewares/cors.js`),
  `credentials: 'include'` (el frontend ya lo hace siempre, ver
  `apiClient.js`) y cookies `SameSite=None; Secure`.

Las dos modalidades nunca se mezclan: `API_CONNECTION_MODE` es la única
variable que decide cuál está activa, y cambia a la vez el middleware de
CORS y los atributos de la cookie de sesión (ver `src/app.js`).

### CORS (`src/middlewares/cors.js`)

Solo se monta cuando `API_CONNECTION_MODE=cross-origin`; en `same-origin`
es un no-op. Reglas: allowlist exacta por variable de entorno (nunca un
comodín ni un subdominio aceptado automáticamente), `Access-Control-
Allow-Credentials: true` solo junto a un origen reflejado exacto (nunca
`*`), preflight `OPTIONS` respondido ahí mismo (204, antes de tocar
sesión/CSRF), `Vary: Origin` en toda respuesta que pasa por el
middleware, y un origen fuera de la allowlist se rechaza con 403 genérico
sin reflejar ese origen ni ningún detalle interno.

### Cookies y sesión por modalidad

| Modalidad                    | `SameSite` | `Secure`                 |
| ----------------------------- | ---------- | ------------------------ |
| Local (`same-origin`, HTTP)   | `Lax`      | `false`                  |
| Proxy same-origin en producción | `Lax`    | `true` (`NODE_ENV=production`) |
| Cross-origin                  | `None`     | `true` SIEMPRE (incluso fuera de producción — el navegador exige `Secure` junto a `SameSite=None`) |

`HttpOnly` siempre activo (sin cambios desde Fase 1); regeneración de
sesión al login, expiración, logout y revocación siguen exactamente
igual (ver sección "Autenticación, sesiones y RBAC"). Limitación conocida
a documentar, no a resolver aquí: algunos navegadores (Safari/ITP,
Chrome con "Block third-party cookies") pueden bloquear igualmente una
cookie `SameSite=None` entre sitios — la modalidad `same-origin` (proxy
de Netlify) evita ese riesgo por completo y es la recomendada salvo que
exista una razón concreta para `cross-origin`.

### Trust proxy

`TRUST_PROXY` (vacío/`false` por defecto) controla `app.set('trust
proxy', ...)`. Sin él, Express ignora `X-Forwarded-Proto` y `req.secure`
siempre refleja la conexión real — necesario en local (sin proxy
delante) para que un cliente no pueda falsificar esas cabeceras y
obtener una cookie `Secure` sobre HTTP simple. En Railway (un único salto
HTTPS → HTTP interno) se espera `TRUST_PROXY=1`: con ese valor, Express
confía en el PRIMER proxy de la cadena, ni más ni menos.

### Netlify (frontend)

`frontend-vue/netlify.toml` fija el build (`npm run build` → `dist/`), el
fallback SPA (`/*` → `/index.html`, siempre DESPUÉS de cualquier regla de
`/api/*`) y cabeceras `no-cache` para `sw.js`/`manifest.webmanifest`. La
reescritura `/api/*` hacia el backend en Railway queda **preparada pero
comentada**: no existe todavía una URL real de backend, y activar un
dominio de ejemplo como si fuera definitivo iría contra el objetivo de
esta fase. El propio archivo documenta los pasos para completarla cuando
exista esa URL.

### Railway (backend)

`railway.json` fija el healthcheck (`/api/health`), el comando de
arranque (`npm start`) y, explícitamente, `numReplicas: 1` — el broker
SSE (`AppointmentBroker`) es una única instancia en memoria por proceso
(ver sección "Notificaciones en tiempo real"); una segunda réplica
rompería esa garantía sin un backplane de pub/sub compartido, que esta
fase no introduce. `src/server.js` escucha en `config.HOST` (`0.0.0.0`
cuando `NODE_ENV=production`, o lo que fije `HOST`) y en
`config.PORT` (`process.env.PORT`, que Railway inyecta).

### Health check

`GET /api/health` conserva exactamente su contrato (liveness: el proceso
HTTP responde). `GET /api/health/db` es nuevo: hace un viaje real de ida
y vuelta a la base de datos (reutiliza `persistence.auth.findUserByEmail`
con un correo que nunca existe — ya parte del contrato de persistencia,
sin necesitar un método "ping" aparte en cada adaptador) y nunca expone
el error real (podría contener fragmentos de `MONGODB_URI`): solo
distingue `200 {database: 'connected'}` de `503 {database: 'unavailable'}`.

### SSE y proxys de borde

El canal `GET /api/appointments/events` (broker de una sola instancia,
ver más arriba) no cambió en esta fase. Sigue sin probarse contra una
URL real de Netlify/Railway — algunos proxys de borde almacenan en
búfer o cortan conexiones HTTP de larga duración, y la única forma
honesta de confirmarlo es con URLs reales, en la fase de despliegue
propiamente dicha, no aquí.

### Variables de entorno nuevas

Ver `.env.example` (backend) y `frontend-vue/.env.example` para el
detalle de cada una: `API_CONNECTION_MODE`, `CORS_ALLOWED_ORIGINS`,
`FRONTEND_URL`, `TRUST_PROXY`, `HOST` (backend) y `VITE_API_BASE_URL`
(frontend — público en el JS compilado, nunca un secreto; vacío en
modalidad same-origin). Todas opcionales con un valor por defecto que
preserva el comportamiento local actual.

## Pruebas

Backend y frontend tienen suites independientes, cada una con su propio
`npm test` desde su propio directorio.

### Backend

```bash
npm test   # desde la raíz del proyecto
```

Ejecuta `node --test "tests/*.test.js"`. Fase 7 acotó el patrón de
descubrimiento a ese glob explícito: antes bastaba `node --test` (que
descubre automáticamente cualquier archivo bajo un directorio llamado
`test`/`tests` en todo el árbol), pero al aparecer `frontend/src/test/`
(con sus propios archivos auxiliares de prueba) ese descubrimiento
recursivo empezaba a intentar ejecutar también archivos del frontend. El
glob explícito mantiene el backend acotado a `tests/*.test.js` sin tocar
nada de `frontend/`.

Cada prueba usa una base de datos SQLite aislada (`:memory:` o un archivo
temporal) y la cierra al finalizar; ninguna prueba toca
`data/medicontrol.db`. Las pruebas que dependen de "ahora" (cita en el
pasado, expiración de sesión, límite de intentos de login) inyectan un
reloj fijo o mutable (`createApp({ clock })`) en vez de usar la fecha real
del sistema, para ser deterministas.

Cobertura actual:

**Base de datos (Fase 2, sin cambios en esta fase)**
- Inicialización de SQLite (WAL, `busy_timeout`, `foreign_keys = ON`).
- Creación de las 5 tablas del esquema.
- Rechazo de roles inválidos en `clinic_memberships`.
- Un usuario puede tener múltiples roles en el mismo consultorio.
- Rechazo de estados de cita inválidos.
- Rechazo de citas cuyo paciente pertenece a otro consultorio.
- Rechazo de citas cuyo médico no tiene rol `doctor` en ese consultorio.
- Rechazo de citas con `ends_at <= starts_at`.
- Inserción exitosa de una cita válida.

**HTTP base**
- `GET /api/health` responde `200` con el payload esperado.
- Rutas desconocidas responden `404`.

**Módulo de pacientes (Fase 3)**
- Registro de un paciente válido (`201`).
- Rechazo de `first_name` vacío (`400`).
- Rechazo de email inválido (`400`).
- Rechazo de campos desconocidos al crear (`400`).
- Listado de pacientes del consultorio autorizado.
- Consulta de un paciente existente (`200`) y de uno inexistente (`404`).
- Actualización parcial de un paciente (`200`).
- Rechazo de una actualización vacía (`422`).
- Eliminación de un paciente sin citas (`204`).
- Rechazo de eliminación cuando hay citas asociadas (`409`).
- Búsqueda por nombre y paginación (`page`/`limit`/`total`/`totalPages`).
- Aislamiento entre consultorios (un consultorio no ve ni modifica pacientes
  de otro, mismo id incluido).
- Rechazo de acceso sin sesión cuando el modo DEMO está apagado (`401`,
  rama de autenticación real).
- El modo DEMO se fuerza a `false` en `NODE_ENV=production` aunque
  `DEMO_MODE=true`, incluso si se pasa `demoMode:true` explícitamente a
  `createApp()`.

**Módulo de citas (Fase 4)**
- Creación de una cita válida (`201`).
- Rechazo de paciente inexistente, médico inexistente, usuario sin rol
  `doctor`, médico de otro consultorio y paciente de otro consultorio
  (`422` en los cinco casos).
- Rechazo de fecha inválida y de intervalo inválido (`ends_at <= starts_at`,
  `400`).
- Rechazo de una cita agendada en el pasado (`422`, con reloj inyectado).
- Detección de solapamiento (`409`) y horarios consecutivos permitidos (`201`).
- Listado, filtros por médico/paciente/estado/rango de fechas y paginación.
- Consulta individual (`200`) y de una cita inexistente (`404`).
- Reprogramación de horario (`200`) y rechazo de reprogramación solapada
  (`409`).
- Confirmar (`scheduled→confirmed`) y completar (`confirmed→completed`).
- Cancelación lógica por `DELETE` (`204`, sigue siendo consultable con
  `status: "cancelled"`) y liberación del horario tras cancelar.
- Rechazo de reprogramación/cambio de estado sobre una cita `completed`
  y sobre una transición inválida entre estados no terminales (`409`).
- Rechazo de un PATCH vacío (`422`).
- Aislamiento entre consultorios (`404` al acceder desde otro consultorio).
- Rechazo de acceso sin sesión cuando el modo DEMO está apagado (`401`).
- Cancelación idempotente (repetir `DELETE` responde `204` sin error).
- **Corrección de Fase 5:** reprogramar una cita hacia el pasado se
  rechaza (`422`), y un cambio de estado que no toca el horario sobre una
  cita cuya hora ya pasó con el tiempo no se bloquea por esto.
- **Fase 7:** `GET /api/appointments/doctors` lista los médicos activos
  del consultorio autorizado y nunca los de otro consultorio.

**Autenticación (Fase 5, `tests/auth.test.js`)**
- Login válido (`200`, sin `password_hash` en la respuesta, cookie de
  sesión y `csrfToken` presentes).
- Contraseña incorrecta, usuario inexistente y usuario desactivado
  responden los tres con el **mismo** mensaje genérico (`401`).
- Logout invalida la sesión (`204`; `GET /me` después responde `401`).
- Una sesión vencida en la tabla `sessions` se trata como no autenticada
  (`401`).
- El id de sesión se regenera en cada login (previene fijación de sesión).
- `GET /api/auth/me` con y sin sesión.
- Acceso a rutas protegidas sin sesión (`401`) y con sesión pero sin
  permiso (`403`).
- Rechazo de una petición mutante sin el token CSRF (`403`) y aceptación
  con el token correcto.
- Una cookie de sesión inválida/manipulada se trata como no autenticada.
- Límite de intentos de login: bloquea tras varios fallos (`429`) incluso
  con la contraseña correcta, y se libera al avanzar el reloj inyectado
  más allá de la ventana de bloqueo.

**RBAC y multiconsultorio (Fase 5, `tests/rbac.test.js`)**
- Un médico crea y lista sus propias citas.
- Un médico **no** puede leer, reprogramar, cancelar ni crear una cita
  para otro médico del mismo consultorio (`403` en los cuatro casos).
- Una secretaria gestiona citas de cualquier médico del consultorio.
- Una enfermera no tiene acceso a pacientes ni citas en esta fase (`403`).
- Un administrador solo (`admin`, sin otro rol) no obtiene acceso clínico
  automático (`403`).
- Un usuario con varios roles obtiene la unión de sus permisos (p. ej.
  `patients:delete` solo por tener `secretary` además de `doctor`).
- Un "médico independiente" (`admin`+`doctor`+`secretary`) tiene acceso
  clínico completo y su único consultorio se auto-selecciona al login.
- Cambiar a un consultorio autorizado actualiza el contexto activo;
  cambiar a uno no autorizado responde `403`.
- Aislamiento de pacientes entre consultorios usando sesiones reales
  (no el atajo de contexto DEMO).

**Notificaciones SSE (Fase 6, `tests/appointments.events.test.js`)**
- Conexión SSE autenticada, con el `Content-Type: text/event-stream`
  correcto.
- Rechazo sin sesión (`401`), sin consultorio autorizado (`403`) y sin el
  permiso `appointments:read` (nurse y admin solos, `403` en ambos).
- Se emite el evento correcto al crear, confirmar, reprogramar, cancelar y
  completar una cita (`appointment.created`/`updated`/`cancelled`/`completed`).
- No se emite ningún evento cuando la operación falla, ni un segundo
  evento duplicado al repetir una cancelación ya aplicada (idempotente).
- Aislamiento entre consultorios: una conexión de un consultorio nunca ve
  eventos de otro.
- Un médico recibe eventos de sus propias citas y **no** de las de otro
  médico del mismo consultorio (incluida una prueba con dos conexiones
  concurrentes reales, verificando que no hay cruce de datos).
- La conexión se cierra poco después de un logout, de la expiración de la
  sesión, o de un cambio de consultorio activo — detectado por la
  revalidación periódica (heartbeat), no solo al conectar.
- Limpieza de recursos al desconectar el cliente (el broker deja de tener
  ese suscriptor) y cierre ordenado de todas las conexiones abiertas al
  llamar `broker.closeAll()` (lo que hace `src/server.js` al recibir
  `SIGINT`/`SIGTERM`).
- Se envían heartbeats periódicos (comentarios SSE, sin datos).
- El payload de cada evento contiene exactamente las claves esperadas
  (`appointment_id`, `patient_id`, `doctor_id`, `status`, `occurred_at`) y
  nada más — ningún nombre, correo ni dato clínico.
- Reasignar una cita a otro médico no es una operación soportada
  (`doctor_id` sigue siendo inmutable en `PATCH`, `400`), así que no hay
  un escenario de "filtración entre agendas al reasignar" que probar más
  allá de confirmar que esa operación sigue rechazada.

**Documentación OpenAPI/Scalar (`tests/docs.test.js`)**
- El documento generado es `openapi: 3.0.3` y cubre exactamente las 11
  rutas reales (ni una de más, ni una inventada); toda operación declara
  al menos una respuesta.
- El documento pasa la validación completa de esquema de
  `@apidevtools/swagger-parser` (no solo "se parseó", sino "es un OpenAPI
  válido").
- Declara los esquemas de seguridad `sessionCookie` (cookie
  `medicontrol.sid`) y `csrfToken` (cabecera `X-CSRF-Token`).
- `GET /api/openapi.json` responde `200` con el documento; `GET /api/docs`
  responde `200 text/html` con la página de Scalar.
- Ambas rutas son públicas (no exigen sesión): se comprueba explícitamente
  que responden igual con el modo DEMO desactivado y sin ninguna cookie.
- Se pueden desactivar explícitamente (`enableDocs: false`) y, sobre todo,
  **se fuerzan a apagadas en `NODE_ENV=production`** aunque alguien pase
  `enableDocs: true` por error — mismo patrón de defensa en profundidad
  que el modo DEMO — mientras que `/api/health` sigue respondiendo.

**Resultado real de la última ejecución: 122/122 pruebas superadas**
(12 de la Fase 2 + 16 de pacientes (Fase 3) + 30 de citas (Fase 4) + 28 de
autenticación/RBAC (Fase 5) + 26 de notificaciones SSE (Fase 6) + 2 de
Fase 7 para `GET /api/appointments/doctors`, todas siguen aprobadas + 8
nuevas para la documentación OpenAPI/Scalar. Además se añadió una
aserción sobre `csrfToken` a una prueba existente de `/api/auth/me`, sin
aumentar el conteo de pruebas).

### Frontend

```bash
cd frontend
npm test              # Vitest, una sola pasada (equivalente a vitest run)
npm run build          # build de producción con Vite
```

Usa Vitest + Testing Library + jsdom (entorno configurado en
`vite.config.js`). `fetch` se reemplaza por un mock enrutado por
método+ruta (`src/test/mockApi.js`) — ninguna prueba de componente llama
al backend real; y `EventSource` (que jsdom no implementa) se sustituye
por un stub instrumentable (`src/test/fakeEventSource.js`) instalado
globalmente en `src/test/setup.js`.

Cobertura actual (30 pruebas, 6 archivos):

- **`AuthContext.test.jsx`**: recupera una sesión existente vía `/me`;
  arranca anónimo sin sesión válida; login correcto expone roles/permisos
  del consultorio activo; login incorrecto deja al usuario anónimo;
  logout limpia el estado en memoria.
- **`LoginPage.test.jsx`**: login válido y redirección al dashboard; error
  claro en credenciales inválidas; validación de campos obligatorios
  antes de llamar a la API.
- **`AppLayout.test.jsx`**: redirección a `/login` sin sesión (protección
  de rutas); selector de consultorio cuando hay varias membresías y
  ninguna activa, limitado exactamente a las autorizadas; contenido
  protegido visible con un consultorio ya activo.
- **`useAppointmentEvents.test.jsx`**: abre una sola conexión y reenvía
  los eventos parseados; no abre ninguna si está deshabilitado; cierra la
  conexión al desmontar (logout) y al cambiar de consultorio (abriendo
  una nueva, nunca ambas a la vez); nunca abre una segunda conexión en un
  re-render con las mismas dependencias; reporta un cierre fatal del
  servidor vía `onSessionInvalid`.
- **`PatientsPage.test.jsx`**: lista pacientes reales de la API; busca y
  muestra el estado vacío sin resultados; registra, edita y elimina un
  paciente (confirmación incluida); oculta las acciones de alta/edición/
  eliminación para un rol sin esos permisos (enfermera).
- **`AppointmentsPage.test.jsx`**: registra una cita completa (buscador de
  paciente, selector de médico, fecha futura); muestra un mensaje claro
  ante un `409` de horario ocupado; confirma, reprograma y cancela una
  cita; oculta las acciones para un rol sin `appointments:read`.

**Resultado real de la última ejecución: 30/30 pruebas superadas**, y
`npm run build` genera `frontend/dist` sin errores (~307 KB de JS antes de
gzip, ~96 KB después).

**Limitación honesta sobre los 20 puntos de verificación de la Fase 7:**
19 de los 20 (login correcto/incorrecto, recuperación de sesión, logout,
protección de rutas, pacientes y citas con sus flujos completos,
restricción por rol, selección de consultorio, actualización y
desconexión por SSE) están cubiertos por pruebas automatizadas reales
arriba. El punto 20 (diseño responsivo en 375/768/1440px) **no** tiene una
prueba automatizada — jsdom no ejecuta un motor de layout real — y esta
sesión no tuvo acceso a un navegador para verificarlo visualmente (ver
nota en [Accesibilidad y diseño responsivo](#accesibilidad-y-diseño-responsivo)).
Se construyó con CSS mobile-first y breakpoints explícitos, pero esa
pieza concreta queda pendiente de una confirmación visual.

### Probar el módulo manualmente (autenticación real)

1. En tu `.env` local, define `DEMO_MODE=false` (para ejercitar la rama de
   autenticación real en vez del atajo de pruebas) y `DEMO_USERS_PASSWORD`
   (solo para el script de siembra).
2. Siembra los usuarios ficticios y arranca el servidor:

```bash
npm run seed:demo
npm start
```

3. Inicia sesión como el "médico independiente" (un único consultorio, se
   auto-selecciona) y guarda la cookie y el token CSRF:

```bash
curl -i -c cookies.txt -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"medico.independiente@example.test","password":"<DEMO_USERS_PASSWORD>"}'
# copia el "csrfToken" de la respuesta
```

4. Usa esa cookie y ese token en el resto de peticiones:

```bash
CSRF="<csrfToken de la respuesta del login>"

# Crear paciente
curl -b cookies.txt -X POST http://localhost:3000/api/patients \
  -H "Content-Type: application/json" -H "X-CSRF-Token: $CSRF" \
  -d '{"first_name":"Ana","last_name":"Ejemplo","phone":"0991234567","email":"ana@example.test"}'

# Crear cita (doctor_id = tu propio id, que aparece en /api/auth/me)
curl -b cookies.txt -X POST http://localhost:3000/api/appointments \
  -H "Content-Type: application/json" -H "X-CSRF-Token: $CSRF" \
  -d '{"patient_id":1,"doctor_id":1,"starts_at":"2030-01-10T14:00:00Z","ends_at":"2030-01-10T14:30:00Z"}'

# Consultar perfil / listar / reprogramar / cancelar
curl -b cookies.txt http://localhost:3000/api/auth/me
curl -b cookies.txt "http://localhost:3000/api/appointments?status=scheduled"
curl -b cookies.txt -X PATCH http://localhost:3000/api/appointments/1 \
  -H "Content-Type: application/json" -H "X-CSRF-Token: $CSRF" -d '{"status":"confirmed"}'
curl -b cookies.txt -X DELETE http://localhost:3000/api/appointments/1 -H "X-CSRF-Token: $CSRF" -i

# Cerrar sesión
curl -b cookies.txt -X POST http://localhost:3000/api/auth/logout -H "X-CSRF-Token: $CSRF" -i
```

5. Para probar RBAC, repite el login con `doctora.demo@example.test`,
   `secretaria.demo@example.test`, `enfermera.demo@example.test` o
   `admin.demo@example.test` (mismo `DEMO_USERS_PASSWORD`) y compara las
   respuestas: la enfermera y el administrador puro deben recibir `403` en
   `/api/patients`/`/api/appointments`; la secretaria puede gestionar la
   agenda de la doctora; la doctora sola solo ve sus propias citas.

### Probar el módulo manualmente (atajo DEMO, sin login)

Con `DEMO_MODE=true` (valor por defecto fuera de producción) las rutas de
pacientes/citas no requieren sesión — útil para una demo rápida sin pasar
por login, pero recuerda que esta rama **no** existe en producción:

```bash
curl -X POST http://localhost:3000/api/patients -H "Content-Type: application/json" \
  -d '{"first_name":"Ana","last_name":"Ejemplo"}'
curl "http://localhost:3000/api/patients"
```

Para citas en este modo sigue haciendo falta un médico real en la base
(el contexto DEMO no crea usuarios): usa `npm run seed:demo` o inserta uno
a mano, igual que en fases anteriores.

No usar datos de pacientes ni citas reales: todo lo anterior es solo para
demostración académica local.
