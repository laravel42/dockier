# Salida de Supabase → Neon + PostgREST + auth propio

Estado vivo del trabajo. Marca `[x]` sólo lo verificado, no lo escrito.

## Objetivo

Dejar de usar Supabase (base de datos y Auth) sin que se rompa nada del producto.
Destino: **Neon Postgres** como base, **PostgREST auto-hospedado** como capa de
consulta (para no reescribir 423 cadenas `.from()`), y **autenticación propia**
por OTP sobre Resend.

## Decisiones tomadas

| # | Decisión | Elegido |
|---|---|---|
| D1 | Capa de consulta | **PostgREST auto-hospedado** delante de Neon. Los 423 call sites, `types.ts` y los 70 archivos de test con mocks quedan intactos. Descartada la Neon Data API: no tiene equivalente de service role, autoriza sólo por GRANT+RLS y es un endpoint público en internet |
| D2 | Usuarios en producción | **No hay**. El corte de auth es indoloro: nadie tiene contraseña real (sólo OTP por email) y el login con password es sólo de desarrollo |
| D3 | RLS | **Borrar las políticas** y los helpers `is_member_of()` / `is_member_of_text()` y el event trigger `rls_auto_enable()`. RLS queda activado sin políticas: deniega todo salvo al propietario de las tablas, que es quien se conecta. Mismo nivel de protección real que hoy |
| D4 | Tabla `profiles` | **Borrar**. Sólo existía para el trigger `on_auth_user_created` sobre `auth.users`, y su único consumidor es `scripts/seed-admin.ts` |
| D5 | Ledger de migraciones | **Renombrar** `supabase_migrations.schema_migrations` → `dockier_migrations.schema_migrations`, agnóstico del proveedor. Hay que actualizar `shared/database/migration-state.ts` en el mismo commit o `/readyz` se degrada |
| D6 | Better Auth | **No ahora**, pero el diseño de la tabla de OTP y de `provisionSession` debe permitir enchufarlo después sin rehacerlos. La app ya es dueña de su JWT, su 2FA TOTP, sus roles y sus membresías; Better Auth entraría sólo como proveedor de identidad (OAuth / passkeys / SSO), nunca como sustituto del modelo de permisos |

## Conexiones

- **Neon** (destino): proyecto `ep-holy-voice-bgfvmmc7`, región **`eu-central-1`**,
  Postgres **18.7**, rol `neondb_owner`, base `neondb`.
  - Runtime → URL `-pooler` (`DATABASE_URL`). Migraciones → URL directa (`MIGRATE_URL`).
  - Las dos aceptan TLS **verificado**.
- **Supabase** (origen, sólo lectura): `aws-0-eu-west-1.pooler.supabase.com`,
  Postgres **17.6**. No se borra nada allí hasta que el corte esté verificado.
- Hubo un primer proyecto Neon en `us-east-2` para ensayar el procedimiento,
  descartado por región y **ya eliminado** (2026-12-08). No queda ninguna copia
  suelta de los datos en Neon.

## Estado del corte, medido el 2026-12-08

- **No hay backend desplegado.** `https://dockier-api-production.up.railway.app/healthz`
  responde `404 Application not found` del borde de Railway, así que ahora mismo no
  existe el servicio. Eso convierte "declarar el servicio PostgREST" en parte de un
  despliegue nuevo, no de una modificación.
- **Neon ya va por delante de Supabase y es la base autoritativa.** Neon tiene 135
  despliegues, 34 scans y 7191 findings; Supabase 133, 32 y 6272. La diferencia son
  los dos despliegues reales y los dos scans de la verificación. **No se debe volver
  a copiar desde Supabase**: borraría ese trabajo.
- **La copia fue una foto, y Supabase siguió recibiendo escrituras ~50 minutos
  después.** `repo_cache` y `stats_cache` tienen filas posteriores, escritas por el
  contenedor `backend` del compose que seguía en pie con el `.env` antiguo hasta que
  se paró. Son tablas de caché y se regeneran, así que no hay pérdida — pero la
  lección es que una copia en caliente no es un corte.

## Riesgo nuevo: local y producción compartirían una sola base

Hoy el `.env` local apunta al único proyecto Neon. En el momento en que Railway
apunte al mismo, cualquier script local vuelve a escribir en producción — exactamente
el peligro que ya estaba registrado para la época de Supabase. **Las ramas de Neon son
la solución** y son copias instantáneas: una rama para desarrollo, la principal para
producción. Decidirlo antes de desplegar, no después.

## Pendiente de Oscar (no lo hago yo)

- [ ] **Servicio PostgREST en Railway.** Se declara cuando despleguemos, no antes.
      Segundo servicio en el mismo proyecto, hablando por red privada, nunca
      expuesto a internet.
- [ ] **Subir las variables al Cloudflare Secrets Store** (`pnpm secrets:push`) y
      retirar las cuatro de Supabase. También en el momento del despliegue. Las que
      cambian: `DATABASE_URL` y `MIGRATE_URL` pasan a Neon; se retiran `SUPABASE_URL`,
      `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` y `SUPABASE_SERVICE_ROLE_KEY`.
- [ ] **No borrar nada en Supabase** hasta que el corte esté verificado en
      producción. Sigue siendo el único sitio con los datos originales intactos.

## Preguntas abiertas

- [x] **Región.** Resuelta: proyecto recreado en `eu-central-1` (Fráncfort), junto a
      Supabase en `eu-west-1`. La región de un proyecto Neon es inmutable, así que se
      decidió antes de escribir código de aplicación.
- [ ] **Región de Railway.** Sigue sin confirmarse. `eu-central-1` es la apuesta
      correcta si el backend está en Europa; si estuviera en Estados Unidos, la
      elección es ahora la equivocada y conviene saberlo antes de la fase 2.
- [x] **PostgREST contra Postgres 18.** Resuelta y D1 queda confirmada. PostgREST
      **16.7** conecta con Neon 18.7 por el pooler y carga las 46 relaciones, 41
      relaciones entre tablas y 18 RPC. Probado contra `@supabase/postgrest-js`
      apuntado al contenedor, con la semántica de la que depende el backend:
      `PGRST116` en `single()` sin fila, `null` en `maybeSingle()`, `count: exact`,
      `range`, el tope silencioso de 1000 filas, `23505` en violación de unicidad,
      `.or()`, `upsert` con `onConflict`, `delete` con `count: exact` a cero filas y
      una RPC. Las once comprobaciones pasan.
      Configuración verificada: `PGRST_DB_SCHEMAS=public`,
      `PGRST_DB_ANON_ROLE=neondb_owner` (que tiene `rolbypassrls`),
      `PGRST_DB_MAX_ROWS=1000`.

---

## Fase 0 — Base en Neon, sin tocar producción ✅

- [x] `pg_dump` de Supabase (esquema + datos del schema `public`) en `dumps/`,
      ignorado por git
- [x] Runner de migraciones SQL plano (`infra/setup-external-db.sh`) que sustituye a
      `supabase db push`, escribiendo en el ledger de D5 con el mismo formato de
      versión. Sólo necesita `psql`. Conserva `--dry-run` y la confirmación
      interactiva, y adopta el ledger de Supabase una única vez para no repetir una
      historia ya aplicada
- [x] `infra/db/bootstrap-legacy-compat.sql`: el mínimo de la superficie Supabase
      (roles `anon`/`authenticated`/`service_role`/`postgres`/`supabase_admin`,
      `auth.users`, `auth.uid()`) para que las 85 migraciones puedan reproducirse sin
      editarlas. Se aplica sólo con el ledger vacío
- [x] Las 85 migraciones aplicadas en Neon desde cero
- [x] **Esquema validado contra el real de Supabase**: 410 columnas, 145 índices y
      los constraints `c`/`f`/`p`/`u` (13/57/46/13) coinciden 1:1. La única
      diferencia son 347 constraints `NOT NULL` que Postgres 18 materializa en el
      catálogo, y que `pgcrypto` queda en `public` en Neon y en `extensions` en
      Supabase (sólo se usa `gen_random_uuid`, que es nativo desde PG 13, así que la
      extensión es vestigial y se puede quitar)
- [x] `infra/db/copy-data-from-legacy.sh`: copia de datos reutilizable para ensayar
      el corte. Quita y repone las 57 FKs alrededor de la carga (Neon no permite
      `session_replication_role` ni `pg_restore --disable-triggers`), desactiva el
      trigger `on_auth_user_created` durante la carga de `auth.users` y aborta si los
      recuentos no cuadran
- [x] Datos copiados: los recuentos coinciden en las 46 tablas, y las 57 FKs
      revalidaron todas las filas al reponerse
- [x] Las 5 RPC responden en Neon con datos reales
- [x] `.env` local apuntando a Neon; la URL de Supabase queda como
      `LEGACY_SUPABASE_DB_URL`, sólo para los volcados
- [x] `.gitignore`: `.env.*` ignorado con `!.env.example`. Sólo `.env` y `.env.local`
      lo estaban, así que un `.env.bak` quedaba rastreable
- [x] `getPostgresConnectionConfig`: `rejectUnauthorized: true`. Existía en `false`
      por la cadena del pooler de Supabase; con Neon el certificado valida
      (comprobado contra la base en vivo), así que mantenerlo era una rebaja
      gratuita. También normaliza `channel_binding`, que `pg` no implementa
- [x] D5 aplicado: `migration-state.ts` lee `dockier_migrations.schema_migrations`
- [x] `pnpm backend:typecheck` limpio; suite completa en verde (260 archivos,
      2857 tests)
- [x] **Procedimiento repetido de cero sobre el proyecto definitivo de
      `eu-central-1`**, que es la prueba real de que el utillaje sirve: las 85
      migraciones en una sola pasada sin un error, la copia de datos sin
      intervención, y las mismas validaciones (410 columnas, 145 índices, 129
      constraints reales, **0 diferencias** contra Supabase; recuentos iguales en las
      46 tablas)
- [x] Las RPC comprobadas en el proyecto definitivo: `open_findings_total` → 2973,
      `latest_scans_for_projects`, `actionable_finding_counts`, `list_tenant_users`
- [x] **pg-boss arranca contra Neon**: crea su esquema, encola y consume un trabajo
      con TLS verificado. Es el único componente que ya usa `DATABASE_URL` hoy
- [x] La afirmación del comentario que sustituí está comprobada, no es folclore: el
      pooler de Supabase rechaza TLS verificado con `self-signed certificate in
      certificate chain`, y Neon lo acepta. La rebaja de seguridad era real y
      specífica de Supabase

## Fase 1 — Autenticación propia ✅

- [x] `0099_email_otps.sql`: tabla de códigos. `email` como PRIMARY KEY, así que una
      dirección tiene como máximo un código vivo y pedir uno nuevo invalida el
      anterior. Guarda el hash bcrypt, el propósito (`sign_in` no crea cuenta,
      `sign_up` sí), el nombre y el nombre del workspace recogidos en el alta, el
      contador de intentos y la caducidad. RLS activado sin política
- [x] `domain/email-otp.ts`: 6 dígitos con `randomInt`, 10 minutos, 5 intentos, un
      solo uso, envío por Resend. El código no se escribe en el log a ningún nivel.
      Sin `RESEND_API_KEY` falla en producción y en desarrollo cae al log
- [x] `0100_drop_supabase_auth_coupling.sql`: retira las políticas RLS,
      `is_member_of*()`, el event trigger `ensure_rls`, `profiles` con su trigger y
      su función, las 4 FKs a `auth.users`, el esquema `auth`, los roles shim y
      `pgcrypto`. **Se guarda a sí misma**: se niega si el esquema `auth` tiene más
      de una tabla (sería el de Supabase de verdad y borrarlo destruiría las
      cuentas), si alguna cuenta existe sólo en `auth.users`, o si algún id
      almacenado no es un UUID
- [x] `/auth/register/start` y `/auth/passwordless/start` emiten el código. El
      segundo responde **lo mismo para una dirección desconocida y no emite código**:
      la llamada a Supabase que sustituye informaba de que no existía la cuenta, lo
      que convertía un endpoint sin autenticar en un modo de enumerar usuarios
- [x] `/auth/passwordless/verify` ya no acepta `type`. Llevaba el
      `"email" | "magiclink" | "signup"` de Supabase, de modo que el cliente
      declaraba en la verificación si era un alta; ahora lo decide el código
      emitido. Zod descarta el campo, así que el frontend sigue funcionando sin
      cambios
- [x] `/auth/password/login` (sólo dev): bcrypt contra `users.password_hash`
- [x] `users.domain`: creación y borrado con **una sola escritura** en lugar de dos.
      Desaparece la compensación que, al fallar, dejaba una dirección inutilizable
      para siempre. El borrado descarta además el código pendiente de esa dirección,
      que si no iniciaría sesión como un usuario inexistente y lo recrearía
- [x] `seed-admin.ts`: una búsqueda en lugar de tres (`profiles`, `users` y hasta 20
      páginas de `auth.admin.listUsers`). Ya no inventa una contraseña aleatoria que
      nadie podía usar
- [x] **`users.id` pasa de TEXT a UUID.** Lo declaró TEXT la 0005 mientras todos sus
      valores venían de `auth.users`, que es UUID; nunca tuvieron que coincidir
      porque las FKs apuntaban a `auth.users` y no a esta columna. Al repuntarlas,
      Postgres no referencia una clave TEXT desde una columna UUID.
      `project_activity.user_id` se convierte con ella
- [x] 12 tests nuevos del flujo de códigos: caducidad, techo de intentos, un solo
      uso, código malformado, reemplazo al reemitir, fallo de envío, y que el mensaje
      de error no distingue una dirección desconocida de un código incorrecto
- [x] Suite completa y typecheck de los dos paquetes en verde (261 archivos,
      2869 tests)

### Decisión de diseño que conviene recordar

El upsert de `provisionSession` conflicta por `email` y no por `id`, con
`ignoreDuplicates`. Por dos razones: el id se genera en el momento para una cuenta
nueva, así que conflictar por él insertaría una segunda fila para la misma
dirección; y el `name` de quien vuelve a entrar ya no se sobrescribe con lo que
dijera el formulario de alta.

## Fase 2 — Capa de consulta ✅ (local)

- [x] Servicio `postgrest` en `docker-compose.yml` (`postgrest/postgrest:v16.7`),
      publicado en 3010 para que `pnpm backend:dev` lo alcance
- [x] `shared/supabase/client.ts`: `createClient` → `PostgrestClient` de
      `@supabase/postgrest-js`. Los 442 `supabaseAdmin.from(...)`, `types.ts` y los
      70 archivos de test con mocks **no se tocaron**
- [x] `@supabase/supabase-js` desinstalado. Cero referencias a Supabase en el código
- [x] `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` y
      `SUPABASE_SERVICE_ROLE_KEY` fuera del schema zod, de `createTestEnv()` y de los
      tres tests que las escribían a mano. `shared/supabase/keys.ts` eliminado.
      Entran `POSTGREST_URL`, `POSTGREST_JWT_SECRET` y `POSTGREST_ROLE`
- [x] **El cliente se construye en el primer uso, no al importar.** La versión
      anterior llamaba a `createClient(env.SUPABASE_URL, …)` al cargar el módulo, y
      ESM evalúa los imports antes del cuerpo del archivo que importa: cualquier
      cosa que llegara a ese módulo, aunque fuera indirectamente, lanzaba "Config
      not initialized" antes de que `initConfig()` pudiera correr. `seed-admin.ts` y
      `backfill-secret-encryption.ts` lo esquivaban construyendo su propio cliente,
      y un test unitario que importara un módulo de dominio fallaba en el import sin
      ejecutar un solo test. Un Proxy lo resuelve de una vez y deja intactos los 442
      call sites
- [x] Verificado de punta a punta con el backend corriendo: `/healthz`, `/readyz`
      (`queue: ready`, `migrations: ready`), demo-login, `/auth/me` con 28 permisos
      resueltos, y el listado de proyectos sirviendo los datos reales
- [x] pg-boss procesa trabajos (`heartbeat-check`, `cert-poll`) contra Neon
- [x] `pnpm typecheck` y la suite completa en verde (261 archivos, 2869 tests)
- [ ] **Pendiente: Railway.** Declarar el servicio PostgREST, sin dominio público, y
      subir las variables. Es lo único que falta de esta fase
- [x] `shared/supabase/` **fusionado en `shared/database/`**, que ya existía con
      `postgres.ts`, `queue.ts` y los dos de migraciones. Mismo nivel de
      anidamiento, así que ningún import relativo interno cambió. 180 archivos de
      rutas corregidas
- [x] `supabaseAdmin` → **`dbClient`** en 158 archivos. Descartado `db` como nombre:
      hay 19 declaraciones locales con ese nombre, seis de ellas `const db =
      supabaseAdmin`, que se habrían convertido en `const db = db`. `dbClient` no
      colisiona con nada

### Autenticación de PostgREST — dos cosas que verificar si se toca

- **No hay `PGRST_DB_ANON_ROLE`, y es a propósito.** Al configurarlo, PostgREST
  sirve peticiones sin token como ese rol, y el rol que este backend necesita es el
  propietario de las tablas. Comprobado durante el trabajo: con la variable puesta,
  un `curl` sin token respondía **200** y listaba los proyectos. Sin ella, una
  petición sin token es 401 y el rol sale sólo del claim firmado.
- **El token es un JWT con claim `role` y sin `exp`.** Es una credencial de servicio
  estática que vive donde la contraseña de la base; una que caduque exigiría
  maquinaria de refresco sin ganar nada. Firmado con `POSTGREST_JWT_SECRET`, que es
  distinto de `JWT_SECRET` para que rotar el acceso a la base no cierre la sesión de
  todos los usuarios, ni al contrario.

### La trampa de la interpolación de compose

`PGRST_DB_URI` está duplicada en `.env` en vez de escribirse `${DATABASE_URL}` en el
compose. Compose resuelve una interpolación **desde el shell antes que desde el
`.env`**, así que `${DATABASE_URL}` tomó un valor obsoleto que quedaba en el shell y
apuntó el contenedor a la base de Supabase antigua — que respondió, y eso es lo que
lo hace peligroso: PostgREST arrancó, sirvió datos y sólo el número de versión en su
log (17.6 en vez de 18.7) delataba el destino. Es la misma lección que el `source
.env` de `infra/setup-external-db.sh`, por otra vía.

## Fase 3 — Limpieza ✅

- [x] `@supabase/supabase-js` y el CLI `supabase` desinstalados. Cero coincidencias
      en `package.json`
- [x] Scripts muertos del `package.json` raíz fuera: `supabase`, `db:link`,
      `db:reset`, `secrets:push:supabase`. Quedan `db:migrate` y `db:push`, ambos
      apuntando al runner propio
- [x] **`supabase/` ya no existe como directorio.** `supabase/migrations/` →
      `migrations/` en la raíz (lo que el propio README pedía), `reset-db.sql` →
      `infra/db/`, y `config.toml` borrado: sólo contenía el id del proyecto Supabase
- [x] Rutas actualizadas en el runner, el generador del manifest, su test y el
      manifest generado. `pnpm db:migrate --dry-run` encuentra las 87 y reporta al día
- [x] `AGENTS.md`, `README.md`, `backend/README.md`, `PRODUCT.md`, `DESCRIPTION.md`,
      `migrations/README.md`, `migrations/legacy-index.md` y los cinco documentos de
      arquitectura: corregido lo que afirmaba que la base era Supabase, que el acceso
      iba por `@supabase/supabase-js` o que el login era Supabase Auth
- [x] `db:reset` ya no existe como script. En su lugar, `migrations/README.md`
      documenta `psql "$MIGRATE_URL" -f infra/db/reset-db.sql`, explícito porque es
      destructivo y el script corto apuntaría a lo que dijera `.env`
- [x] Suite completa y typecheck en verde tras el renombrado (261 archivos,
      2869 tests), y el backend en marcha sigue respondiendo: `/readyz` ready,
      demo-login 200, `/projects` 200

### Lo que mantiene el nombre "supabase" a propósito

- `@supabase/postgrest-js`: es el cliente de PostgREST, no de Supabase. PostgREST es
  un proyecto independiente. Neon publica un fork (`@neon/postgrest-js`) si algún día
  interesa cambiarlo, pero la API es la misma y el cambio no aportaría nada hoy
- `migrations/legacy-index.md`: los nombres de archivo originales del CLI de Supabase,
  conservados como registro de procedencia
- `frontend/src/data/devicon-manifest.ts` y los dos de `DeployWizard`: Supabase como
  **tecnología que el producto detecta y despliega**. No es acoplamiento nuestro
- `migrations/0093` y `0100`: historia del esquema, no se editan
- Los `.kiro/specs/` de trabajos ya cerrados

## Fase 4 — Verificación

- [x] Suite completa y typecheck de los dos paquetes (261 archivos, 2869 tests)
- [x] E2E de Playwright: **21 pasan** (`--workers=1`)
- [x] `/readyz` responde `ready`, con `migrations: ready` validando el ledger de D5
- [x] **Un scan de seguridad completo contra Neon**: proyecto
      `builder42-landing-astro`, 757 archivos, completado en ~100 s con **814
      findings** escritos (427 warning, 215 error, 172 info). Leídos de vuelta por la
      API (`GET /scans/:id` y `/findings`) con los datos correctos. Es el camino que
      más escribe en la base y el que más ejercita el paginado y `updateScanProgress`
- [x] **El motor SonarQube también**, en un scan aparte con los demás motores
      apagados: 105 findings con prefijo `sonar.typescript:`, el proyecto temporal
      (`scan-<scanId>`) borrado de SonarQube al terminar y el clon de disco limpiado.
      Confirma el `sonar-scanner` del host, el token y el ciclo completo de
      creación y borrado del proyecto efímero
- [x] **Despliegues reales contra Neon**, hechos por Oscar el 2026-12-08, y cubrieron
      más de lo previsto: `PortaleUtenze-Laravel42` con estrategia `vps` (que
      `routePipeline` manda al **pipeline de Dokploy**) y `web-inky` con `static`
      (que va al **pipeline nativo**, S3+CloudFront). Los dos en `success`, con sus
      `deploy_started` / `deploy_completed` en `project_activity`, más una ejecución
      de comando (`command_run`). Quedan ejercitados los dos caminos de deploy
- [ ] Alta de principio a fin con un código real por email. **Bloqueada por la clave
      de Resend**: la de `.env` la rechaza la API (`400 API key is invalid`), y el
      valor está limpio — 36 caracteres, empieza por `re_`, sin comillas, espacios ni
      `#` — así que es la clave la que ya no vale, no cómo se lee. Hace falta emitir
      una nueva en Resend y comprobar que el dominio `dockier.com` sigue verificado
      allí. El flujo está cubierto por 14 tests con el envío simulado

### Fallo encontrado al verificar: un corte de base de datos se reportaba como 403

Los dos síntomas que Oscar vio en el navegador (`403 No active membership in this
organization`) no venían de la migración, sino de un fallo que llevaba ahí desde
antes y que Neon hace más visible.

`resolvePermissionsFromDb` colapsaba `error` y "no hay fila" en el mismo `null`:

```ts
if (membershipError || !membership) return null;
```

y `resolvePermissions` lo envolvía en un `catch { return null; }` que se tragaba
además el timeout. `requirePermission` convierte ese `null` en
**403 "No active membership in this organization"**. Así que cualquier fallo
transitorio de base de datos le decía al usuario que lo habían expulsado de su
propia organización — y es un mensaje lo bastante específico para creerlo.

No es hipotético: el log de PostgREST lo muestra perdiendo la conexión con Neon
(`SSL connection has been closed unexpectedly`, el pooler reciclando) y tardando 14 s
en reconectar y recargar su caché de esquema. Toda petición en esa ventana daba 403.

Arreglado en `shared/permissions/authorization.ts`: un error de consulta y el timeout
levantan `DomainError("service_unavailable")`, que el manejador global mapea a **503**;
"no hay fila" sigue devolviendo `null` → 403, que es lo correcto. Reproducido parando
el contenedor de PostgREST: antes 403, ahora `503 "The database is temporarily
unavailable"`.

**Dos tests fijaban el comportamiento erróneo** (`returns 403 when membership query
errors`). Además montaban un Fastify mínimo sin el manejador de errores de dominio, así
que ni siquiera veían el código de estado que ve un cliente; ahora lo registran y
comprueban 503.
