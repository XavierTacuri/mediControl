# Interfaz de persistencia (Unidad 4 — Fase 1 diseñó el contrato; Fase 2 lo implementa para Mongo)

Dos motores reales detrás de la misma interfaz, elegidos por `DB_DRIVER`.
Si buscas la auditoría de despliegue (Netlify/Railway/Atlas), ese es otro
documento; esto es solo la pieza de persistencia.

## Arquitectura actual

```
Express API
    |
Services (auth/patients/appointments .service.js)
    |
Persistence Interface (persistenceContract.js) — TODO método -> Promise
    |
    +-- DB_DRIVER=sqlite -> sqliteAdapter.js  -> *.repository.js (SQL real) -> better-sqlite3
    +-- DB_DRIVER=mongo  -> mongoAdapter.js   -> driver oficial de MongoDB
    +-- cualquier otro   -> "Unknown DB_DRIVER: ..." (falla al iniciar)
```

Los tres servicios de negocio llaman a `persistence.*` — ya NO importan
sus `*.repository.js` directamente (eso solo lo hace `sqliteAdapter.js`,
la única capa que sigue sabiendo SQL). Ningún servicio sabe si detrás hay
SQLite o MongoDB.

## El contrato es asíncrono para los dos motores, sin excepción

better-sqlite3 sigue siendo 100% síncrono por debajo — `sqliteAdapter.js`
solo envuelve cada llamada en una función `async` para que los servicios
tengan una única forma de llamar a la persistencia
(`await persistence.x.y(...)`) sin preguntar antes qué motor está activo.

Namespaces: `auth`, `patients`, `appointments`, `sessions` (nuevo en
Fase 2 — ver más abajo), más dos miembros transversales: `runInTransaction`
y `close`.

`checkContract()`/`assertImplementsContract()` (persistenceContract.js)
validan la forma en tiempo de ejecución; ambos adaptadores se
autovalidan al construirse.

## Por qué las citas NO usan un callback `work(tx)` genérico

Fase 1 dejaba abierta la posibilidad de que `runInTransaction(work)`
recibiera un `work` async compartido entre motores. Al implementar Mongo
de verdad, esa idea resultó **insegura para SQLite**: better-sqlite3
exige que la función pasada a `db.transaction()` sea estrictamente
síncrona. Si fuera `async` (necesario para que el mismo código sirviera
también para Mongo, con `await` real), better-sqlite3 confirmaría la
transacción en el instante en que esa función devuelve una Promise
PENDIENTE — es decir, ANTES de que su lógica real se ejecute. No hay
ninguna forma segura de compartir un callback entre un motor que exige
sincronía total y otro que exige asincronía real; esto no es una
limitación de implementación, es un choque de contratos del lenguaje.

La solución: dos operaciones ATÓMICAS de alto nivel, específicas del
dominio, en el namespace `appointments`:

- `createAppointmentAtomic({ clinicId, patientId, doctorId, startsAt, endsAt })`
- `updateAppointmentAtomic({ id, clinicId, doctorId, fields, isRescheduling, startsAt, endsAt })`

Cada adaptador implementa el flujo COMPLETO de la sección 12 (bloquear
médico, comprobar solapamiento, validar referencias, escribir) con su
propio mecanismo nativo — `sqliteAdapter.js` usa exactamente el patrón de
Fase 1 (`db.transaction(fnSíncrona).immediate()`, ahora también validando
referencias dentro); `mongoAdapter.js` usa `session.withTransaction()`
con bloqueo por médico y reintentos acotados (ver más abajo). Ninguna
regla de negocio se duplica entre los dos: ambos importan las mismas
funciones puras de
`src/modules/appointments/appointments.rules.js` para decidir "¿es
válido?" — solo la forma de LEER los datos (síncrona vs. ligada a una
sesión Mongo) es distinta.

`runInTransaction(work)` sigue existiendo (heredado de Fase 1, sin
cambios de contrato) para operaciones de un solo paso; **las citas no lo
usan**, por la razón de arriba.

## Namespace `sessions` (nuevo)

`appointments.events.js` (revalidación SSE) y el almacén de sesiones
necesitaban una forma de preguntar "¿esta sesión sigue viva?" sin saber
qué motor hay detrás. `sessions.findActiveSessionBySid(sid)` devuelve los
datos de sesión YA PARSEADOS, o `undefined` si no existe o venció.

## MongoDB — colecciones, índices, identificadores

Documentos con los MISMOS nombres de campo que las columnas SQLite
(`clinic_id`, `starts_at`, `password_hash`...) — sin esa correspondencia,
cada lectura/escritura necesitaría un mapeo, puro trabajo repetido sin
beneficio (sección 16: "no introducir diferencias de formato").

| Colección | Rol | `_id` |
|---|---|---|
| `clinics` | Consultorios | entero (contador) |
| `users` | Usuarios | entero (contador) |
| `memberships` | Rol por consultorio | `${clinic_id}:${user_id}:${role}` — la unicidad de `_id` reemplaza `UNIQUE(clinic_id,user_id,role)` sin índice adicional, y da lookup O(1) para "¿tiene este rol en este consultorio?" |
| `patients` | Pacientes | entero (contador) |
| `appointments` | Citas | entero (contador) |
| `sessions` | Sesión HTTP | el `sid` (string) |
| `doctor_schedule_locks` | Mutex por médico | el `id` del médico |
| `counters` | `{_id:'<coleccion>', seq:N}` | nombre de la colección |

**Identificadores (sección 8):** `_id` ES el id público numérico — nunca
un ObjectId traducido. El contador se incrementa con
`findOneAndUpdate($inc)` SIEMPRE dentro de la misma transacción que la
inserción: si la inserción falla y la transacción revierte, el contador
también revierte (demostrado por la prueba "rollback real" de
`tests/mongo/concurrency.test.js`, que comprueba que incluso el
incremento del documento de bloqueo se deshace). El contrato HTTP
(rutas, Zod, tests, frontend-vue) no se tocó: sigue recibiendo y
devolviendo enteros.

**Índices** (`mongoIndexes.js`, sección 7): email único, `(clinic_id,
user_id)`/`(clinic_id,role)` en memberships, `clinic_id` en patients,
`clinic_id`/`doctor_id`/`patient_id`/`(clinic_id,status,starts_at)` en
appointments, el espejo del índice parcial de SQLite
`(doctor_id,starts_at,ends_at) WHERE status IN (scheduled,confirmed)`, y
un índice TTL real sobre `sessions.expires_at` (Mongo expira la fila
solo, sin la limpieza perezosa que SQLite necesita). **Ninguno de estos
índices, por sí solo, impide un solapamiento** — eso es exactamente lo
que resuelve el punto siguiente.

## Prevención de solapamientos bajo concurrencia real (sección 12)

Mongo no tiene un equivalente de "tomar el bloqueo de escritura de todo
el archivo antes de leer" (lo que `.immediate()` da gratis en SQLite). El
mecanismo implementado:

1. `createAppointmentAtomic`/`updateAppointmentAtomic` abren una
   transacción (`session.withTransaction`, `readConcern:'snapshot'`,
   `writeConcern:{w:'majority'}`).
2. Actualizan (con `upsert`) el documento `doctor_schedule_locks` del
   médico — esto SERIALIZA a cualquier otra transacción concurrente que
   toque al MISMO médico, incluso la primera vez que ese médico agenda
   algo (no hace falta que el documento exista de antemano).
3. Comprueban solapamiento, validan referencias (paciente/médico), y
   escriben — en ese orden exacto, dentro de la misma transacción.
4. Un conflicto de ESCRITURA técnico (`TransientTransactionError` —
   WriteConflict contra el documento de bloqueo) se reintenta, acotado a
   5 intentos, con una pequeña espera aleatoria entre cada uno
   (`mongoAdapter.js#runTransactional`). Un conflicto de NEGOCIO
   (solapamiento real, `ConflictError`) nunca se reintenta — se propaga
   de inmediato como el 409 que es. La distinción es automática: nuestros
   propios errores nunca llevan la etiqueta `TransientTransactionError`
   que el driver usa para decidir si reintentar.

Probado contra un MongoDB real (replica set de un nodo, nunca un mock) en
`tests/mongo/concurrency.test.js`: dos reservas simultáneas del mismo
médico/horario (una gana, una 409, cero solapadas), solapamientos
parciales, intervalos adyacentes (sin conflicto), médicos distintos (sin
interferencia), citas canceladas (nunca bloquean), reprogramaciones
simultáneas, rollback real, y 25 intentos concurrentes repartidos entre
DOS conexiones `MongoClient` independientes (simulando dos instancias de
servidor) con exactamente un ganador.

## Sesiones Mongo

`src/middlewares/mongoSessionStore.js` — store propio (no
`connect-mongo`) con la MISMA interfaz mínima que `SqliteSessionStore`,
elegido por el mismo `DB_DRIVER` en `persistenceFactory.js`. Por qué no
`connect-mongo`: la revalidación SSE necesita leer la sesión directamente
con una forma de documento conocida; un store propio da esa garantía sin
depender del esquema interno (no públicamente estable) de una librería de
terceros. Única diferencia de formato frente a SQLite (documentada,
invisible para cualquier cliente HTTP): `data` se guarda como documento
BSON nativo, no como texto JSON, y `expires_at` es un `Date` real (para
que el índice TTL funcione), no un epoch numérico.

## Qué sigue sin tocar (a propósito)

- **`scripts/seedDemoUsers.js`** y **`demoContext.js#ensureDemoClinic`**
  siguen usando SQL directo — ambos exclusivos de desarrollo/pruebas, ya
  forzados a `sqlite`/desactivados en producción. `createApp()` ahora
  rechaza explícitamente `demoMode:true` combinado con `DB_DRIVER=mongo`
  (mensaje claro, no un `TypeError`) — las pruebas de Mongo usan sesiones
  reales, igual que `tests/rbac.test.js` ya hacía para SQLite.
- **CORS, cookies cross-origin, SameSite** — sin cambios; es trabajo
  explícito de la Fase 3 (Netlify/Railway/Atlas), no de esta.
- **Redis / broker SSE multi-instancia** — el broker sigue siendo en
  memoria, de un solo proceso; documentado como límite conocido, no
  resuelto aquí (sección 15).

## Cómo correr `tests:mongo`

```
npm run test:mongo
```

Levanta un MongoDB real efímero por archivo de prueba
(`mongodb-memory-server`, replica set de un nodo — las transacciones
exigen replica set, un Mongo standalone no las admite) y lo apaga al
terminar; no toca ninguna base de datos real ni requiere credenciales
personales. La PRIMERA vez descarga un binario de `mongod` (~80 MB); si
tu entorno bloquea scripts de instalación de paquetes, ejecuta antes
`npm approve-scripts mongodb-memory-server` (ver `package.json`, campo
`allowScripts` — ya aprobado en este repositorio). Si el binario no
puede descargarse (sin red), los archivos de `tests/mongo/` OMITEN sus
pruebas con un mensaje explícito en vez de fallar de forma confusa o
fingir un resultado en verde.
