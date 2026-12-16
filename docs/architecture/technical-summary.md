# Dockier — Resumen técnico

> **Qué es esto:** la versión corta de [`technical-documentation.md`](technical-documentation.md), para leer de una sentada. Cubre la arquitectura, el modelo de despliegue y los riesgos abiertos. Para el detalle de cada decisión, las trampas de la API de Dokploy, la secuencia completa de cada pipeline y el inventario de rutas, ir al documento largo.
> **Audiencia:** desarrolladores senior, arquitectos, CTO.
> **Fecha:** diciembre de 2026.
> **Autoridad:** describe lo que el código hace hoy. Donde `DESCRIPTION.md` y `PRODUCT.md` discrepen, gana este documento.

---

## 1. Qué es Dockier

Una plataforma SaaS que une en un panel lo que un equipo pequeño resuelve hoy con cinco herramientas: conectar un repositorio, entenderlo, encontrar lo que es inseguro y desplegarlo.

**La tesis está en la unión, no en las partes.** Un hallazgo de seguridad no termina en un informe: termina en un merge request con un fix generado por IA, o en un issue en el gestor del equipo. Un despliegue no requiere escribir un Dockerfile, un YAML de CI ni abrir una consola de cloud.

**La decisión que más define el sistema:** Dockier no posee cómputo. La orquestación de despliegue se delega a una instancia **Dokploy** autoalojada, y la VM que ejecuta la aplicación se aprovisiona **en la cuenta AWS o GCP del propio cliente**. Un proyecto equivale a una VM.

### Cifras

| Dimensión | Valor |
|---|---|
| Backend | Fastify 5.12 + TypeScript estricto, ~566 ficheros, 14 módulos de servicio, ~190 rutas HTTP |
| Frontend | React 19 + Vite + Tailwind v4, ~399 ficheros, 12 rutas lazy |
| Datos | Neon Postgres (18, `eu-central-1`) tras un PostgREST autoalojado; esquema en `migrations/` |
| Colas | pg-boss sobre el mismo Postgres, 7 colas |
| Scanning | Semgrep (1571 reglas opengrep), reglas regex propias, SonarQube Community |
| IA | OpenAI vía `fetch`, modo JSON, modelo fijado por el operador |
| Tests | 200 ficheros backend (2448 tests), 61 frontend, 4 specs Playwright |
| Hosting | Railway (API + PostgREST, este último sin dominio público), Cloudflare Pages (SPA), Neon (datos), Cloudflare Secrets Store |

### Estado real

- **Producción existe pero sin usuarios reales.** El entorno desplegado comparte credenciales con el desarrollo local y está atrasado: es anterior a la integración con Dokploy. De cara al exterior solo está el *demo user*.
- **Despliegues Dokploy verificados end-to-end**, en modo aplicación y en modo compose, single y multi-service, teardown incluido en ambos.
- **Deploy estático AWS verificado end-to-end**, dominios custom incluidos. **GCP sin probar a fondo.**
- **Sin probar en multi-service:** dominios custom, `commands` y `processes`. En single-service sí, y sin incidencias.
- **No hay CI.** El workflow existe pero está limitado a `workflow_dispatch`; todo se verifica en local.

---

## 2. Arquitectura en una vista

```mermaid
graph TB
    subgraph Browser["Navegador"]
        SPA["SPA React 19<br/>Cloudflare Pages"]
    end

    subgraph Railway["Railway — UN contenedor, como root"]
        API["Fastify · SERVICE_NAME=gateway"]
        SVC["14 módulos de servicio"]
        WRK["7 workers pg-boss<br/>en el MISMO proceso"]
        SUB["Subproceso de scan<br/>nice 19, grupo propio"]
        BLD["Build de sitio estático<br/>uid 10001 sin privilegios"]
    end

    PGR["PostgREST autoalojado<br/>2.º servicio Railway, sin dominio público"]
    subgraph Neon
        PG[("Postgres 18<br/>public + pgboss")]
    end

    DOK["Dokploy<br/>UNA instancia autoalojada"]

    subgraph Cliente["Cuenta cloud DEL CLIENTE"]
        VM["VPS por proyecto"]
        CDN["Bucket + CDN"]
    end

    SPA -->|"Bearer JWT · X-Workspace-Id"| API
    API --> SVC --> PGR --> PG
    API --> WRK --> PGR
    WRK -->|"pg-boss: SQL directo"| PG
    WRK --> SUB
    WRK --> BLD
    SVC --> DOK
    WRK -->|"SDK AWS/GCP"| VM
    WRK -->|"SDK AWS/GCP"| CDN
    DOK -->|SSH root| VM
```

**El backend es un monolito modular en un solo proceso.** Los workers no son servicios aparte: se registran en el mismo proceso que sirve HTTP. El sistema está *preparado* para partirse — `SERVICE_NAME` acepta un servicio concreto y cada worker declara quién lo posee — pero en producción corre siempre como `gateway`. La consecuencia operativa es directa: un scan de Semgrep compite por CPU con el tráfico HTTP, y por eso el scan se aísla en un subproceso con `nice 19`.

### Decisiones y su razón

| Decisión | Razón |
|---|---|
| Monolito modular | Un equipo de tres personas. El registro por `SERVICE_NAME` deja la puerta abierta sin pagar el coste hoy |
| pg-boss sobre el Postgres de la aplicación | Una dependencia menos; entrega al menos una vez y persistencia tras caída con la base de datos que ya existe |
| Postgres gestionado por Neon, con PostgREST propio delante | El navegador **nunca** habla con la base de datos. Ese PostgREST no tiene dominio público y no define `PGRST_DB_ANON_ROLE`, así que una petición sin token recibe 401 y el rol llega solo en un claim firmado. Toda la lógica vive en el backend |
| Dokploy como control plane | Build de contenedor, Traefik, TLS y servidores remotos resueltos. El coste son las trampas de su API |
| Cómputo en la cuenta del cliente | Cero coste de infraestructura por cliente, y el cliente mantiene la propiedad. El coste es que un teardown fallido deja recursos facturando en una cuenta ajena, lo que convierte el orden del teardown en código *load-bearing* |

### Forma de un servicio

```
services/<dominio>/
  routes.ts      → composición
  routes/*.ts    → handlers: validación zod, permisos, mapeo
  schemas.ts     → esquemas zod + tipos de fila
  domain/*.ts    → negocio; único lugar que habla con la base de datos
  domain/mappers.ts → rowToX(): snake_case de BD → camelCase de API
```

La regla respetada en todo el repo: **las rutas no contienen negocio y el dominio no conoce Fastify.** El cruce entre servicios pasa por `shared/service-clients/`, una fachada deliberada: si un servicio se extrae a un proceso propio, solo cambia ese fichero.

### Endurecimiento HTTP que no se debe tocar sin leer el motivo

| Mecanismo | Por qué existe |
|---|---|
| `trustProxy: (_, hop) => hop < 1` | Con `true` un cliente falsifica su IP añadiendo entradas a `X-Forwarded-For`. Con el número `1`, Fastify ≥ 5.12 no confía en nada y `request.ip` pasa a ser la del proxy: el rate limit por IP colapsa en un bucket global |
| Redacción de logs | La ruta WebSocket de scan lleva el JWT en la query string (el navegador no puede poner cabeceras en un `WebSocket`) y Fastify loguea la URL completa |
| `requestIdHeader: "x-request-id"` | El contador por proceso de Fastify reinicia en cada deploy y colisiona entre instancias. El id viaja a pg-boss como `correlationId` |
| **No hay deadline de handler** | `requestTimeout` solo acota la recepción de la petición. Los `handlerTimeout` de rutas son **inertes**: Fastify no tiene esa opción. Una ruta lenta corre hasta terminar, y el cliente debe tratar su propio timeout como "sigue en marcha" |
| Rate limit en memoria | **Por proceso, no por clúster.** El techo real es 5 × instancias y los contadores se reinician en cada deploy |

---

## 3. Tenencia, datos y permisos

```
organización (tenant)  →  workspace  →  proyecto
```

La **organización** es la frontera de aislamiento: membresías, roles, credenciales y toda consulta con alcance llevan `organization_id`. El **workspace** es organizativo, **no** de seguridad: todo miembro de la organización ve todos los workspaces, no hay tabla de membresías de workspace, y la caché de permisos mantiene su clave `${userId}:${tenantId}`.

### Tres invariantes del modelo

**`workspace_id` vive en `projects` y en ningún otro sitio.** Las ~25 tablas con alcance de proyecto heredan el workspace por su `project_id`. Añadir la columna a cada una implicaría backfill, sincronización y un modo de fallo nuevo: una fila cuyo workspace discrepa del de su proyecto. El filtro se aplica en el listado y la creación de proyectos; las rutas con `:projectId` autorizan por organización como antes.

**workspace → projects es `ON DELETE RESTRICT`, no cascada.** Una cascada borraría proyectos con infraestructura viva sin pasar por el teardown, dejando VMs, buckets y distribuciones facturando sin nada que las nombre.

**Un proyecto tiene fila de aplicación *o* de compose, nunca las dos.** La exclusión se garantiza en código con `getProjectResource()`, que consulta compose primero para que una fila de aplicación obsoleta no gane a un stack vivo.

### Postura de la base de datos

| Aspecto | Estado |
|---|---|
| Acceso del navegador | Ninguno. El frontend no lleva cliente de base de datos; `supabase-js` está desinstalado |
| `anon` / `authenticated` | Sin privilegios y sin login. Sobreviven en Neon porque no dejó borrarlos; `0100` les revocó todo |
| RLS | **Activada y sin políticas** en cada tabla (`0100` las eliminó todas), lo que deniega a cualquiera salvo el rol propietario con el que conecta PostgREST |
| Tablas nuevas | Cada migración debe escribir `ENABLE ROW LEVEL SECURITY`: el event trigger que lo hacía solo ya no existe (`0100`) |
| Cifrado en reposo | AES-256-GCM con `ENV_ENCRYPTION_KEY` para PATs de Git, credenciales cloud, claves SSH, integraciones, contraseñas de reglas de red, `.env` de proyecto y secretos de webhook |

> **Trampa:** un `select` corta en silencio a 1000 filas — es el tope de PostgREST (`PGRST_DB_MAX_ROWS`), y `postgrest-js` se comporta igual que supabase-js porque es el mismo query builder. Todo recuento o recorrido completo debe usar `selectAllRows`. El teardown lo hace por esto: un stack visible solo en despliegues antiguos nunca se destruiría y seguiría facturando.

### Autenticación

**Neon Auth (Managed Better Auth) es dueño de la credencial y envía el código** por correo; el frontend canjea su token en `POST /auth/neon/exchange`, que lo verifica contra el JWKS de Neon. La sesión que usa la API es un JWT HS256 propio con `userId`, `email` y `tenantId`, de 7 días. `services/auth/domain/email-otp.ts` y Resend siguen existiendo tras `/auth/passwordless/*`, pero la UI de login ya no los llama. El challenge de 2FA es un token con `purpose`, y `verifyAuthToken` rechaza cualquier token que lo lleve, así que un challenge nunca puede usarse como sesión. No existe ninguna vía que salte el 2FA: el login por contraseña y el demo que lo hacían se eliminaron.

### Permisos

Claves `recurso:accion` declaradas en `shared/permissions/constants.ts` como fuente de verdad. Roles por tenant, con plantillas Admin y Member sembradas al crear la organización. `organization:manage`, `organization:delete` y `ownership:transfer` son **owner-only**: ningún rol puede tenerlos.

Dos cosas que cuesta descubrir solas:

- **Una clave nueva no llega a los tenants existentes.** `seedDefaultRoles` solo corre al crear un tenant, así que añadirla a una plantilla sirve únicamente a organizaciones nuevas. Llega a una base poblada solo con un INSERT idempotente ejecutado a mano. Y hay que añadirla también a `frontend/src/config/permissions.ts`, o el editor de roles no puede concederla.
- **La caché de permisos invalida en las escrituras que REDUCEN autoridad.** El TTL de 30 s está bien para una concesión y mal para una revocación, porque los permisos que quita una degradación son los que hacen falta para deshacerla: un admin degradado conservaba Admin el resto de la ventana y se restauraba el rol. Borrar la clave no basta — una resolución en vuelo volvería a cachear la respuesta previa —, así que el resolver captura una **generación por tenant** antes de leer la base de datos y se niega a cachear si ha avanzado.

### Workspace en la petición

Llega en la cabecera `X-Workspace-Id`, no como claim del JWT: el workspace cambia varias veces por sesión, dos pestañas pueden estar en workspaces distintos, y un token seguiría siendo válido nombrando un workspace borrado. Una cabecera que nombre el workspace de otra organización es **403**, nunca un fallback silencioso. Ausente, cae al workspace `is_default`, que es lo que obtienen `curl` y cualquier cliente anterior a la cabecera.

En el cliente, cambiar de workspace re-escopa la aplicación **sin recargar el documento**: se escribe el id en `localStorage`, se incrementa un `epoch` y `Layout` usa ese epoch como `key` del `<Suspense>` enrutado, así que las páginas se remontan y refetchean. El remontaje es el mecanismo, no un accidente: las páginas guardan sus filas en estado de componente y ninguna declara el workspace en sus dependencias.

---

## 4. Trabajos en background

| Cola | Trabajo | Nota |
|---|---|---|
| `deploy-pipeline` | Pipelines de despliegue | `retryLimit: 1` |
| `security-scan` | Scans | **`retryLimit: 0`**: un job fallido ya marcó el scan como fallido; un reintento lo re-ejecutaba sin verse y lo devolvía a `completed` |
| `command-exec` | Comandos remotos | |
| `config-apply` | Aplicación de configuración de red y dominios | |
| `cert-poll` | Cron por minuto: observa certificados | Sin dead-letter: el cron re-deriva el trabajo pendiente |
| `heartbeat-check` | Heartbeats incumplidos | |
| `repo-analysis` | Re-análisis del repo tras un push | |

- **`retryBackoff` con base de 30 s.** pg-boss usa 0 por defecto, lo que disparaba todos los intentos en segundos: inútil contra los fallos que dominan aquí, una API con rate limit o una dependencia momentáneamente caída.
- **Dead-letter por defecto**, y **nadie la consume a propósito**: un worker ahí re-ejecutaría trabajo que ya falló todos los intentos. Se inspecciona con `select ... from pgboss.job where name = '<cola>-dead'` y se reproduce reenviando ese `data`.
- **`queued: false` es ambiguo**: significa "no esperes a un worker", y cubre dos resultados distintos — la cola no estaba disponible y el handler corrió en proceso, o la cola rechazó el job y nada corrió.

---

## 5. El despliegue: Dockier y Dokploy

La capacidad más compleja del producto y la que más se malinterpreta.

### 5.1 Quién hace qué

| Dockier decide | Dokploy ejecuta | La cuenta del cliente aporta |
|---|---|---|
| Repo y rama | Clona el repo en la VM | La VM (EC2 / Compute Engine) |
| Estrategia de build | Construye la imagen | Red: security group o firewall |
| **El puerto de contenedor que Traefik debe enrutar** | Arranca el contenedor en Swarm | La factura |
| Variables de entorno | Routing Traefik y TLS | |
| Credenciales cloud del tenant | Bases de datos autoalojadas | |
| Tamaño y región de la VM | Middlewares: BasicAuth y redirects | |
| Diagnóstico de fallos de build | Instala Docker, Swarm y la red overlay por SSH | |
| El orden del teardown | | |

**La frontera exacta:** Dockier nunca construye una imagen para un deploy de servidor, nunca escribe un Dockerfile en la ruta Dokploy y nunca termina TLS. Dokploy nunca ve las credenciales cloud del cliente, nunca decide la estrategia de build y no sabe que existe un tenant más allá del nombre del proyecto.

### 5.2 Topología

```mermaid
graph TB
    API["Backend Dockier<br/>DOKPLOY_API_URL y DOKPLOY_API_TOKEN<br/>ÚNICOS y GLOBALES"]
    DOK["UNA instancia Dokploy<br/>guarda la clave SSH privada global"]
    subgraph TA["Tenant A"]
        PA1["Proyecto A1 → VM A1"]
        PA2["Proyecto A2 → VM A2"]
    end
    subgraph TB2["Tenant B"]
        PB1["Proyecto B1 → VM B1"]
    end
    API --> DOK
    DOK -->|SSH| PA1
    DOK -->|SSH| PA2
    DOK -->|SSH| PB1
```

| Hecho | Implicación |
|---|---|
| **Una sola instancia Dokploy para todo el SaaS** | Punto único de fallo del despliegue, y la mayor concentración de confianza del sistema: su clave SSH privada abre como `root` todas las VMs de todos los clientes |
| **Un proyecto Dokploy por organización** | El nombre es el `slug` de la organización (`UNIQUE` en base de datos) para que dos organizaciones homónimas no colisionen; la adopción también reconoce el formato anterior `"<nombre visible> [<org id>]"` |
| **Los workspaces no llegan a Dokploy** | El mapeo es por organización; proyectos de workspaces distintos del mismo tenant comparten proyecto Dokploy |
| **Un proyecto Dockier = una VM** | La decisión de coste dominante: aislamiento total, factura del cliente, sin reutilización de cómputo entre proyectos. La VM se reutiliza entre redespliegues del mismo proyecto |
| **Dirección futura** | Lo previsto con más seguridad es **empaquetar Dokploy** como se hizo con SonarQube. Una instancia por tenant sigue sin decidirse |

### 5.3 Enrutado de pipelines

Tres pipelines, y la elección **no es un flag configurable**: es una propiedad del proyecto.

```mermaid
flowchart TD
    A["Job deploy-pipeline"] --> B{"deployStrategy"}
    B -->|static| C["Pipeline NATIVO<br/>object storage + CDN"]
    B -->|compose| D["executeComposePipeline"]
    B -->|"vps / managed"| E{"DEPLOY_PROVIDER"}
    E -->|"dokploy (por defecto)"| F["executeDokployPipeline"]
    E -->|"native (solo local)"| G["executePipeline<br/>requiere CLI de Pulumi"]
    style C fill:#2d4a3e,color:#fff
    style G fill:#5a2d2d,color:#fff
```

- **`static` invierte `DEPLOY_PROVIDER` siempre.** Object storage tras un CDN es más barato y rápido: no consume instancia y se sirve desde el borde. Dokploy no tiene destino equivalente. La misma inversión aplica al teardown: un sitio estático destruido por la vía Dokploy dejaría el bucket, la distribución y el stack de CloudFormation facturando.
- **`compose` invierte `DEPLOY_PROVIDER` por la razón espejo.** El pipeline nativo construye una imagen y corre un contenedor: no tiene destino compose, así que `native` fallaría de forma opaca.
- **`managed` es legado.** Sigue en el enum de la API, el wizard ya no la ofrece y el enrutado la manda a Dokploy. ECS y Cloud Run ya no son destinos.
- **`DEPLOY_PROVIDER=native` para un deploy de servidor no es un rollback soportado:** invoca el CLI de `pulumi`, que la imagen no instala.

### 5.4 El pipeline de aplicación

```mermaid
sequenceDiagram
    autonumber
    participant P as Pipeline
    participant DB as Postgres
    participant K as Dokploy
    participant CL as Cloud del cliente

    P->>P: resolveRuntimeStartCommand
    Note over P: Primero a propósito: un repo no construible<br/>falla ANTES de crear recursos o lanzar una VM
    P->>DB: status = building
    P->>K: 1 · Ensure Project
    par
        P->>DB: 2 · Sync Git: PAT cifrado → clone URL con token
    and
        P->>CL: 3 · Provision Server: lanza la VM
        P->>DB: persiste instanceId YA, antes de que SSH pueda fallar
        P->>K: server.create → setup → validate
        Note over K,CL: setup instala Docker, Swarm y la red overlay por SSH
    end
    P->>DB: status = deploying
    P->>K: 4 · Bases de datos autoalojadas
    P->>K: 5 · Configure Application: git, build type, env
    P->>K: 6 · Deploy con reintento (2 intentos), sondeo cada 5 s
    P->>K: 7 · Post-deploy, red, dominios, verificación HTTP
    P->>DB: infra_state = live, LUEGO success + app_url atómicos
```

#### Reglas que no son negociables

| Regla | Razón |
|---|---|
| El `instanceId` se persiste **antes** de esperar SSH | Un primer deploy que lanza la VM y muere antes de `server.create` dejaría una instancia corriendo sin fila en la BD: huérfana e invisible al teardown |
| Reutilizar un servidor exige **tres** comprobaciones: estado `ready`, existe en Dokploy, **y la VM está viva** | El registro Dokploy sobrevive rutinariamente a la máquina. Un teardown que terminó la VM pero no pudo borrar el registro dejaba un servidor que resolvía, y la reutilización apuntaba todo el deploy a una instancia terminada |
| Si el servidor **no** se reutiliza, se borran los mapeos de BD | Las BD vivían en la caja vieja; reutilizar sus mapeos hace que la app conecte a un hostname que ya no resuelve y devuelva Bad Gateway |
| Se sondea el **registro de deployment nuevo**, no el estado de la aplicación | El estado global puede conservar un `error` rancio de un intento anterior mientras el build nuevo corre, lo que se leía como fallo inmediato |
| `infra_state = live` **antes** del flip a `success` | Un cliente que confía en el estado del deployment lee una fila de proyecto consistente en su primer refetch |
| La `app_url` se escribe **atómicamente** con `success` | El wizard deja de sondear al ver un estado terminal: escribirla después capturaba una URL vacía |
| Un cancel es control de flujo, no un fallo | Desenrolla por el único `catch`, que se salta la escritura de `failed` y la notificación |

#### Detección de la estrategia de build

```
¿Dockerfile en la raíz y sin opt-out?  → dockerfile
¿Output de build ya commiteado?        → static  (inalcanzable hoy)
¿PHP < 8.2?                            → nixpacks
resto                                  → railpack (el estándar)
```

El `static` de Dokploy **no construye**: envuelve un nginx que hace `COPY` de un directorio de publicación ya presente en el repo. Para un generador desde fuentes (Astro, Vite, Angular) falla con `COPY dist .: "/dist": not found`. Esos construyen con Railpack, que ejecuta install+build y sirve el resultado con Caddy en el puerto 80. Por eso el pipeline fija `isStaticSite: false`.

#### El puerto de contenedor es la decisión de routing

Un puerto equivocado es un **Bad Gateway detrás de un certificado válido**, sin otro síntoma.

| Build type | Puerto |
|---|---|
| `dockerfile` | `EXPOSE` del Dockerfile; si no lo hay, 80 para PHP y 3000 para el resto |
| `railpack` + static | 80 (Caddy sirve el bundle) |
| `railpack` + Python | 8000 (gunicorn/uvicorn ignora `PORT`) |
| `railpack` + Node | 3000, inyectado como `PORT` |
| `nixpacks` + PHP | 80 |
| resto | 3000 |

La distinción entre `isStaticSite` y `kind: "static"` carga peso: una SPA Vite/Angular desde fuentes es `kind: "static"` con `isStaticSite: false`. Sin esa distinción, una SPA en TypeScript se trata como servidor Node y se enruta a 3000 mientras Caddy sirve en 80.

#### Ajustes que Dockier aplica por el usuario

Cada uno responde a un fallo reproducido: extensiones PHP por defecto para Laravel, el driver PDO según `DB_CONNECTION` (FrankenPHP no trae ninguno, y una app desplegada respondía *"could not find driver"* a cada petición), el pin de versión de pnpm (la resolución de Railpack solo lee el lockfile y aterriza en pnpm 9), y `NODE_OPTIONS` dimensionado según el tamaño real de la VM. Todos se recogen y se vuelcan al final de un deploy **exitoso**, para que el hueco se arregle en el repo en vez de depender para siempre de que la plataforma lo tape.

### 5.5 El pipeline compose

**Compose es un *tipo de recurso*, no un tipo de build.** La tabla `compose` de Dokploy no tiene build type y no existe `compose.saveBuildType`: cada servicio construye desde su propio `build:` o corre su propio `image:`. **Nada de `configure-app` se traslada:** ni build type, ni run command, ni inyección de `PORT`/`HOST`, ni ajustes de Railpack.

**El dominio se registra ANTES de disparar el deploy**, al contrario que en la ruta de aplicación, y la inversión *es* la funcionalidad. El routing de compose son **labels de Docker**, que Dokploy hornea en el fichero que escribe en el momento de `compose.deploy` a partir de los dominios que existan entonces. Un dominio creado después está en la base de datos pero no en los contenedores: Traefik no tiene router y la URL devuelve su propio `404 page not found` en texto plano.

> **Diagnóstico de campo:** un 404 con `Content-Type: text/plain` y 19 bytes es de Traefik, nunca de la aplicación.

Otros puntos:

- **El puerto de entrada no se adivina.** Dokploy escribe literalmente lo que se le pase en el label `loadbalancer.server.port`. Cuando no se puede determinar, **no se adjunta dominio** y el log dice por qué. Cadena: `ports:` (el lado contenedor) → `expose:` → label propio → `EXPOSE` del Dockerfile del servicio → preguntar.
- **El servicio de entrada no es una heurística de puertos:** en `dokploy-network` y sin router Traefik propio → en `dokploy-network` → con puerto publicado → nombre convencional → rendirse. Los pseudo-servicios de solo build nunca son candidatos.
- **Los ficheros compose no están en la raíz.** Se recorre el árbol y se rankean candidatos; `build.context` es relativo al **directorio del fichero compose**, no a la raíz del repo.
- **Dokploy no lee `env_file`.** Las variables del proyecto son la única fuente, y eso es lo que hace posible el pre-flight: `${VAR:?…}` aborta `docker compose` y su error solo llega a un log que el usuario no puede leer, así que el deploy se **bloquea por adelantado** nombrando cada variable que falta.
- **Un stack que declara su propia base de datos la conserva.** Inyectar un segundo Postgres y sobrescribir `DATABASE_URL` apunta un stack que funciona al servidor equivocado.
- **No soportados, por imposibilidad de la API:** BasicAuth y redirects (las tablas de Dokploy referencian `applicationId` y no tienen columna de compose) y la ejecución de comandos (un stack son N contenedores; hay que nombrar un servicio primero).

### 5.6 Diagnóstico de fallos de build

**Dokploy no tiene IA que arregle un deploy fallido, y nunca la tuvo.** El pipeline llamaba a `application.aiFixDeployment` y afirmaba haber aplicado un fix. Ese procedimiento **no existe** en la API: devuelve el mismo 404 sin campo `path` que un nombre nunca implementado. Todo deploy fallido registraba *"Running automated deployment diagnosis…"*, recibía un 404, lo descartaba y reintentaba sin cambios. Un test con fetch mockeado afirmaba la forma de la petición, que es cómo pasó desapercibido tanto tiempo.

Lo que hay hoy:

1. **Clasificadores deterministas primero** — OOM, `pnpm-workspace` sin `packages`, adaptador de plataforma de Astro, falta de start command, y los patrones de compose. Gratis, exactos, sin red.
2. **Un nivel LLM para la cola larga**, solo si los clasificadores no encuentran nada y hay tail de log. Clave propia de Dockier, JSON mode, `temperature: 0`, nunca lanza.
3. **Diagnostica; no puede arreglar.** Nada edita el repositorio del usuario a mitad de deploy.

El tail se **redacta** antes de salir de la red, porque los logs de build hacen eco de valores de entorno — algo que el `ai.analyzeLogs` de Dokploy no puede hacer, porque construye el prompt en su servidor. Y el prompt se restringe a remedios que el usuario puede aplicar: su repo, sus variables, o un plan mayor; nunca "inspecciona el servidor de build". El reintento existe porque un build puede fallar de forma transitoria: **no es un retry-after-fix.**

### 5.7 Teardown

```
1 · dominios → 2 · aplicación o stack → 3 · bases de datos → 4 · server.remove → 5 · terminar la VM → 6 · borrar mapeos
```

**El orden es *load-bearing*.** Dokploy rechaza `server.remove` mientras el servidor aloje un servicio, así que la aplicación y las bases de datos van primero — si no, la VM nunca se termina y **sigue facturando en la cuenta del cliente**.

- **Cada borrado se verifica** antes de soltar la fila de mapeo, porque un delete puede devolver OK mientras el recurso persiste. Una fila solo se borra cuando lo que rastrea está realmente fuera, así que un teardown fallido queda **reintentable** en lugar de huérfano en silencio.
- Estados: `torn_down`, `partial`, `nothing_to_tear_down`. Si la VM se terminó pero quedó un registro de Dokploy, el resultado sigue siendo `torn_down`: la VM es el recurso facturable y la facturación paró.
- **El timeout del cliente no es un fallo.** El botón trataba su propio timeout como error y reportaba un teardown fallido para infraestructura ya borrada, invitando a reintentar contra recursos inexistentes.

### 5.8 Ejecución de comandos en la VM

Dockier instala **dos** claves públicas en cada VM: la de Dokploy, y **una propia por proyecto** cuya mitad privada se guarda cifrada. Esa segunda es la que permite a Dockier entrar por SSH y hacer `docker exec` contra el contenedor: comandos del panel, post-deploy, cron, logs. Localizar el contenedor requiere el `app_name`, que Dokploy solo devuelve al crear y por eso se persiste.

> **Trampa de campo:** el contenedor de la aplicación no tiene `ps`.

### 5.9 Particularidades de la API de Dokploy

Las cinco que más tiempo cuestan (la lista completa está en el documento largo):

| Particularidad | Detalle |
|---|---|
| Autenticación | Cabecera **`x-api-key`**, no `Authorization: Bearer`, aunque su documentación diga lo contrario |
| Queries | Parámetros como **query params directos** (`?serverId=abc`), **no** en un sobre `?input=<json>`; el sobre produce un 400 |
| Respuestas 2xx vacías | `server.setup`, `saveBuildType`, `saveEnvironment`, `deploy`… devuelven cuerpo vacío. `response.json()` lanza, y dentro del bucle de reintento convertía un éxito en un fallo de cuatro intentos |
| `server.create` no devuelve el servidor | El `serverId` real se resuelve consultando `server.all` por nombre + IP |
| Nombres por router inconsistentes | `application.**delete**` (el router de aplicación no tiene `remove`), pero `server.remove` y `mysql.remove`; y `redirects.create` en plural frente a `security.create` en singular. Llamar a `application.remove` da un 404 indistinguible de "ya no existe", se traga en silencio y la app nunca se borra |

---

## 6. Deploy estático: la ruta nativa

La única estrategia que **no** pasa por Dokploy: publica un sitio construido en object storage tras un CDN, en la cuenta del cliente. **AWS (S3 + CloudFront) está verificado end-to-end; GCP (GCS + Cloud CDN) no se ha probado a fondo.**

> **Aviso de nomenclatura:** "static" significa dos cosas sin relación en este repo. La **estrategia de deploy** `static` es esto. El **build type** `static` de Dokploy es un flag interno, hoy inalcanzable. Confundirlos cuesta mucho tiempo.

### El build del tenant corre en nuestro host

Es la parte que merece atención arquitectónica: **la ruta estática ejecuta los scripts de install y build del repositorio del cliente en el host del backend.** Las defensas, y **las dos mitades son necesarias**:

- **Usuario sin privilegios:** el hijo corre como `builder` (uid 10001), no como root. El backend sigue siendo root a propósito, porque solo root puede bajar privilegios.
- **Entorno mínimo** (`isolateEnv`): el hijo recibe `PATH`, `HOME`, `PNPM_HOME`, `COREPACK_HOME`, locale y `CI`, nada más.
- **El entorno por sí solo no servía de nada.** Un hijo del mismo uid puede leer `/proc/<ppid>/environ` y recuperar cada variable con la que arrancó el padre: `ENV_ENCRYPTION_KEY`, `JWT_SECRET`, `SUPABASE_SECRET_KEY`, `DATABASE_URL`, `DOKPLOY_API_TOKEN`. Un `postinstall` de tres líneas bastaba. Bajando a `builder` ese fichero es ilegible — verificado en la imagen y con un deploy real en AWS.
- **`HOME` por build**, borrado con el clon, para que las cachés de gestores de paquetes no se compartan entre tenants.
- **El clon es libre de symlinks** (`core.symlinks=false`): el árbol es de autoría del tenant, así que un symlink commiteado es de elección del atacante. Sin el flag, un `.env.example` apuntando a una ruta absoluta del host metía ese fichero en el prompt de OpenAI, y un `Dockerfile` enlazado hacía que esa etapa **creara o truncara** el fichero del host. Un guard con `existsSync` no sirve: también dereferencia.

**Lo que sigue abierto:** red y sistema de ficheros siguen compartidos con el proceso de la API. El cierre completo es construir en contenedor, o delegar al CodeBuild de la cuenta del cliente.

### Dominios custom en estático

Un certificado por proyecto (ACM multi-SAN en AWS, gestionado por Google en GCP), porque una distribución tiene un solo certificado y ambos son inmutables en su lista de nombres. En AWS se pide **siempre en us-east-1** y por la **API de ACM**, no CloudFormation, porque el recurso de CFN bloquea la creación del stack y nunca expone el CNAME de validación, lo que haría imposible un flujo de "publica este registro". El orden en GCP es el **inverso**: el front-end HTTPS debe existir antes, porque Google valida alcanzando el balanceador por HTTP.

Tres reglas que duelen si se ignoran:

1. **Un redeploy debe preservar los dominios.** Valores vacíos harían que CloudFormation quitara los alias y tumbara un dominio en producción por un push sin relación.
2. **Nunca bloquear un job esperando al CDN.** Una actualización de CloudFront tarda 5-20 minutos y los jobs expiran antes: se inicia y se observa con el cron `cert-poll`.
3. **Un sitio desplegado antes de esta funcionalidad necesita un redeploy** antes de poder adjuntar un dominio.

---

## 7. Push-to-deploy

`POST /projects/:projectId/deploy/hook` acepta **tres** credenciales y las tres deben seguir funcionando: la firma del proveedor (HMAC de GitHub o token de GitLab, con el secreto cifrado — estas URLs no llevan token, así que nada secreto llega al log de entregas), un token aleatorio por proyecto, y el prefijo legado `projectId.slice(0, 8)`.

**El legado no es autenticación real:** se deriva del `projectId` de la ruta, así que quien pueda construir la URL lo puede calcular. Sobrevive solo por compatibilidad; no debe presentarse como control de seguridad ni extenderse.

**El body decide qué despliega una entrega.** La ruta lo ignoraba, así que cualquier POST desplegaba la rama configurada: un push a una rama de feature, un push de tag y el `ping` de creación del hook iban todos a producción. Hoy se clasifica en `push`, `ping`, `ignored` o `manual`, y un payload no reconocido debe quedarse en `ignored` — caer a `manual` es el bug original. Una entrega descartada registra un evento de actividad, porque un push que no despliega nada es cuando el usuario más necesita verlo.

Dos cosas más: estas rutas llevan un parser **form-urlencoded con alcance limitado**, porque el formulario de GitHub usa ese tipo por defecto y Fastify respondía **415** antes del handler (lo que el usuario solo ve como una entrega en rojo); y `requireWebhookSignature` **no es un chequeo de proveedor** — espera el esquema propio de Dockier, así que `POST /deploy/webhook/git-push` no puede ser llamado por ningún proveedor y su secreto es compartido por instancia con fan-out entre tenants.

---

## 8. Scans de seguridad

```
POST /scans → run → cola security-scan → worker → SUBPROCESO nice 19, grupo propio
   clona → Semgrep ‖ reglas regex ‖ datos sensibles ‖ sonar-scanner → findings deduplicados
```

**El subproceso es *load-bearing*; no inlinear nunca el scan en el proceso de la API.** Semgrep consume la mayoría de los núcleos y no se puede limitar (`--jobs` se midió y apenas mueve la aguja). Sin el `nice 19`, el sitio entero dejaba de responder durante el scan.

- **Un grupo de procesos por scan.** El runner se lanza `detached`, así que Semgrep y sonar-scanner lo heredan y los timeouts señalan `-pid`, no solo al runner (que dejaba a Semgrep huérfano hasta su propio timeout de 600 s).
- **El padre limpia lo que un hijo muerto no puede:** el `finally` del hijo nunca corre tras una señal, así que el padre borra el clon y el proyecto scratch de SonarQube.
- **El hijo no alcanza el bus de eventos del padre**: notificaciones y eventos WebSocket se repiten por IPC. Llamar a `emit` desde código de scan no notifica a nadie.
- **El throttle de progreso reclama su slot antes del round-trip**, no después: reclamarlo después dejaba pasar a todos los llamantes concurrentes, abría miles de sockets y mataba un scan de 5k ficheros con `EMFILE`.
- **Cancelar solo estampa una columna**; la instancia dueña del subproceso la sondea cada 5 s. Funciona con cualquier número de instancias: no hay registro de subprocesos al que enrutar. Columna dedicada y no una clave del `summary`, porque los escritores de progreso hacen read-modify-write y un flag ahí se perdería.
- **Un scan corriendo por proyecto**, con índice único parcial. Un hermano cuyo dueño murió se reconcilia primero, así que una caída no bloquea un proyecto.

Los scans son **manuales**: no hay cron, ni trigger por webhook, ni gate en el deploy. Lo único automático tras un push es el re-análisis de repo (stack, badges, caché).

---

## 9. El resto del producto, en breve

| Capacidad | Qué es |
|---|---|
| **Integración Git** | **Solo GitHub y GitLab** (cloud y self-hosted). Bitbucket no está soportado ni en el roadmap: el enum lo acepta y el resolver devuelve `UnsupportedProvider`. Autenticación por PAT cifrado, y eso obliga a usar el provider de git *custom* de Dokploy, porque sus providers nativos esperan una App registrada dentro de Dokploy |
| **Análisis IA del repo** | Ocho secciones, cacheadas por repo + rama + SHA. Todos los flujos de IA usan `fetch` directo, JSON mode, validación manual y **nunca lanzan**: devuelven un estado de fallback |
| **Remediación** | Plan y aplicación de fix, revisión de PR, generación de MR con reviewer |
| **Datos sensibles y dependencias** | Escáner de código sin IA (migraciones SQL, Prisma, Eloquent, TS, Python) y OSV.dev para npm, Composer, pip y Bundler |
| **`commands`** | Comandos on-demand en el contenedor, cola propia, timeout de 2 min, nombre de contenedor validado contra inyección |
| **`processes`** | Workers de cola y cron jobs, instalados en el host del servidor, con heartbeat propio. Se **restauran** tras un deploy, después de los comandos post-deploy, para que una migración de la que depende un worker corra antes |
| **`observe`** | Heartbeats con endpoint público de ping, logs (fichero o contenedor) y actividad del proyecto |
| **`network`** | BasicAuth y redirects, por middlewares Traefik de Dokploy o nginx legado. La estrategia es leer, borrar todo y recrear: idempotente y sin deriva |
| **`domains`** | Tres ramas en orden: Dokploy → estático → nginx/certbot legado |
| **Notificaciones** | Email (Resend), Slack, webhook e in-app, con entrega asíncrona |
| **Gestores de proyecto** | **Solo Linear y Jira.** La pestaña de Settings está oculta a propósito, así que hoy no hay forma de configurarlos desde la UI |
| **Frontend** | 12 rutas lazy; la página de proyecto tiene 12 pestañas en 5 clusters, y el cluster *Runtime* no aparece hasta que el proyecto ha desplegado: sin runtime que describir serían cuatro callejones sin salida |

**Una lección que se repite en dos sitios** (el generador nginx y las vistas enmascaradas de secretos) y que conviene interiorizar: **nunca recuperar estructura de un texto que acabas de renderizar, y nunca dejar que una línea no reconocida caiga al output.** El BasicAuth de sitio completo se recuperaba con `line.includes("location ")`, así que una regla cuyo *nombre* contenía `location ` perdía el `auth_basic` y nginx dejaba de pedir credenciales mientras la UI seguía diciendo que estaba activo.

---

## 10. Operación

| Pieza | Dónde |
|---|---|
| API | Railway, desde `backend/Dockerfile`, healthcheck `/healthz` |
| SPA | Cloudflare Pages |
| Datos | Neon Postgres |
| Secretos | `.env` en local; Cloudflare Secrets Store en producción, resuelto por un Worker puente **antes** de validar la config |
| Migraciones | `migrations/`, aplicadas con `pnpm db:migrate` por la URL directa, no el pooler |

**La configuración tiene dos niveles deliberados.** Las variables que lee el proceso Fastify se declaran en el esquema zod de `shared/config.ts`, que es la lista autoritativa. Las de build y operación (`MIGRATE_URL`, `GITHUB_APP_*`, `AWS_*`, `LOAD_SECRETS_FROM`) **no están en el esquema a propósito**: las consumen scripts externos, o el bootstrap de secretos que corre antes de la validación y por tanto no puede depender de ella. Al añadir una: al esquema solo si Fastify la lee; a `.env.example` siempre.

**Falla el arranque en producción** si `CORS_ORIGIN` es `*`, o si falta `DATABASE_URL`, `WEBHOOK_SECRET` o `ENV_ENCRYPTION_KEY`.

**`/healthz` y `/readyz` no son lo mismo.** El primero es liveness y es un literal estático, porque sondas existentes dependen de su payload exacto. El segundo reporta la cola y las migraciones pendientes, y **no está conectado a ninguna sonda de plataforma a propósito**: fallar cerrado quitaría tráfico a una instancia que sirve HTTP correctamente.

**Dos trampas del entorno local:** el `.env` de la raíz apunta a la base de datos de **producción**, así que cualquier script o backfill desde el checkout la toca; y el `env_file` de docker compose conserva `KEY=   # nota` como el valor literal `# nota`, razón por la que `DOKPLOY_DEFAULT_SERVER_IP` tiene una regex que falla al arrancar.

### Verificación

`pnpm typecheck` · `pnpm test` (200 ficheros backend, 61 frontend) · `pnpm --filter frontend build` (gate separado: un `.tsbuildinfo` rancio ya ocultó un error real) · `pnpm design:check` · `pnpm test:e2e` (4 specs Playwright). **Todo en local: no hay CI.**

---

## 11. Riesgos y decisiones abiertas

### Riesgos

| # | Riesgo | Severidad |
|---|---|---|
| R1 | **Una sola instancia Dokploy concentra la confianza de todos los clientes.** Su clave SSH privada abre como root todas las VMs, y es punto único de fallo de todo el despliegue. **El arreglo evidente no sirve:** claves por proyecto seguirían guardadas en la misma instancia, así que solo lo cierra la decisión D1 | Alta |
| R2 | **El código del tenant se ejecuta en el host del backend** en los builds estáticos. **Mitigado**: ya no corre como root ni alcanza el entorno del backend. Queda el aislamiento de red y filesystem | Media |
| R3 | **El entorno de producción comparte credenciales con el desarrollo local** y está atrasado | Alta |
| R4 | **El rate limit es por proceso.** El techo real es 5 × instancias y se reinicia en cada deploy. En la ruta no autenticada del hook de push es la única defensa delante de la operación más cara | Media |
| R5 | **El puerto 22 de cada VM está abierto a `0.0.0.0/0`.** Cerrarlo es un cambio de una línea, pero Dockier también entra por SSH desde Railway para comandos, procesos y logs: solo es viable con IP de salida estática | Media |
| R6 | **No hay deadline de handler**, y los `handlerTimeout` de rutas son inertes | Media |
| R7 | **Sin CI.** Ningún gate automático antes de mergear | Media |
| R8 | **Sin objetivo formal de accesibilidad**, aunque hay base de facto | Baja |

### Código muerto o engañoso

- **Adapters de ECS, Cloud Run, EC2 nativo y el workspace de Pulumi:** solo alcanzables con `DEPLOY_PROVIDER=native`, que no funciona en contenedor. Miles de líneas que un lector razonable toma por vivas. Decidir y borrar.
- **La estrategia `managed`** en el enum de la API y en etiquetas de UI ("Running on ECS Fargate").
- **`POST /deploy/tofu/generate`:** `generateTofuPreview` **no genera OpenTofu**, produce un fichero de pares clave-valor. Sugiere una capacidad que no existe.
- **El pipeline nativo NO es borrable:** sigue siendo la ruta viva de los deploys estáticos. No tocar pensando que es legado muerto.

### Funcionalidad anunciada que no existe

`PRODUCT.md` y `DESCRIPTION.md` prometen Bitbucket, diez gestores de proyecto, despliegue a ECS y Cloud Run, y tenencia plana sin jerarquía. La realidad es GitHub y GitLab, Linear y Jira, Dokploy y estático, y organizaciones **con** workspaces.

### Decisiones abiertas

| # | Decisión |
|---|---|
| D1 | **¿Empaquetar Dokploy, o una instancia por tenant?** Lo previsto con más seguridad es empaquetarlo como se hizo con SonarQube. Cierra R1 |
| D2 | **¿Un proyecto = una VM es definitivo?** Es el eje de coste del producto |
| D3 | **¿Builds del tenant en contenedor o en el CodeBuild del cliente?** Cierra el resto de R2 |
| D4 | **¿Reactivar CI?** El workflow ya declara los gates correctos |
| D5 | **¿Objetivo de conformidad de accesibilidad?** |
| D6 | **Los agregados del Dashboard están marcados para eliminación.** No invertir trabajo ahí. Nota: son *tenant-wide* y no coinciden con la lista de proyectos del workspace activo |
| D7 | **¿Qué hacer con los appliers legados** de nginx/certbot y nginx/SSM? Solo alcanzables en la ruta nativa, que hoy es solo estática, donde no aplican |

---

## 12. Por dónde seguir

| Para… | Ir a |
|---|---|
| El detalle de todo lo anterior | [`technical-documentation.md`](technical-documentation.md) |
| Invariantes de implementación, al nivel de línea | `AGENTS.md` |
| Runbook de Dokploy: montaje, configuración, troubleshooting | `docs/operations/dokploy.mdx` |
| El enrutado de pipelines, en 20 líneas de código | `backend/src/services/deploy/domain/worker.ts` |
| Las trampas de la API de Dokploy, documentadas en su sitio | `backend/src/services/deploy/domain/dokploy/client.ts` |
| Las variables de entorno y sus reglas | `backend/src/shared/config.ts` |
