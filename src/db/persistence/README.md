# Interfaz de persistencia (Unidad 4, Fase 1)

Prepara la arquitectura para incorporar MongoDB en Fase 2 **sin tocar**
SQLite ni los servicios de negocio todavía. Si buscas la auditoría
completa de despliegue (Netlify/Railway/Atlas), ese es otro documento;
esto es solo la pieza de persistencia.

## Qué existe hoy

```
Express API
    |
Services (auth/patients/appointments .service.js)   <- SIN CAMBIOS, Fase 1
    |
*.repository.js (SQL real, igual que siempre)         <- SIN CAMBIOS, Fase 1
    |
better-sqlite3 -> data/medicontrol.db
```

Los tres servicios de negocio **todavía llaman directamente** a sus
`*.repository.js`, exactamente como antes de esta fase. Lo que esta fase
agrega es una pieza **en paralelo**, construida y probada, lista para que
los servicios empiecen a usarla en Fase 2:

```
persistenceFactory.createPersistence({ driver, db })
    |
    +-- "sqlite" -> sqliteAdapter.js  -> delega en los *.repository.js reales
    +-- "mongo"  -> lanza "MongoDB adapter is not implemented yet"
    +-- otro     -> lanza "Unknown DB_DRIVER: ..."
```

`createApp()` (`src/app.js`) construye este adaptador en cada arranque y
lo expone en `app.get('persistence')`, pero ningún controlador ni
servicio lo consulta todavía. Es intencional — ver "Qué falta para
Fase 2" más abajo.

## Por qué el adaptador no duplica SQL

`sqliteAdapter.js` no contiene ninguna sentencia SQL. Cada uno de sus
métodos es una función de una línea que cierra sobre la conexión `db` y
reenvía la llamada a la función real en `auth.repository.js`,
`patients.repository.js` o `appointments.repository.js` — los mismos
archivos que ya existían, sin modificar ni una línea de su SQL. Si esos
repositorios cambian su consulta interna, el adaptador no necesita ningún
cambio.

## El contrato (`persistenceContract.js`)

Documenta, por nombre, los métodos que CUALQUIER adaptador (SQLite hoy,
Mongo en Fase 2) debe exponer, agrupados en tres namespaces que calcan
los tres módulos de negocio (`auth`, `patients`, `appointments`), más un
método transversal: `runInTransaction(work)`.

`checkContract()`/`assertImplementsContract()` validan esa forma en
tiempo de ejecución — se usan al construir el `SqliteAdapter` (falla
rápido si alguien rompe el contrato por accidente) y en
`tests/persistence.test.js`.

## Sync hoy, async en Fase 2 — la decisión que NO se toma todavía

better-sqlite3 es síncrono de punta a punta: cada método del adaptador
SQLite devuelve su valor directamente, nunca una Promise. El driver
oficial de MongoDB es asíncrono (`async`/`await` o Promises) de punta a
punta. Esto significa que el contrato actual, tal como está escrito, **no
puede ser cumplido por un futuro MongoAdapter sin cambiar su forma** — no
es un detalle de implementación, es incompatible por diseño entre los dos
motores.

La decisión que Fase 2 deberá tomar (y que esta fase deliberadamente NO
toma, para no migrar servicios dos veces) es: **todos los adaptadores
pasan a ser asíncronos a la vez**, incluido el SQLite — no se mezclan
métodos síncronos y asíncronos en el mismo contrato según el motor. En la
práctica, esto quiere decir que en Fase 2:

- Cada método de `persistenceContract.js` empieza a documentarse como
  `Promise<T>` en vez de `T`.
- `sqliteAdapter.js` envuelve sus llamadas síncronas actuales en
  `Promise.resolve(...)` (o funciones `async`) — trivial, sin cambiar su
  comportamiento interno.
- Los tres servicios de negocio (hoy código síncrono) pasan a usar
  `await` en cada llamada a la persistencia. **Este es exactamente el
  trabajo que esta fase documenta como pendiente, no el que resuelve.**

### Dependencia directa de better-sqlite3 en el servicio (el caso que más importa)

`appointments.service.js` (`createAppointment`, `updateAppointment`) no
pasa por ningún repositorio para sus transacciones: llama directamente
`db.transaction(() => { ... }).immediate()`, un API exclusivo de
better-sqlite3. Es la dependencia directa más importante detectada en
toda la base de código, porque:

1. Es síncrona — `.immediate()` bloquea hasta que la transacción
   confirma, no hay ningún `await`.
2. `.immediate()` adquiere el bloqueo de escritura del archivo ANTES de
   leer, que es precisamente lo que hoy evita que dos conexiones
   confirmen dos citas solapadas al mismo médico (ver
   `appointments.repository.js#hasOverlap`).
3. MongoDB no tiene un equivalente directo de "tomar el bloqueo de
   escritura de toda la base antes de leer". Sus transacciones
   multi-documento dan aislamiento *snapshot*, que **no** impide que dos
   transacciones concurrentes lean "sin solapamiento" y confirmen ambas
   — una transacción Mongo, por sí sola, **no reemplaza** lo que
   `.immediate()` hace hoy.

`runInTransaction(work)` ya existe en el contrato (delega en
`db.transaction(work).immediate()`, sin cambiar su comportamiento) para
que Fase 2 tenga, desde ya, un único punto de extensión donde introducir
el mecanismo de bloqueo por médico que esa migración necesitará (p. ej.
un documento `doctor_schedule_locks` por médico, actualizado con
`findOneAndUpdate` antes de comprobar solapamiento) — **ese mecanismo no
se implementa en esta fase**, solo se deja documentado el lugar exacto
donde debe vivir.

## Qué falta para Fase 2 (explícitamente fuera de esta fase)

- **MongoAdapter** real, implementando el mismo contrato de forma
  asíncrona, con los índices y el mecanismo de bloqueo por médico.
- **Migrar los tres servicios** para que llamen a `persistence.auth.*` /
  `persistence.patients.*` / `persistence.appointments.*` en vez de
  importar sus `*.repository.js` directamente — hoy siguen haciendo esto
  último, sin cambios.
- **SessionStore para Mongo** (p. ej. `connect-mongo`), seleccionado por
  el mismo `DB_DRIVER` — hoy `src/app.js` sigue instanciando
  `SqliteSessionStore` de forma incondicional, porque es el único driver
  que puede llegar a ejecutarse en esta fase.
- Dos usos de SQL directo fuera de los repositorios, ambos exclusivos de
  entornos de desarrollo/pruebas y fuera del alcance de esta interfaz a
  propósito: `scripts/seedDemoUsers.js` (siembra manual, nunca corre en
  producción) y `demoContext.js#ensureDemoClinic` (modo DEMO, ya forzado
  a `false` en producción). Ninguno de los dos pasa por el contrato de
  persistencia ni necesita hacerlo todavía.
