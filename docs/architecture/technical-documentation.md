# Dockier — Documentación técnica

> **Audiencia:** desarrolladores senior, arquitectos y CTO.
> **Naturaleza:** descriptiva. Documenta **lo que el código hace hoy**, no lo que debería hacer. Las desviaciones, el código muerto y las decisiones pendientes están aislados en la sección 18 (*Deuda técnica, riesgos y decisiones abiertas*).
> **Fecha del análisis:** diciembre de 2026, contra el checkout de `web-dockier-api` en la rama de trabajo actual.
> **Autoridad:** cuando esta guía contradiga a `DESCRIPTION.md` o `PRODUCT.md`, esta guía gana: ambos documentos quedaron desactualizados en puntos concretos que se señalan explícitamente. `AGENTS.md` sigue siendo la referencia de detalle para invariantes de implementación.

---

## Índice

1. [Resumen ejecutivo](#1-resumen-ejecutivo)
2. [Contexto y actores](#2-contexto-y-actores)
3. [Casos de uso](#3-casos-de-uso)
4. [Arquitectura general](#4-arquitectura-general)
5. [Backend](#5-backend)
6. [Frontend](#6-frontend)
7. [Modelo de datos](#7-modelo-de-datos)
8. [Multi-tenancy, autenticación y autorización](#8-multi-tenancy-autenticación-y-autorización)
9. [Trabajos en background](#9-trabajos-en-background)
10. [Dockier y Dokploy](#10-dockier-y-dokploy)
11. [Deploy estático: la ruta nativa](#11-deploy-estático-la-ruta-nativa)
12. [Push-to-deploy y webhooks](#12-push-to-deploy-y-webhooks)
13. [Análisis de seguridad](#13-análisis-de-seguridad)
14. [Integración Git y flujos de IA](#14-integración-git-y-flujos-de-ia)
15. [Operación del runtime: commands, processes, observe, network, domains](#15-operación-del-runtime)
16. [Notificaciones e integraciones de gestión](#16-notificaciones-e-integraciones-de-gestión)
17. [Operación y despliegue de la propia plataforma](#17-operación-y-despliegue-de-la-propia-plataforma)
18. [Deuda técnica, riesgos y decisiones abiertas](#18-deuda-técnica-riesgos-y-decisiones-abiertas)
19. [Glosario](#19-glosario)

---

## 1. Resumen ejecutivo

Dockier es una plataforma SaaS que une, en un solo panel, cuatro cosas que un equipo pequeño normalmente resuelve con cinco herramientas distintas: conectar un repositorio, entenderlo, encontrar lo que es inseguro, y desplegarlo.

**La tesis del producto** está en la unión, no en las partes: un *finding* de seguridad no termina en un informe, termina en un merge request con un fix generado por IA o en un issue en el gestor del equipo; y un despliegue no requiere escribir un Dockerfile, un YAML de CI ni tocar una consola de cloud.

**La decisión arquitectónica que más define el sistema** es que Dockier no posee cómputo. Toda la orquestación de despliegue se delega a una instancia **Dokploy** autoalojada por Dockier, y el cómputo real — la VM que ejecuta la aplicación del cliente — se aprovisiona **en la cuenta AWS o GCP del propio cliente**. Un proyecto equivale a una VM. Dockier mantiene las credenciales cloud por tenant, decide la estrategia de build, y pide a Dokploy que construya y enrute; Dokploy instala Docker, Swarm y Traefik en esa VM por SSH y se encarga del build de contenedor, el routing y el TLS.

### Cifras del sistema

| Dimensión | Valor |
|---|---|
| Backend | Fastify 5.12 + TypeScript estricto, ~566 ficheros `.ts`, 14 módulos de servicio |
| Superficie HTTP | ~190 rutas, documentadas en OpenAPI en `/docs` |
| Frontend | React 19 + Vite + Tailwind CSS v4, ~399 ficheros, 12 rutas lazy |
| Base de datos | Neon Postgres 18 (`eu-central-1`) tras un PostgREST autoalojado; esquema en `migrations/` (baseline `0000` + numeradas desde `0001`) |
| Colas | pg-boss sobre el mismo Postgres, 7 colas con dead-letter |
| Motores de scan | Semgrep sobre corpus opengrep (1571 reglas), reglas regex propias, SonarQube Community |
| IA | OpenAI vía `fetch` directo, modo JSON, modelo por operador (`OPENAI_MODEL`) |
| Tests | 200 ficheros de test en backend, 61 en frontend, 4 specs Playwright |
| Hosting | Railway (API y PostgREST, este último sin dominio público), Cloudflare Pages (SPA), Neon (datos), Cloudflare Secrets Store (secretos) |

### Estado real

- **Producción existe pero no tiene usuarios reales.** El entorno desplegado comparte credenciales con el desarrollo local y está considerablemente atrasado: es anterior a la integración con Dokploy. Lo único operativo de cara al exterior es el *demo user*.
- **Los despliegues Dokploy están verificados end-to-end** tanto en modo aplicación como en modo compose, single-service y multi-service, incluido el teardown en ambos.
- **Sin verificar en multi-service:** dominios custom, `commands` y `processes`. En single-service sí están probados y sin incidencias conocidas.
- **No hay CI.** El workflow de GitHub Actions existe pero está deliberadamente limitado a `workflow_dispatch`; todas las verificaciones se ejecutan en local.

---

## 2. Contexto y actores

### 2.1 Diagrama de contexto

```mermaid
graph TB
    subgraph Usuarios
        DEV["Desarrollador<br/>equipo de 2-15"]
        LEAD["Lead / CTO<br/>triage y supervisión"]
        OPS["Operador Dockier<br/>nuestro equipo"]
    end

    subgraph Dockier["Dockier (SaaS)"]
        SPA["SPA React<br/>Cloudflare Pages"]
        API["API Fastify<br/>Railway"]
        DB[("Neon Postgres<br/>datos + pgboss")]
    end

    subgraph ControlPlane["Control plane de despliegue"]
        DOK["Dokploy<br/>instancia única autoalojada"]
    end

    subgraph CuentaCliente["Cuenta cloud DEL CLIENTE"]
        VM["VPS por proyecto<br/>EC2 / Compute Engine"]
        CDN["Object storage + CDN<br/>S3+CloudFront / GCS+CloudCDN"]
    end

    subgraph Terceros
        GIT["GitHub / GitLab"]
        OAI["OpenAI"]
        OSV["OSV.dev"]
        SONAR["SonarQube Community"]
        PM["Jira / Linear / Asana / ..."]
        MAIL["Resend"]
        SLACK["Slack / Webhooks"]
    end

    DEV --> SPA
    LEAD --> SPA
    OPS --> DOK
    SPA --> API
    API --> DB
    API --> DOK
    API -->|SDK AWS/GCP| VM
    API -->|SDK AWS/GCP| CDN
    API --> GIT
    API --> OAI
    API --> OSV
    API --> SONAR
    API --> PM
    API --> MAIL
    API --> SLACK
    DOK -->|SSH| VM
    GIT -->|webhook push| API
```

### 2.2 Actores

| Actor | Tipo | Rol en el sistema |
|---|---|---|
| **Desarrollador** | humano, primario | Conecta repos, lanza scans, arregla findings, despliega. Es quien vive en la aplicación. |
| **Lead / CTO** | humano, secundario | Visibilidad transversal: postura de seguridad, estado de despliegues, actividad. Triage, no autoría. |
| **Owner de la organización** | humano | Capacidad elevada fuera del modelo de roles: transferencia de propiedad, borrado de la organización. Ningún rol puede tener estos permisos. |
| **Operador Dockier** | humano, interno | Opera la instancia Dokploy, la clave SSH global, los secretos de la plataforma y las migraciones. |
| **Proveedor Git** | sistema | GitHub y GitLab (cloud y self-hosted) como origen de código y destino de PR/MR/issues. Emite webhooks de push. |
| **Dokploy** | sistema | Control plane de despliegue: proyectos, servidores remotos, aplicaciones, stacks compose, dominios, middlewares Traefik, bases de datos autoalojadas. |
| **Cuenta cloud del cliente** | sistema | Donde vive el cómputo. Dockier aprovisiona y destruye recursos con credenciales por tenant. |
| **OpenAI** | sistema | Análisis de repositorio, generación de fixes, revisión de PR, diagnóstico de fallos de build, revisión de Dockerfile. Siempre server-side, siempre best-effort. |
| **pg-boss worker** | sistema interno | Ejecuta pipelines de deploy, scans, comandos, aplicación de configuración, sondeo de certificados, comprobación de heartbeats y análisis de repositorio. |

---

## 3. Casos de uso

```mermaid
graph LR
    DEV((Desarrollador))
    LEAD((Lead))
    GITSYS((Proveedor Git))
    OWNER((Owner))

    DEV --- UC1[Conectar proveedor Git]
    DEV --- UC2[Crear proyecto desde repo]
    DEV --- UC3[Ver análisis IA del repo]
    DEV --- UC4[Detectar datos sensibles]
    DEV --- UC5[Escanear dependencias]
    DEV --- UC6[Lanzar scan de seguridad]
    DEV --- UC7[Generar fix con IA y abrir MR]
    DEV --- UC8[Crear issue en gestor externo]
    DEV --- UC9[Desplegar aplicación]
    DEV --- UC10[Desplegar stack compose]
    DEV --- UC11[Publicar sitio estático]
    DEV --- UC12[Adjuntar dominio custom]
    DEV --- UC13[Ejecutar comando en contenedor]
    DEV --- UC14[Gestionar procesos y cron]
    DEV --- UC15[Ver logs y heartbeats]
    DEV --- UC16[Reglas de red: BasicAuth y redirects]
    DEV --- UC17[Rollback / redeploy]
    DEV --- UC18[Destruir infraestructura]
    LEAD --- UC19[Dashboard transversal]
    LEAD --- UC20[Gestionar usuarios y roles]
    LEAD --- UC21[Gestionar workspaces]
    OWNER --- UC22[Transferir propiedad / borrar organización]
    GITSYS --- UC23[Disparar deploy por push]
```

### 3.1 Casos de uso principales, con su recorrido real

| ID | Caso de uso | Permiso | Entrada en el sistema | Terminación |
|---|---|---|---|---|
| UC1 | Conectar proveedor Git | `credential:manage` | `POST /git/connections` | PAT cifrado en `git_connections` |
| UC2 | Crear proyecto | `project:create` | `POST /projects` | Fila en `projects` + encolado de `repo-analysis` |
| UC3 | Análisis IA de 8 secciones | `project:view` | `GET /git/connections/:id/repo-analyze` | `analysis_cache` con clave repo+branch+SHA |
| UC6 | Scan de seguridad | `scan:run` | `POST /code-analysis/scans` → `/run` | Cola `security-scan` → subproceso → `findings` |
| UC7 | Fix con IA + MR | `scan:create_mr` | `POST /git/connections/:id/fix-issue/plan` y `/apply` | PR o MR real en el proveedor |
| UC9 | Despliegue de aplicación | `deploy:create` | `POST /deploy/deployments` | Cola `deploy-pipeline` → pipeline Dokploy → URL |
| UC11 | Sitio estático | `deploy:create` | Igual, con `deployStrategy: "static"` | Bucket + CDN en la cuenta del cliente |
| UC18 | Teardown | `deploy:manage` / `project:delete` | `POST /projects/:id/infrastructure/teardown` | Dokploy limpio + VM terminada |
| UC23 | Deploy por push | ninguno (firma) | `POST /projects/:id/deploy/hook` | Deploy con `triggered_by: "push"` |

---

## 4. Arquitectura general

### 4.1 Vista de contenedores

```mermaid
graph TB
    subgraph Browser["Navegador"]
        SPA["SPA React 19<br/>Vite · Tailwind v4 · shadcn/Radix<br/>rutas lazy, 12 páginas"]
    end

    subgraph Railway["Railway — un contenedor"]
        FASTIFY["Fastify 5<br/>SERVICE_NAME=gateway"]
        subgraph Services["14 módulos de servicio"]
            S1["auth · users · roles"]
            S2["projects · git-integration"]
            S3["deploy · domains · network"]
            S4["code-analysis"]
            S5["commands · processes · observe"]
            S6["notifications · integrations"]
        end
        WORKERS["7 workers pg-boss<br/>en el MISMO proceso"]
        SUB["Subproceso de scan<br/>nice 19, grupo propio"]
    end

    PGR["PostgREST autoalojado<br/>sin dominio público"]
    subgraph Neon
        PG[("Postgres 18<br/>public + pgboss")]
        AUTH["Neon Auth · Managed Better Auth<br/>credencial y envío del código"]
    end

    SPA -->|"HTTPS · Bearer JWT · X-Workspace-Id"| FASTIFY
    SPA -->|"WebSocket ?token="| FASTIFY
    SPA -->|"código por email · JWT de Neon"| AUTH
    FASTIFY --> Services
    Services --> PGR --> PG
    FASTIFY --> WORKERS
    WORKERS --> PGR
    WORKERS -->|"pg-boss: SQL directo"| PG
    WORKERS --> SUB
    Services -->|"verifica el JWT contra el JWKS"| AUTH
```

**Lo importante de esta vista:** el backend es un **monolito modular en un solo proceso**. Los workers no son servicios aparte: se registran en el mismo proceso que sirve HTTP. El sistema está *preparado* para partirse — `SERVICE_NAME` acepta un servicio concreto y el registro de workers declara qué servicio posee cada uno — pero en producción se ejecuta siempre como `gateway`. Esa es una opción de diseño con una consecuencia operativa concreta: un scan de Semgrep compite por CPU con el tráfico HTTP, y por eso el scan se aísla en un subproceso con `nice 19`.

### 4.2 Decisiones arquitectónicas con su razón

| Decisión | Alternativa descartada | Razón |
|---|---|---|
| Monolito modular en un proceso | Microservicios desde el día uno | Un equipo de tres personas. El registro por `SERVICE_NAME` deja la puerta abierta sin pagar el coste hoy. |
| pg-boss sobre el Postgres de la aplicación | Redis / SQS | Una dependencia menos. Entrega al menos una vez y persistencia tras caída con la base de datos que ya existe. |
| Postgres gestionado por Neon, con un PostgREST propio delante | El PostgREST alojado de Supabase, publicado a internet con clave anónima | El navegador **nunca** habla con la base de datos. Nuestro PostgREST no tiene dominio público y no define `PGRST_DB_ANON_ROLE`, así que una petición sin token recibe 401 y el rol llega únicamente en un claim firmado. Toda la lógica vive en el backend. |
| Dokploy como control plane de despliegue | Construir orquestación propia | Build de contenedor, Traefik, TLS y gestión de servidores remotos resueltos. El coste son las trampas de su API, documentadas en §10.10. |
| Cómputo en la cuenta del cliente | Cómputo compartido de Dockier | Cero coste de infraestructura por cliente, y el cliente mantiene la propiedad de sus recursos. El coste es que un teardown fallido deja recursos facturando en una cuenta ajena, lo que convierte el orden del teardown en código *load-bearing*. |
| Delegar `/healthz` y `/readyz` a semánticas distintas | Un solo endpoint de salud | El proceso sirve HTTP correctamente aunque la cola no haya arrancado. `/healthz` es un literal estático porque las sondas de plataforma dependen de su payload exacto. |

### 4.3 Capas dentro de un servicio

Cada módulo bajo `backend/src/services/<dominio>/` sigue la misma forma:

```
<dominio>/
  routes.ts          → composición; registra submódulos de rutas
  routes/*.ts        → handlers Fastify: validación zod, permisos, mapeo
  schemas.ts         → esquemas zod de petición/respuesta + tipos de fila
  domain/*.ts        → lógica de negocio; único lugar que habla con la base de datos
  domain/mappers.ts  → rowToX(): snake_case de BD → camelCase de API
  __tests__/*.test.ts
```

La regla no escrita pero respetada: **las rutas no contienen lógica de negocio y el dominio no conoce Fastify**. El cruce entre servicios pasa por `shared/service-clients/`, una fachada deliberada: si `commands` se extrae algún día a un proceso propio, solo cambia ese fichero.

---

## 5. Backend

### 5.1 Arranque

```mermaid
sequenceDiagram
    participant S as server.ts
    participant C as initConfig
    participant B as buildApp
    participant Q as pg-boss
    participant W as Workers
    participant H as Startup hooks

    S->>C: bootstrapEnv + validación zod
    Note over C: .env local o Cloudflare Secrets Store<br/>según LOAD_SECRETS_FROM
    C-->>S: env congelado tras un Proxy
    S->>B: buildApp(SERVICE_NAME)
    B->>B: plugins: rawBody, auth, authorization,<br/>projectAccess, OpenAPI, errorHandler
    B->>B: /healthz y /readyz
    B->>B: registro de los 14 servicios
    S->>Q: startQueue si hay workers activos
    Q-->>S: ready o degradado
    S->>W: por cada worker: onStartup y register
    S->>S: app.listen(PORT, 0.0.0.0)
    S->>H: setImmediate: seed de reglas, reconciliación de scans
```

Dos detalles que no son accidentales:

- **`env` es un Proxy que lanza una excepción si se lee antes de `initConfig()`.** Convierte un bug de orden de inicialización en un error con mensaje en vez de un `undefined` silencioso.
- **Los hooks de arranque corren *después* de `listen`.** `/healthz` responde de inmediato mientras el seed de reglas y la reconciliación de scans huérfanos proceden en segundo plano. Si fallan, se registran y el servidor sigue sirviendo.

### 5.2 Endurecimiento de la plataforma HTTP

Configurado en `app.ts` y `shared/http/`. Cada pieza existe por un fallo concreto que ya ocurrió:

| Mecanismo | Qué hace | Por qué |
|---|---|---|
| `trustProxy: (_, hop) => hop < 1` | Confía solo en el último salto de `X-Forwarded-For` | Con `true`, un cliente falsifica su IP añadiendo entradas. Con el número `1`, Fastify ≥ 5.12 no confía en nada y `request.ip` pasa a ser la IP del proxy: el rate limit por IP colapsa en un único bucket global. |
| Redacción de logs | Censura cabeceras de credenciales y enmascara `?token=` | La ruta WebSocket de scan lleva el JWT en la query string, porque el navegador no puede poner cabeceras en un `WebSocket`, y Fastify loguea la URL completa. |
| Cabeceras de seguridad vía hook `onSend` | `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, HSTS | Cuatro cabeceras estáticas no justifican `@fastify/helmet`. El subárbol `/docs` queda excluido para que aplique el CSP propio de swagger-ui. Sin CSP: es una API JSON. |
| `requestIdHeader: "x-request-id"` con fallback UUID | Correlación extremo a extremo | El contador por proceso de Fastify reinicia en cada deploy y colisiona entre instancias. El `request.id` viaja a pg-boss como `correlationId`, de modo que los logs del worker se unen con la petición que lo originó. |
| Rate limit en memoria | 5/min en creación de deploy y en el hook de push | **Es por proceso, no por clúster.** El techo efectivo es 5 × instancias y los contadores se reinician en cada deploy. |
| `requestTimeout: 60_000` | Límite de Node para recibir la petición completa | **No es un deadline de handler.** No existe ninguno: una ruta lenta corre hasta terminar. Los valores `handlerTimeout` de rutas concretas son inertes — Fastify no tiene esa opción. La consecuencia recae en el cliente, que debe tratar su propio timeout como "sigue en marcha". |

### 5.3 Los 14 servicios

| Servicio | Responsabilidad | Observaciones |
|---|---|---|
| `auth` | Canje del token de Neon Auth, sesión JWT, 2FA TOTP, tenants, facturación | Neon Auth es dueño de la credencial y envía el código; la sesión la emite Dockier |
| `users` | Membresías, altas, borrado | El borrado y la jerarquía de roles tienen trampas documentadas |
| `roles` | Roles por tenant y permisos | Borrado duro; sin soft-delete desde `0095` |
| `projects` | CRUD de proyectos, workspaces, tags, env cifrado, wp-config, push-to-deploy | `workspace_id` vive aquí y en ningún otro sitio |
| `git-integration` | Proveedores Git, caches, análisis IA, dependencias, datos sensibles, PR/issues | El servicio más grande: ~9k líneas |
| `deploy` | Los tres pipelines, proveedores cloud, claves SSH, webhooks, teardown | ~21k líneas; el corazón del sistema |
| `domains` | Dominios custom y certificados, en tres ramas: Dokploy, estático, nginx/certbot legado | |
| `network` | BasicAuth y redirects, vía middlewares Traefik de Dokploy o nginx legado | |
| `code-analysis` | Scans: Semgrep, reglas propias, SonarQube, datos sensibles | Ejecución en subproceso |
| `commands` | Comandos on-demand en el contenedor desplegado | Dokploy por SSH; AWS SSM/ECS y Cloud Run Jobs en la ruta legada |
| `processes` | Procesos en background (queue workers) y cron jobs | Instala scripts en el host del servidor |
| `observe` | Heartbeats, logs, actividad del proyecto | |
| `notifications` | Canales email, Slack, webhook, in-app | |
| `integrations` | Gestores de proyecto: Jira, Linear, Asana y otros | |

---

## 6. Frontend

### 6.1 Estructura

```
frontend/src/
  App.tsx            → árbol de providers + rutas lazy
  context/           → Auth, Theme, Permissions, Toast, ScanProgress, Workspace
  services/          → 24 clientes de API, request.ts central
  pages/             → una carpeta por página, con sections/ hooks/ settings/
  components/        → DeployWizard, Layout, primitivas ui/
  config/            → permissions.ts (espejo del backend)
```

El árbol de providers tiene un orden deliberado: `ErrorBoundary` es el nodo más externo, por encima de los providers, de modo que un fallo de render en `/login` o en un provider no deje una página en blanco sin salida; su fallback no depende de ningún contexto porque el tema viene de `data-theme` en `<html>`.

### 6.2 Contratos frontend-backend

| Mecanismo | Implementación |
|---|---|
| Autenticación | `Authorization: Bearer <jwt>`, puesto en `services/request.ts` |
| Workspace activo | Cabecera `X-Workspace-Id`, leída de `localStorage` en cada petición. **No es un claim del JWT**: el workspace cambia varias veces por sesión, dos pestañas pueden estar en workspaces distintos, y un token seguiría siendo válido nombrando un workspace borrado. |
| Progreso de scan | WebSocket en `GET /code-analysis/scans/:scanId/ws`, con el JWT en la query string |
| Permisos en UI | `PermissionsContext` + `PermissionRoute`. La UI **oculta** lo no autorizado; la autoridad real es el pre-handler del backend. |
| Paginación | `limit`/`offset` con `pagination` en la respuesta |

### 6.3 La página de proyecto

Es la superficie más densa del producto. Doce pestañas agrupadas en cinco clusters (`projectTabs.ts`), con el cluster activo en la URL para que un enlace profundo funcione:

| Cluster | Pestañas |
|---|---|
| Understand | Overview, Activity |
| Risk | Security, Sensitive Data, Dependencies |
| Ship | Deployments, Commands |
| Runtime | Processes, Network, Domains, Observe |
| Configure | General, Git, Environment, WordPress, Notifications, Deployments |

El cluster **Runtime** entero desaparece de la navegación mientras el proyecto no haya desplegado nunca: sin runtime que describir serían cuatro callejones sin salida.

### 6.4 Sistema de diseño

La verdad vinculante es `frontend/src/index.css`: base neutra **grafito**, acento primario **arena/ocre**, escalas de tokens `dusk`, `cream` y `seed`, y **Space Grotesk** en todos los roles tipográficos. Temas claro y oscuro por `data-theme`, sobre primitivas shadcn/Radix. La escala *berry* (`dockier-50`…`900`) es **legado**, reservada a estados de severidad y acentos de marketing. La nota de `AGENTS.md` sobre paridad con un sistema hermano `web-berry` está superada y no debe restaurarse.

---

## 7. Modelo de datos

### 7.1 Jerarquía y entidades centrales

```mermaid
erDiagram
    organizations ||--o{ workspaces : "contiene"
    organizations ||--o{ organization_memberships : "miembros"
    organizations ||--o{ roles : "roles propios"
    organizations ||--o{ git_connections : ""
    organizations ||--o{ server_providers : ""
    organizations ||--|| dokploy_tenant_projects : "1 proyecto Dokploy"
    workspaces ||--o{ projects : "RESTRICT"
    roles ||--o{ role_permissions : ""
    permissions ||--o{ role_permissions : ""
    organization_memberships }o--|| roles : "role_id"

    projects ||--o{ deployments : ""
    projects ||--o{ scans : ""
    projects ||--o{ domains : ""
    projects ||--o{ commands : ""
    projects ||--o{ background_processes : ""
    projects ||--o{ scheduled_jobs : ""
    projects ||--o{ heartbeats : ""
    projects ||--o{ project_activity : ""
    projects ||--o| project_env_files : "env cifrado"
    projects ||--o| dokploy_servers : "1 VM"
    projects ||--o| dokploy_applications : "o"
    projects ||--o| dokploy_composes : "o"
    projects ||--o{ dokploy_databases : ""
    scans ||--o{ findings : ""
    domains ||--o{ ssl_certificates : ""
```

### 7.2 Invariantes del modelo

**`workspace_id` vive en `projects` y en ningún otro sitio.** Las ~25 tablas con alcance de proyecto heredan el workspace a través de su `project_id`. Añadir la columna a cada una implicaría backfill, sincronización y un modo de fallo nuevo: una fila cuyo workspace discrepa del de su proyecto. La consecuencia práctica es que el filtro de workspace se aplica en el **listado y la creación** de proyectos; las rutas que ya nombran un `:projectId` autorizan por organización exactamente como antes, así que un enlace profundo a un proyecto de otro workspace del mismo tenant sigue funcionando.

**Un workspace no es una frontera de permisos.** Todo miembro de la organización ve todos los workspaces. No hay tabla de membresías de workspace y la caché de permisos conserva su clave `${userId}:${tenantId}`.

**La relación workspace → projects es `ON DELETE RESTRICT`, no cascada.** Una cascada borraría proyectos que poseen infraestructura cloud viva sin pasar por el teardown, dejando VMs, buckets y distribuciones facturando sin nada en el producto que las nombre. El workspace por defecto no se puede borrar en absoluto.

**Un proyecto tiene una fila de aplicación *o* una de compose, nunca las dos.** `dokploy_applications` y `dokploy_composes` mantienen `UNIQUE (project_id)` cada una; la exclusión mutua se garantiza en código mediante `getProjectResource()`, que consulta compose primero para que una fila de aplicación obsoleta no pueda ganar a un stack vivo.

**`projects.id` es `TEXT`, no UUID.** Es un resto histórico, consistente en todo el esquema.

### 7.3 Cifrado en reposo

Todo secreto almacenado pasa por AES-256-GCM (`shared/auth/crypto.ts`) con `ENV_ENCRYPTION_KEY`, 64 caracteres hex, obligatoria en producción. Formato: `base64(iv):base64(authTag):base64(ciphertext)`.

Cubre: PATs de Git, credenciales de proveedores cloud, claves SSH propias de Dockier, integraciones de gestores de proyecto, contraseñas de reglas de red, ficheros `.env` de proyecto, `wp-config`, y el secreto de firma de los webhooks de push.

El fichero `.env` de un proyecto tiene además una **división deliberada de lectura**: `GET /projects/:id/env` devuelve una vista enmascarada con `project:view` — solo nombres de variables, sin comentarios ni líneas en blanco — y `GET /projects/:id/env/reveal` devuelve el texto en claro con `project:manage`. La vista enmascarada se deriva del parser de env, no de un recorrido línea a línea, porque un valor entrecomillado abarca varias líneas y el enmascarado antiguo devolvía las continuaciones de una clave privada en claro.

### 7.4 Postura de la base de datos

| Aspecto | Estado |
|---|---|
| Acceso del navegador | Ninguno. El frontend no lleva cliente de base de datos; `supabase-js` está desinstalado. |
| Permisos de `anon` | Revocados por completo (`0093`) |
| Permisos de `authenticated` | Solo `SELECT`; las políticas RLS por organización siguen como segunda capa |
| RLS en tablas nuevas | Un trigger lo activa automáticamente (`0084`) |
| Funciones públicas | Endurecidas en `0083` |
| Acceso del backend | Un único cliente `dbClient` (`@supabase/postgrest-js`) contra el PostgREST propio, autenticado con un JWT de servicio firmado con `POSTGREST_JWT_SECRET` |
| Migraciones | `migrations/`, prefijo numérico monótono, aplicadas con `infra/setup-external-db.sh` |

**Trampa operativa que hay que conocer:** un `select` corta silenciosamente en 1000 filas — es el tope de PostgREST (`PGRST_DB_MAX_ROWS`), y el query builder se comporta igual que supabase-js porque es el mismo. Cualquier recuento, suma o recorrido completo debe usar el helper `selectAllRows`. El teardown lo hace precisamente por esto: un stack visible solo en despliegues antiguos nunca se destruiría y seguiría facturando.

---

## 8. Multi-tenancy, autenticación y autorización

### 8.1 Jerarquía

```
organización (tenant)  →  workspace  →  proyecto
```

La organización es la frontera de aislamiento: membresías, roles, permisos, credenciales y toda consulta con alcance llevan `organization_id`. El workspace es **organizativo, no de seguridad**.

### 8.2 Flujo de inicio de sesión

```mermaid
sequenceDiagram
    actor U as Usuario
    participant SPA
    participant API
    participant SB as Neon Auth · Better Auth
    participant DB as Postgres

    U->>SPA: email
    SPA->>SB: emailOtp.sendVerificationOtp
    SB-->>U: email con código
    U->>SPA: código
    SPA->>SB: signIn.emailOtp
    SB-->>SPA: JWT de Neon, EdDSA, 15 min
    SPA->>API: POST /auth/neon/exchange
    API->>SB: verifica contra el JWKS de Neon
    API->>DB: vincula por auth_subject, o por email si está verificado

    alt 2FA activo
        API-->>SPA: challenge JWT, purpose=2fa, 5 min
        U->>SPA: código TOTP o recovery code
        SPA->>API: POST /auth/2fa/verify
        API-->>SPA: JWT de sesión
    else sin 2FA
        API-->>SPA: JWT de sesión
    end
```

Puntos que importan:

- **Neon Auth (Managed Better Auth) es dueño de la credencial y envía el código.** La sesión que usa la API es un JWT HS256 propio, firmado con `JWT_SECRET` (mínimo 32 caracteres, porque un secreto corto se fuerza offline desde un solo token) y que contiene `userId`, `email` y `tenantId`.
- **El challenge de 2FA es un token con `purpose`.** `verifyAuthToken` rechaza cualquier token que lleve `purpose`, de modo que un challenge nunca puede usarse como sesión.
- **No hay ninguna vía que salte el 2FA.** `/auth/demo-login` y `/auth/password/login` existían tras `ENABLE_DEV_LOGIN` y firmaban la sesión sin consultar `isTwoFactorEnabled`; se eliminaron junto con la columna `users.password_hash` (migración `0003`). El segundo factor es ahora obligatorio en todos los caminos.
- **El 2FA tiene recovery codes hasheados y un contador de último uso** (`0090`–`0092`), y el secreto en claro se eliminó del esquema.

### 8.3 Modelo de permisos

Claves `recurso:accion`, declaradas en `shared/permissions/constants.ts` como fuente de verdad y sembradas en la tabla `permissions`.

| Recurso | Acciones |
|---|---|
| `project` | view, create, manage, delete |
| `workspace` | manage |
| `deploy` | view, create, manage |
| `scan` | view, run, manage, create_issue, create_mr |
| `user` | view, manage, delete |
| `role` | view, manage |
| `credential` | view, manage |
| `notification` | view, manage, send |
| `billing` | view, manage |
| `team` | view, create, delete |
| `organization` | manage, delete, ownership:transfer — **owner-only, ningún rol puede tenerlos** |

Los roles son por tenant, con plantillas Admin y Member sembradas al crear la organización.

**Consecuencia operativa importante:** `seedDefaultRoles` solo corre al crear un tenant. Añadir una clave nueva a una plantilla sirve únicamente a organizaciones nuevas; los roles Admin existentes conservan el conjunto con el que fueron sembrados. Una clave nueva llega a un tenant ya poblado **solo mediante un INSERT idempotente ejecutado a mano** (el de `workspace:manage` está documentado en `.kiro/specs/workspaces/plan.md`). Y hay que añadirla también a `frontend/src/config/permissions.ts`, en `PERMISSION_KEYS` y `PERMISSION_SECTIONS`, o el editor de roles no puede concederla.

### 8.4 La caché de permisos y su invalidación

`shared/permissions/authorization.ts` cachea la decisión resuelta por `${userId}:${tenantId}` durante 30 segundos. Ese TTL está bien para una concesión y **mal para una revocación**, porque los permisos que quita una degradación son justo los que hacen falta para deshacerla: un admin degradado conservaba Admin el resto de la ventana y podía restaurarse el rol con una escritura que sobrevivía a la caché.

```mermaid
flowchart TD
    A["Escritura que REDUCE autoridad"] --> B{"¿Qué cambió?"}
    B -->|"updateUserRole"| C["invalidatePermissionCache(userId, tenantId)"]
    B -->|"updateRole: cambia el set del rol"| D["invalidateTenantPermissionCache(tenantId)"]
    B -->|"deleteRole"| E["Nada: se rechaza mientras alguna<br/>membresía mantenga el rol"]
    C --> F["Generación por tenant"]
    D --> F
    F --> G["El resolver captura la generación ANTES de leer la BD<br/>y se niega a cachear si ha avanzado"]
```

Borrar la clave no basta: una resolución ya en vuelo volvería a cachear la respuesta previa a la escritura. De ahí la **generación por tenant**. Y `updateUserRole` rechaza un cambio sobre uno mismo, porque `canManageRole` lo juzgaría contra la autoridad que está siendo reemplazada.

### 8.5 Resolución del workspace

`resolveWorkspaceId()` en `shared/http/workspace-scope.ts`:

- Cabecera presente y perteneciente al tenant → se usa.
- Cabecera que nombra el workspace de **otra** organización → **403**, nunca un fallback silencioso.
- Cabecera ausente → workspace `is_default` de la organización. Es lo que obtienen `curl` y cualquier cliente anterior a la cabecera.

En el cliente, cambiar de workspace **re-escopa la aplicación sin recargar el documento**: `switchTo` escribe el id en `localStorage` de forma sincrónica, incrementa un `epoch` y navega a `/projects`. `Layout` usa ese epoch como `key` del `<Suspense>` enrutado, así que las páginas se remontan y refetchean. El remontaje es el mecanismo, no un accidente: las páginas guardan sus filas en estado de componente y ninguna declara el workspace en sus dependencias. Un test e2e (`frontend/e2e/workspace-switch.spec.ts`) afirma que **no** hay recarga de documento.

---

## 9. Trabajos en background

### 9.1 Colas y propietarios

| Cola | Servicio | Trabajo | Notas |
|---|---|---|---|
| `deploy-pipeline` | deploy | Pipelines de despliegue | `retryLimit: 1`, `expireInSeconds: 1800` |
| `security-scan` | code-analysis | Scans | **`retryLimit: 0`**: un job fallido ya marcó el scan como fallido; un reintento lo re-ejecutaba sin verse y lo volvía a `completed` |
| `command-exec` | commands | Comandos remotos | |
| `config-apply` | domains, network | Aplicación de configuración | |
| `cert-poll` | domains | Cron por minuto: observa certificados | `deadLetter: false` — el cron re-deriva el trabajo pendiente |
| `heartbeat-check` | observe | Heartbeats incumplidos | |
| `repo-analysis` | git-integration | Re-análisis del repo tras un push | |

### 9.2 Garantías y degradación

```mermaid
flowchart TD
    A["enqueue(input)"] --> B{"¿startQueue OK?"}
    B -->|sí| C["register idempotente"]
    C --> D["boss.send"]
    D --> E{"¿jobId?"}
    E -->|sí| F["queued: true"]
    E -->|"null: la política rechazó<br/>por colisión de singletonKey"| G["queued: false, NADA se ejecutó"]
    B -->|no| H["setImmediate: ejecuta en proceso"]
    H --> I["queued: false, SÍ se ejecutó"]
```

- **`retryBackoff` con base de 30 s.** pg-boss usa 0 por defecto, lo que disparaba todos los intentos en segundos y era inútil contra los fallos que dominan aquí: una API de proveedor con rate limit, una dependencia momentáneamente caída.
- **Dead-letter por defecto.** `createWorker` registra `<cola>-dead` y apunta la cola hacia ella con `updateQueue`, porque `createQueue` de pg-boss ignora silenciosamente un `deadLetter` cambiado en una cola existente. **Nadie consume las colas dead-letter a propósito**: un worker ahí re-ejecutaría trabajo que ya falló todos los intentos. Inspección: `select id, created_on, data from pgboss.job where name = '<cola>-dead'`. Reproducción: reenviar ese `data` a la cola original.
- **`queued: false` es ambiguo y hay que leerlo con cuidado:** significa "no esperes a un worker", y cubre dos resultados distintos — la cola no estaba disponible y el handler corrió en proceso, o la cola rechazó el job y **nada** corrió.

---

## 10. Dockier y Dokploy

Esta es la sección central: el despliegue es la capacidad más compleja del producto y la que más se malinterpreta.

### 10.1 Reparto de responsabilidades

```mermaid
graph LR
    subgraph DOCKIER["Dockier decide"]
        D1["Qué repo y qué rama"]
        D2["Estrategia de build:<br/>dockerfile · static · railpack · nixpacks"]
        D3["Puerto de contenedor<br/>que Traefik debe enrutar"]
        D4["Variables de entorno"]
        D5["Credenciales cloud del tenant"]
        D6["Tamaño y región de la VM"]
        D7["Diagnóstico de fallos de build"]
        D8["Orden del teardown"]
    end
    subgraph DOKPLOY["Dokploy ejecuta"]
        K1["Clona el repo en la VM"]
        K2["Construye la imagen"]
        K3["Arranca el contenedor en Swarm"]
        K4["Routing Traefik y TLS"]
        K5["Servicios de base de datos autoalojados"]
        K6["Middlewares: BasicAuth y redirects"]
        K7["Instala Docker, Swarm y la red overlay por SSH"]
    end
    subgraph CLOUD["Cuenta del cliente aporta"]
        C1["La VM: EC2 o Compute Engine"]
        C2["Red: security group o firewall"]
        C3["La factura"]
    end
    DOCKIER -->|API tRPC sobre HTTP| DOKPLOY
    DOCKIER -->|SDK AWS/GCP| CLOUD
    DOKPLOY -->|SSH como root| CLOUD
```

**La frontera exacta:** Dockier nunca construye una imagen de contenedor para un despliegue de servidor; nunca escribe un Dockerfile en la ruta Dokploy; nunca termina TLS. Dokploy nunca ve las credenciales cloud del cliente; nunca decide la estrategia de build; nunca sabe que existe un tenant de Dockier más allá del nombre del proyecto.

### 10.2 Topología actual

```mermaid
graph TB
    API["Backend Dockier<br/>DOKPLOY_API_URL y DOKPLOY_API_TOKEN<br/>ÚNICOS y GLOBALES"]
    DOK["UNA instancia Dokploy<br/>autoalojada por Dockier<br/>guarda la clave SSH privada global"]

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
| **Una sola instancia Dokploy para todo el SaaS** | Es un punto único de fallo del despliegue y la mayor concentración de confianza del sistema: su clave SSH privada abre como `root` todas las VMs de todos los clientes. |
| **Un proyecto Dokploy por organización** (`dokploy_tenant_projects`, `UNIQUE (organization_id)`) | El nombre es el `slug` de la organización, que es `UNIQUE` en la base de datos y ya lleva un sufijo por propietario: identifica al tenant por sí solo, así que dos organizaciones con el mismo nombre visible no colisionan nunca sobre el mismo proyecto Dokploy. El formato anterior, `"<nombre visible> [<org id>]"`, se desbordaba en la UI de Dokploy; la adopción por nombre lo sigue buscando porque la API no permite renombrar un proyecto. |
| **Los workspaces no llegan a Dokploy** | El mapeo es por organización. Los proyectos de workspaces distintos del mismo tenant comparten proyecto Dokploy. Cambiaría si se pasa a una instancia por tenant. |
| **Un proyecto Dockier = una VM** (`dokploy_servers`, `UNIQUE (project_id)`) | Es la decisión de coste dominante del producto: el aislamiento es total y la cuenta la paga el cliente, pero no hay reutilización de cómputo entre proyectos de un mismo tenant. La VM se reutiliza entre redespliegues del mismo proyecto. |
| **Dirección futura** | Posiblemente un Dokploy por tenant, no decidido. Lo que sí está previsto es **empaquetar Dokploy** como se hizo con SonarQube, si es viable. |

### 10.3 Mapeo de entidades

| Entidad Dockier | Entidad Dokploy | Tabla puente | Cardinalidad |
|---|---|---|---|
| Organización | Project + Environment "production" | `dokploy_tenant_projects` | 1:1 |
| Proyecto | Remote Server | `dokploy_servers` | 1:1 |
| Proyecto (app) | Application | `dokploy_applications` | 1:1 |
| Proyecto (compose) | Compose | `dokploy_composes` | 1:1 |
| Servicio de BD del proyecto | mysql / postgres / redis | `dokploy_databases` | 1:N, clave `(project_id, service_type)` |
| Dominio del proyecto | Domain | tabla `domains` propia | 1:N |
| Regla de red | security / redirects | `security_rules`, `redirect_rules` | 1:N |

Las tablas puente guardan además lo que la API de Dokploy **no** devuelve más de una vez: `app_name` (el nombre del servicio Swarm, imprescindible para localizar el contenedor con `docker ps --filter`), `container_port`, `entry_service` y `entry_port`.

### 10.4 Enrutado de pipelines

Tres pipelines, y la elección **no es un flag configurable**: es una propiedad del proyecto.

```mermaid
flowchart TD
    A["Job deploy-pipeline"] --> B{"deployStrategy"}
    B -->|static| C["Pipeline NATIVO<br/>executePipeline<br/>object storage + CDN"]
    B -->|compose| D["assertDokployConfigured<br/>executeComposePipeline"]
    B -->|"vps / managed"| E{"DEPLOY_PROVIDER"}
    E -->|"dokploy (por defecto)"| F["assertDokployConfigured<br/>executeDokployPipeline"]
    E -->|"native (solo local)"| G["executePipeline<br/>requiere CLI de Pulumi"]
    style C fill:#2d4a3e,color:#fff
    style G fill:#5a2d2d,color:#fff
```

- **`static` invierte `DEPLOY_PROVIDER` siempre.** Object storage detrás de un CDN es más barato y más rápido que nginx en un VPS: no consume instancia y se sirve desde el borde. Dokploy no tiene destino equivalente — su *build type* `static` solo copia output de build ya commiteado, que es otra cosa. La misma inversión aplica al teardown: un sitio estático destruido por la vía Dokploy dejaría el bucket, la distribución y el stack de CloudFormation vivos y facturando.
- **`compose` invierte `DEPLOY_PROVIDER` por la razón espejo.** El pipeline nativo construye **una** imagen y corre **un** contenedor: no tiene destino compose al que caer, así que `native` fallaría de forma opaca en lugar de desplegar.
- **`managed` es legado.** Sigue en el esquema de la API, pero el wizard ya no la ofrece y el enrutado la manda a Dokploy. ECS y Cloud Run ya no son destinos del producto.
- **`DEPLOY_PROVIDER=native` para un deploy de servidor no es un rollback soportado.** Esa ruta invoca el CLI de `pulumi`, que `backend/Dockerfile` no instala: falla con *command not found* en cualquier contenedor. Es un escape local, nada más.

### 10.5 El pipeline de aplicación Dokploy

```mermaid
sequenceDiagram
    autonumber
    participant W as Worker
    participant P as executeDokployPipeline
    participant DB as Postgres
    participant K as Dokploy API
    participant CL as Cloud del cliente
    participant VM as VPS

    W->>P: job deploy-pipeline
    P->>DB: guard de idempotencia por estado
    P->>P: resolveRuntimeStartCommand
    Note over P: Primero a propósito: un repo no construible<br/>falla ANTES de crear recurso o VM alguna
    P->>DB: status = building

    rect rgb(30,45,60)
    Note over P,K: 1 · Ensure Project
    P->>K: project.create o adopción por nombre
    K-->>P: projectId + environmentId
    end

    rect rgb(30,45,60)
    Note over P,CL: 2 y 3 · en PARALELO
    P->>DB: Sync Git: lee el PAT cifrado
    P->>P: construye clone URL autenticada
    P->>CL: Provision Server: EC2 RunInstances o GCE insert
    CL-->>P: instanceId + IP pública
    P->>DB: persiste instanceId YA, antes de que SSH pueda fallar
    P->>VM: espera el puerto 22
    P->>K: server.create → server.setup → server.validate
    Note over K,VM: setup instala Docker, Swarm y la red overlay por SSH;<br/>reintentos hasta que docker.enabled Y dokploy-network existan
    end

    P->>DB: status = deploying
    P->>DB: carga el .env del proyecto descifrado

    rect rgb(30,45,60)
    Note over P,K: 4 · Bases de datos autoalojadas
    P->>K: postgres/mysql/redis .create + .deploy
    Note over P: Si el servidor es NUEVO se borran los mapeos previos:<br/>las BD vivían en la caja anterior
    end

    rect rgb(30,45,60)
    Note over P,K: 5 · Configure Application
    P->>K: application.create
    P->>K: saveGitProvider con la clone URL con token
    P->>K: saveBuildType: dockerfile/static/railpack/nixpacks
    P->>K: saveEnvironment: env + PORT/HOST + ajustes Railpack
    end

    rect rgb(30,45,60)
    Note over P,K: 6 · Deploy con reintento, 2 intentos
    P->>K: snapshot de deployment ids, luego application.deploy
    loop sondeo cada 5 s, techo 20 min
        P->>K: deployment.all → estado del registro NUEVO
    end
    alt done
        P->>K: reutiliza dominio o domain.generateDomain + domain.create
    else error
        P->>K: lee el tail del log de build del host
        P->>P: clasificadores deterministas, luego OpenAI
    end
    end

    P->>K: 7 · Post-deploy, red, dominios, verificación HTTP
    P->>DB: infra_state = live, LUEGO status = success + app_url atómicos
```

#### Reglas del pipeline que no son negociables

| Regla | Razón |
|---|---|
| `resolveRuntimeStartCommand` corre **primero** | Un repo no construible falla antes de crear cualquier recurso Dokploy o lanzar una VM |
| El `instanceId` se persiste **antes** de esperar SSH | Un primer deploy que aprovisiona la VM y muere antes de `server.create` dejaría una instancia corriendo sin fila en `dokploy_servers`: huérfana e invisible al teardown |
| Reutilizar un servidor exige **tres** comprobaciones: estado `ready`, existe en Dokploy, **y la VM está viva** | El registro Dokploy sobrevive rutinariamente a la máquina. Un teardown que terminó la VM pero no pudo borrar el registro dejaba un servidor que resolvía: la reutilización "funcionaba" y apuntaba todo el deploy a una instancia terminada |
| Si el servidor **no** se reutiliza, se borran los mapeos de BD | Las BD vivían en la caja vieja. Reutilizar sus mapeos hace que la app conecte a un hostname que ya no resuelve: Laravel cae al arrancar y la URL devuelve Bad Gateway |
| Se sondea el estado del **registro de deployment nuevo**, no el de la aplicación | El `applicationStatus` global puede conservar un `error` rancio de un intento anterior mientras el build nuevo corre, lo que se leía como fallo inmediato |
| `infra_state = live` se escribe **antes** del flip a `success` | Un cliente que confía en el estado del deployment lee una fila de proyecto consistente en su primer refetch, no un `torn_down` rancio |
| La `app_url` se escribe **atómicamente** con `success` | El wizard deja de sondear en cuanto ve un estado terminal: escribirla después capturaba una URL vacía y no mostraba nada |
| Un cancel es control de flujo, no un fallo | `DeployCancelledError` desenrolla el pipeline por el único `catch`, que entonces se salta la escritura de `failed` y la notificación de fallo. Hay un último `isCancelled()` antes del `success` porque la etapa 9 de verificación es una sonda HTTP sin checkpoint posterior |
| Timeout del pipeline: 40 minutos | Los builds reales tardan 8-12 minutos, más 3-5 de aprovisionamiento inicial. La etapa de deploy tiene su propio techo de 20 min por intento |

#### Detección de la estrategia de build

```mermaid
flowchart TD
    A["Análisis del repo"] --> B{"¿Dockerfile en la raíz<br/>y el usuario no ha optado por salir?"}
    B -->|sí| C["dockerfile"]
    B -->|no| D{"¿Output de build YA commiteado?"}
    D -->|sí| E["static<br/>inalcanzable hoy: isStaticSite está fijado a false"]
    D -->|no| F{"¿PHP menor que 8.2?"}
    F -->|sí| G["nixpacks"]
    F -->|no| H["railpack · el estándar"]
```

El `static` de Dokploy **no construye**: envuelve una imagen nginx mínima que hace `COPY` de un directorio de publicación ya presente en el repo. Para un generador estático desde fuentes — Astro, Vite, Angular — falla con `COPY dist .: "/dist": not found`. Esos deben construir con Railpack, que ejecuta install+build y sirve el resultado con Caddy en el puerto 80. Por eso `pipeline.ts` fija `isStaticSite: false`: no hay ninguna señal fiable de "output commiteado" que fluya por el evento de deploy.

Railpack es el builder por defecto, no Nixpacks: sigue versiones de runtime actuales (Nixpacks falla con `undefined variable 'nodejs_24'`), detecta comandos de arranque con más fiabilidad, y la elección no se restringe por lista blanca de lenguajes — una lista blanca dejaba caer repos de lenguaje no reconocido a Nixpacks, donde fallaban.

#### El puerto de contenedor es la decisión de routing

Un puerto equivocado es un **Bad Gateway detrás de un certificado válido**, sin otro síntoma. La cadena de resolución:

| Build type | Puerto | Motivo |
|---|---|---|
| `dockerfile` | `EXPOSE` del Dockerfile; si no lo hay, 80 para PHP y 3000 para el resto | La imagen decide dónde escucha, así que su `EXPOSE` gana a cualquier heurística |
| `railpack` + `kind: static` | 80 | Caddy sirve el bundle |
| `railpack` + Python | 8000 | El provider de Railpack corre gunicorn/uvicorn en 8000, y el start command generado de Django ignora `PORT` |
| `railpack` + Node | 3000, inyectado como `PORT` | Los defaults varían (el adaptador Node de Astro usa 4321); se fija un valor y se enruta al mismo número |
| `railpack` otros | 80 | FrankenPHP y similares |
| `nixpacks` + PHP | 80 | Nixpacks sirve PHP tras nginx |
| resto | 3000 | Convención Dokploy |

La distinción entre `isStaticSite` y `kind: "static"` es sutil y carga peso: una SPA Vite/Angular desde fuentes es `kind: "static"` con `isStaticSite: false`. Sin esa distinción, una SPA en TypeScript se trata como servidor Node y se enruta a 3000 mientras Caddy sirve en 80.

#### Ajustes de Railpack que Dockier aplica por el usuario

Cada uno responde a un fallo real reproducido:

| Ajuste | Qué resuelve |
|---|---|
| `RAILPACK_PHP_EXTENSIONS` con un set Laravel por defecto (`gd intl zip sockets bcmath exif pcntl`) | Railpack solo instala extensiones declaradas en `composer.json`; apps Laravel/Filament reales las necesitan transitivamente y el platform check falla |
| Driver PDO según `DB_CONNECTION` | FrankenPHP no trae ni MySQL ni Postgres. Una app desplegada respondía *"could not find driver"* a cada petición |
| Pin de versión de pnpm vía `RAILPACK_PACKAGES` | La resolución propia de Railpack solo lee el lockfile y aterriza en pnpm 9 para cualquier lockfile moderno, discrepando del pnpm que mise activa en el contenedor |
| `NODE_OPTIONS` dimensionado según el tamaño de la VM | El tamaño viene de la etapa de aprovisionamiento, no de la petición: un servidor BYO no reporta tamaño y el plan elegido no dice nada de su hardware |
| Inyección de `PORT` y `HOST` | Ver la tabla de puertos |

Todos los ajustes se recogen en un *collector* de advisories y se vuelcan al final de un deploy **exitoso**, para que el hueco se arregle en el repositorio en vez de depender para siempre de que la plataforma lo tape.

### 10.6 El pipeline compose

```mermaid
sequenceDiagram
    autonumber
    participant P as executeComposePipeline
    participant DB as Postgres
    participant K as Dokploy API

    P->>DB: lee projects.settings.compose:<br/>fichero, servicio público, puerto
    P->>K: 1 · Ensure Project
    par
        P->>DB: 2 · Sync Git
    and
        P->>K: 3 · Provision Server
    end
    rect rgb(30,45,60)
    Note over P,K: 4 · Configure Compose
    P->>P: Pre-flight: nombra TODA variable que falte<br/>y BLOQUEA el deploy antes de crear nada
    P->>K: compose.create
    P->>K: compose.update → fuente git + composePath
    P->>K: compose.saveEnvironment con createEnvFile: true
    P->>K: compose.loadServices tipo fetch, clona el repo
    end
    rect rgb(74,58,30)
    Note over P,K: 5 · Dominio ANTES del deploy
    P->>K: domain.create sobre el servicio de entrada
    end
    P->>K: 6 · compose.deploy
    loop sondeo
        P->>K: deployment.allByCompose
    end
```

#### Por qué compose es un *tipo de recurso*, no un *tipo de build*

La tabla `compose` de Dokploy no tiene build type y no existe `compose.saveBuildType`: cada servicio construye desde su propio `build:` o corre su propio `image:`. Es paralelo a una aplicación — y a `mysql`/`postgres`/`redis` —, no un séptimo miembro de `DokployBuildType`. **Nada de `configure-app` se traslada:** ni build type, ni run command, ni inyección de `PORT`/`HOST`, ni ajustes de Railpack.

#### El dominio se registra *antes* de disparar el deploy

Es lo contrario de la ruta de aplicación, y la inversión **es** la funcionalidad. El routing de compose son **labels de Docker**, que Dokploy hornea en el fichero compose que escribe en el momento de `compose.deploy`, a partir de los dominios que existan entonces. Un dominio creado después está en la base de datos y en `compose.getConvertedCompose` pero no en los contenedores en marcha: Traefik no tiene router y la URL nueva devuelve su propio `404 page not found` en texto plano. La ruta de aplicación hace bien en resolver su URL después, porque Dokploy escribe el routing de aplicación en un fichero de configuración dinámica de Traefik independiente, que surte efecto sin redesplegar; compose no tiene tal fichero.

> **Diagnóstico de campo:** un 404 con `Content-Type: text/plain` y 19 bytes es de Traefik, nunca de la aplicación.

#### Resolución del puerto de entrada

Dokploy escribe literalmente lo que se le pase a `domain.create` en el label `loadbalancer.server.port` de ese servicio. **Cuando el puerto no se puede determinar, no se adjunta dominio alguno** y el log dice por qué — nunca un 3000 por defecto. Cadena, primer acierto gana (`lib/compose/entry.ts`):

```
ports:  ← el lado CONTENEDOR de "8080:3000"
  → expose:
    → label loadbalancer del propio servicio
      → EXPOSE del Dockerfile de build de ese servicio
        → preguntar al usuario
```

#### Elección del servicio de entrada

No es una heurística de puertos. Orden:

1. En `dokploy-network` **y** sin declarar router Traefik propio — un servicio que se enruta solo ya es alcanzable y no es la puerta de entrada.
2. En `dokploy-network`.
3. Con puerto publicado.
4. Nombre convencional.
5. Rendirse y preguntar.

Los pseudo-servicios de solo build (`network_mode: none`, `entrypoint: ["true"]`) nunca son candidatos.

#### Otras particularidades de compose

| Hecho | Consecuencia |
|---|---|
| Los ficheros compose **no** están en la raíz | `lib/compose/discovery.ts` recorre el árbol completo y rankea candidatos: ruta con `dokploy` → raíz → ruta de deploy/prod → resto; local/dev/test/CI al final |
| `build.context` es relativo al **directorio del fichero compose** | Resolverlo contra la raíz del repo reporta todos los contextos como inexistentes |
| Dokploy **no lee `env_file`** | Las variables del proyecto son la única fuente, vía `compose.saveEnvironment` con `createEnvFile: true`. Esto es lo que hace posible el pre-flight: `${VAR:?…}` aborta `docker compose` y su error solo llega a un log de build que el usuario no puede leer, así que `stageConfigureCompose` bloquea el deploy por adelantado y nombra cada variable que falta |
| Un stack que declara su propia base de datos **la conserva** | Inyectar un segundo Postgres y sobrescribir `DATABASE_URL` apunta un stack que funciona al servidor equivocado |
| `composePath` solo lo puede fijar `compose.update` | `compose.create` lo ignora y conserva el default `./docker-compose.yml`. `serverId` es lo contrario: fijo en el create, ausente del esquema de update |
| `compose.delete` tiene `deleteVolumes: false` por defecto | El teardown debe pasar `true` explícitamente o los volúmenes nombrados del stack sobreviven |
| **No soportados, cada uno por una razón** | **BasicAuth y redirects: imposible** — las tablas `security` y `redirects` de Dokploy referencian `applications.applicationId` y no tienen columna de compose. El applier devuelve un mensaje explícito que nombra el workaround (labels de middleware Traefik en el propio fichero). **Comandos post-deploy y ejecución de comandos:** un stack son N contenedores `<appName>-<servicio>-N`; ejecutar un comando exige nombrar un servicio primero, y la API aún no lo expresa |

### 10.7 Diagnóstico de fallos de build

```mermaid
flowchart TD
    A["Dokploy reporta error"] --> B["Lee errorMessage del registro<br/>+ tail del log de build del host"]
    B --> C{"Clasificadores deterministas"}
    C -->|"OOM"| D["Nombra el paso y sugiere<br/>NODE_OPTIONS o plan mayor"]
    C -->|"pnpm-workspace sin packages"| E["Nombra pnpm-workspace.yaml<br/>NO package.json"]
    C -->|"adaptador de plataforma Astro"| F["Cambiar a @astrojs/node standalone"]
    C -->|"falta start command"| G["Añadir script start"]
    C -->|"patrones de compose"| H["Contexto de build ausente, Dockerfile ausente,<br/>imagen no descargable, variable vacía,<br/>red externa ausente"]
    C -->|"nada reconocido"| I{"¿Hay tail de log?"}
    I -->|sí| J["OpenAI: JSON mode, temperature 0,<br/>log REDACTADO, nunca lanza, null si falla"]
    I -->|no| K["Guía genérica: la causa está<br/>casi siempre en el repositorio"]
```

**Dokploy no tiene IA que arregle un deploy fallido, y nunca la tuvo.** El pipeline llamaba a `application.aiFixDeployment` y afirmaba haber aplicado un fix. Ese procedimiento **no existe** en la API de Dokploy — verificado contra la instancia viva, donde devuelve el mismo 404 sin campo `path` que un nombre nunca implementado, mientras que el 404 de un procedimiento real sí lo lleva. Todo deploy fallido registraba *"Running automated deployment diagnosis…"*, recibía un 404, lo descartaba y reintentaba sin cambios. Un test unitario con fetch mockeado afirmaba la forma de la petición, que es exactamente cómo pasó desapercibido tanto tiempo.

Lo que existe hoy:

- **Clasificadores deterministas primero.** Gratis, exactos, sin llamada de red.
- **Un nivel LLM para la cola larga**, alcanzado solo cuando los clasificadores no encuentran nada **y** se pudo recuperar el tail del log. Usa la clave `OPENAI_API_KEY` de Dockier con `fetch` directo, JSON mode, `temperature: 0`, validación manual de forma y `null` ante cualquier fallo.
- **Diagnostica; no puede arreglar.** Nada puede editar el repositorio del usuario a mitad de deploy. El `{summary, suggestion}` se loguea y se muestra en el wizard.
- **El tail se redacta antes de salir de la red.** Los logs de build hacen eco de valores de entorno. El `ai.analyzeLogs` propio de Dokploy no puede hacer esto: construye el prompt en su servidor a partir de lo que recibe.
- **El prompt se restringe a remedios que el usuario puede aplicar:** su repositorio, sus variables de entorno, o un plan mayor. Nunca "inspecciona el servidor de build" ni "reconfigura CI", a los que no tiene acceso. El `ai.analyzeLogs` de Dokploy sugirió `webpack-bundle-analyzer` para un build de Vite.

`stageDeployWithRetry` reintenta **una vez** porque un build puede fallar de forma transitoria — una descarga de dependencia inestable, un timeout de registry. **No es un retry-after-fix** y no debe describirse así. `DOKPLOY_STAGE.AI_RECOVERY` se conserva como id **reservado y no emitido** para no reciclarlo mientras logs históricos contengan el marcador.

### 10.8 Teardown

```mermaid
flowchart TD
    A["POST /projects/:id/infrastructure/teardown<br/>o borrado de proyecto"] --> B["1 · Borrar dominios<br/>byApplicationId o byComposeId"]
    B --> C["2 · application.delete<br/>o compose.delete deleteVolumes: true"]
    C --> V1{"VERIFICAR: ¿.one devuelve 404?"}
    V1 -->|no| X1["Fallo honesto, la fila de mapeo SE QUEDA"]
    V1 -->|sí| D["3 · Borrar servicios de BD"]
    D --> E["4 · server.remove"]
    E --> F["5 · Terminar la VM<br/>TerminateInstances / instances.delete"]
    F --> G["6 · Borrar filas de mapeo<br/>solo de lo realmente eliminado"]
```

**El orden es *load-bearing*.** Dokploy rechaza `server.remove` mientras el servidor aún aloje un servicio (*"Server has active services"*), así que la aplicación o el stack y todas las bases de datos tienen que irse primero — si no, la VM nunca se termina y **sigue facturando en la cuenta del cliente**.

Tres detalles:

- **Cada borrado se verifica** antes de soltar la fila de mapeo, porque un delete puede devolver OK mientras el recurso persiste. Una fila solo se borra cuando lo que rastrea está realmente fuera, de modo que un teardown fallido queda **reintentable** en lugar de huérfano en silencio.
- **Los dominios de un stack se enumeran con `domain.byComposeId`.** `domain.byApplicationId` no devuelve nada para un stack y dejaría cada host reclamado por un recurso borrado.
- **Matiz del estado reportado:** si la VM se terminó pero algún registro de Dokploy no se pudo borrar, el resultado sigue siendo `torn_down`. La VM es el recurso facturable, así que la facturación ya paró; el mensaje nombra los restos, que no cuestan nada y los puede limpiar un administrador. Los estados posibles son `torn_down`, `partial` y `nothing_to_tear_down`.
- **El timeout del cliente no es un fallo.** El teardown es síncrono y largo; el botón del frontend trataba su propio timeout como error y reportaba un teardown fallido para infraestructura que de hecho ya estaba borrada, invitando a reintentar contra recursos inexistentes. `useInfraTeardown.ts` ahora maneja `ApiError.isTimeout` explícitamente.

### 10.9 Ejecución de comandos y logs en la VM

Dockier instala **dos** claves públicas en cada VM que aprovisiona:

1. La mitad pública de la clave gestionada por Dokploy (`DOKPLOY_SSH_KEY_ID`), para que Dokploy haga su setup.
2. **Una clave propia de Dockier**, generada por proyecto, cuya mitad privada se guarda cifrada en `dokploy_servers.ssh_private_key_encrypted`.

Esa segunda clave es la que permite a Dockier entrar por SSH y ejecutar `docker exec` contra el contenedor de la aplicación: comandos on-demand del panel, comandos post-deploy, instalación de cron, lectura de logs. Localizar el contenedor requiere `app_name`, que Dokploy solo devuelve en el create y por eso se persiste.

> **Trampa de campo:** el contenedor de la aplicación no tiene `ps`. Las comprobaciones de procesos, cron o logs dentro del contenedor desplegado deben hacerse sin él.

### 10.10 Particularidades de la API de Dokploy

Este es el conocimiento que más tiempo cuesta redescubrir. Todo verificado contra la instancia viva.

| Particularidad | Detalle |
|---|---|
| Autenticación | Cabecera **`x-api-key`**, no `Authorization: Bearer`. (La documentación de Dokploy y `docs/operations/dokploy.mdx` dicen Bearer; el código es la verdad.) |
| Convención tRPC sobre HTTP | Mutaciones: `POST /api/<router>.<procedimiento>` con el input en el body. Queries: `GET` con los parámetros como **query params directos** (`?serverId=abc`), **no** en un sobre `?input=<json>`. Enviar el sobre hace que el handler vea `undefined` y responda 400 |
| Respuestas 2xx vacías | `server.setup`, `saveBuildType`, `saveEnvironment`, `deploy` y otras devuelven 2xx con **cuerpo vacío**. Llamar a `response.json()` lanza *"Unexpected end of JSON input"*, que dentro del bucle de reintento convertía un éxito del servidor en un fallo de cuatro intentos |
| `server.create` no devuelve el servidor | Cuerpo vacío. El `serverId` real se resuelve consultando `server.all` por nombre + IP. Hay también idempotencia previa: si ya existe un servidor con ese nombre e IP se reutiliza, porque sin ella cada reintento de un aprovisionamiento fallido creaba otro servidor Dokploy y dejaba su EC2 detrás |
| `project.create` devuelve una forma **envuelta** | `{ project, environment }` en versiones actuales, no un `DokployProject` plano. Leer `project.projectId` directamente da `undefined` y revienta el mapeo con una violación de NOT NULL. El entorno por defecto se resuelve además con fallback a `project.one` |
| Nombres por router inconsistentes | `application.**delete**` (el router de aplicación **no** tiene `remove`), pero `server.remove`, `mysql.remove`, `postgres.remove`, `redis.remove`. Y `redirects.create` en **plural** frente a `security.create` en singular. Llamar a `application.remove` da un 404 de tRPC indistinguible de un "ya no existe", que se traga silenciosamente y la app nunca se borra |
| Ids distintos por motor de BD | `mysqlId` / `postgresId` / `redisId`; el cliente los normaliza a una forma común |
| `compose.loadServices` es una query con efecto secundario | Con `type: "fetch"` **clona el repositorio** antes de parsear. Medido en ~5 s para un repo de 35 MB, pero un repo grande en una conexión lenta supera el timeout de 30 s del cliente. Es la única llamada que recibe un timeout propio; subir el default aflojaría el deadline de todas |
| `createQueue` ignora cambios | (pg-boss, no Dokploy, pero mismo patrón:) `create_queue` termina en `ON CONFLICT DO NOTHING`, así que un `deadLetter` cambiado se ignora en silencio para cualquier cola ya existente. Solo `updateQueue` alcanza una fila existente |
| Sin procedimiento de IA | Ni `application.aiFixDeployment` (no existe) ni uso de `ai.analyzeLogs` (requiere un `aiId` de un proveedor configurado dentro de Dokploy y devuelve markdown sin estructura) |
| Política de reintentos del cliente | 4 intentos con backoff exponencial para 5xx y errores de red; **sin reintento** para 4xx, incluidos 429 y el caso "2xx no-JSON" mapeado a 422 porque un cuerpo malformado no se arregla reintentando |

---

## 11. Deploy estático: la ruta nativa

La única estrategia que **no** pasa por Dokploy. Publica un sitio construido en object storage detrás de un CDN, en la cuenta del cliente.

> **Madurez:** la ruta **AWS** (S3 + CloudFront) está verificada end-to-end, dominios custom incluidos. La ruta **GCP** (GCS + Cloud CDN) no se ha probado a fondo; el código existe y es simétrico, pero su orden de operaciones es el inverso del de AWS (§11.2), que es exactamente donde fallaría primero.

```mermaid
sequenceDiagram
    autonumber
    participant P as executePipeline
    participant H as Host del backend
    participant CL as Cuenta del cliente

    P->>CL: Resuelve credenciales del proveedor
    P->>H: Clona el repo con core.symlinks=false
    P->>H: Carga el contexto del proyecto y analiza el stack
    rect rgb(90,45,45)
    Note over H: installDeps + buildSite ejecutan<br/>EL CÓDIGO DEL TENANT en el host del backend,<br/>con entorno aislado y HOME propio por build
    end
    P->>CL: Sube el output al bucket
    P->>CL: Crea o actualiza CloudFront / Cloud CDN
    P->>CL: Health check y finalize
    P->>H: rm -rf del workdir en el finally
```

### 11.1 Aislamiento del build del tenant

Esta es la parte que merece atención arquitectónica: **la ruta estática ejecuta los scripts de install y build del repositorio del cliente en el host del backend**. Las mitigaciones presentes:

- **Usuario sin privilegios.** El hijo corre como `builder` (uid 10001, creado en `backend/Dockerfile`), no como root. `privilegeDropOptions` en `run-cmd.ts` añade `uid`/`gid` al `spawn` de todo comando marcado `isolateEnv`, con un guard de `getuid() === 0` para que en local — donde el proceso ya no es privilegiado — no falle con EPERM. `installDeps` traspasa el directorio de build con `chown -R` antes de ejecutar nada del repositorio.
- **`isolateEnv`**: el hijo recibe un entorno mínimo (`PATH`, `HOME`, `PNPM_HOME`, `COREPACK_HOME`, locale, `CI`) más lo que el llamante pase explícitamente.
- **Las dos mitades son necesarias, y el entorno por sí solo no servía de nada.** Un hijo del mismo uid puede leer `/proc/<ppid>/environ` y recuperar cada variable con la que arrancó el proceso padre: `ENV_ENCRYPTION_KEY`, `JWT_SECRET`, `SUPABASE_SECRET_KEY`, `DATABASE_URL`, `DOKPLOY_API_TOKEN`. Un `postinstall` de tres líneas en cualquier repositorio publicado como sitio estático bastaba. Bajando a `builder`, ese fichero es ilegible (modo 0400, propiedad de root) — verificado dentro de la imagen y con un deploy estático real en AWS.
- **`HOME` por build**, en el directorio temporal del clon y borrado con él, para que las cachés de gestores de paquetes no se compartan entre builds de tenants distintos. `PNPM_HOME` y `COREPACK_HOME` se redirigen ahí dentro porque los de la imagen (`/pnpm`) son propiedad de root: un build sin privilegios no puede escribirlos, y el fallo sería **silencioso** — la versión de gestor de paquetes que el repo fija en `packageManager` no se podría descargar y correría la de la imagen.
- **El clon es libre de symlinks**: `cloneRepo` pasa `-c core.symlinks=false`, así que un symlink commiteado se materializa como fichero regular con la ruta de destino como contenido. Sin esto el árbol es de autoría del atacante y cada consumidor lo dereferencia: un `.env.example` apuntando a una ruta absoluta del host metía ese fichero en el prompt de OpenAI, y un `Dockerfile` o `.dockerignore` enlazado hacía que el `writeFile`/`copyFile` de esa etapa **creara o truncara** el fichero del host nombrado. Un guard con `existsSync` no sirve: también dereferencia, y un enlace roto se lee como ausente, así que la escritura procede.

**Lo que esto sigue sin cubrir** — y está marcado como `shortcut` en el propio código: la red, y los ficheros que sean legibles por cualquiera. El build ya no puede escribir fuera de su propio directorio ni leer el entorno del backend, pero sigue compartiendo kernel, red y sistema de ficheros con el proceso que sirve la API. El cierre completo es ejecutar el build en un contenedor, o delegarlo al proyecto CodeBuild de la propia cuenta del cliente (`infra/codebuild-builder.ts` ya existe para la ruta AWS).

Un detalle del guard que conviene conocer: si el backend se alojara algún día donde la plataforma fuerza un usuario no root, `tenantBuildIds()` devolvería `undefined` y el build volvería al comportamiento anterior **en silencio**. Hoy es correcto — la imagen corre como root, verificado — pero si eso cambia, el guard debe convertirse en una aserción de arranque.

**Estado:** verificado con un deploy estático real en AWS después del cambio. El build del tenant instala, construye y publica corriendo como `builder`, sin acceso al entorno del backend.

### 11.2 Dominios custom para sitios estáticos

El servicio `domains` tiene **tres** ramas, seleccionadas en este orden por `domains/domain/applier.ts`: **Dokploy → estático → nginx/certbot legado**.

| Aspecto | AWS: S3 + CloudFront | GCP: GCS + Cloud CDN |
|---|---|---|
| Certificado | **Uno** multi-SAN ACM por proyecto, porque una distribución tiene exactamente un `ViewerCertificate`. Los certificados ACM son inmutables en su lista de nombres: cambiar el conjunto de dominios implica un certificado nuevo y un swap | **Uno** gestionado por Google por conjunto de dominios, nombrado desde un hash de ese conjunto, misma restricción de inmutabilidad |
| Región | **Siempre us-east-1**; CloudFront no acepta otra | Global |
| Vía de creación | API de ACM, **no** CloudFormation: `AWS::CertificateManager::Certificate` bloquea la creación del stack hasta que la validación acaba y nunca expone el CNAME de validación, lo que haría imposible un flujo interactivo de "publica este registro" | Compute REST, reutilizando url map e IP anycast. No Pulumi: el programa queda congelado en el momento del plan y un cambio de dominio posterior no tendría workspace que re-ejecutar, y el CLI de Pulumi no está en la imagen |
| Orden | Certificado primero, luego el CDN | **Al contrario**: el front-end HTTPS debe existir primero, porque Google valida alcanzando el balanceador por HTTP en el dominio, así que el registro A debe estar vivo antes de que el certificado pase a ACTIVE (15-60 min) |
| Apex | **Rechazado salvo que el usuario reconozca** que su DNS soporta ALIAS/ANAME/flattening. El rechazo salta al añadir el dominio con `code: "apex_requires_ack"`; el reconocimiento vive en `projects.settings.apexAliasAck` y se poda al borrar el dominio, para que un re-añadido vuelva a explicarse | **Funciona con normalidad**, gracias a la IP anycast dedicada |
| Verificación DNS | CNAME contra el dominio de la distribución, con fallback de flattening. Un chequeo de registro A devolvería IPs rotatorias de edge que nunca coincidirían, y diría al usuario que arregle el tipo de registro equivocado | Registro A contra el `cdnIp` persistido |

Tres reglas que dan dolores de cabeza si se ignoran:

1. **Un redeploy debe preservar los dominios.** `AwsS3Adapter` lee los dominios del proyecto y propaga `DomainAliases`/`CertificateArn`; valores vacíos harían que CloudFormation quitara los alias de la distribución y tumbara un dominio en producción por un push sin relación. Los alias solo se envían junto con un certificado emitido: CloudFront rechaza una distribución con alias y el certificado por defecto.
2. **Nunca bloquear un job esperando una actualización de CDN.** Una actualización de CloudFront tarda 5-20 minutos y los jobs `config-apply` expiran mucho antes. La actualización se inicia y se observa después, con un cron `cert-poll` cada minuto. **`attach_started_at` es el inicio de la FASE actual**, escrito solo cuando el estado que se escribe difiere del persistido: un reloj re-estampado en cada mirada nunca envejece, lo que desactiva en silencio cada deadline y los dos niveles superiores de backoff.
3. **Un sitio desplegado antes de esta funcionalidad necesita un redeploy** antes de poder adjuntar un dominio, porque su stack es anterior a los parámetros `DomainAliases`/`CertificateArn`. El mensaje de error lo dice explícitamente.

> **Aviso de nomenclatura:** en este repositorio "static" significa dos cosas sin relación. La **estrategia de deploy** `static` es esto. El **build type** `static` de Dokploy es un flag dentro del pipeline Dokploy, hoy inalcanzable. Confundirlos cuesta mucho tiempo.

---

## 12. Push-to-deploy y webhooks

### 12.1 Tres credenciales, todas vivas

`POST /projects/:projectId/deploy/hook` acepta **tres** credenciales y las tres deben seguir funcionando:

| # | Credencial | Uso | Nota |
|---|---|---|---|
| 1 | Firma de entrega del proveedor: `X-Hub-Signature-256` de GitHub (HMAC-SHA256 sobre el body crudo) o `X-Gitlab-Token` de GitLab (el secreto en claro) | Webhooks que Dockier registró él mismo | El secreto se guarda **cifrado** en `settings.deployHook`. Estas URLs **no llevan token**, así que nada secreto llega al log de entregas del proveedor |
| 2 | Token aleatorio por proyecto en `projects.settings` | La vía manual y la de un job de CI | Sin columna dedicada ni migración |
| 3 | El prefijo legado `projectId.slice(0, 8)` | Compatibilidad con URLs ya desplegadas | **No es autenticación real**: se deriva del `projectId` de la propia ruta, así que quien pueda construir la URL lo puede calcular. Nunca presentarlo como control de seguridad ni extender el patrón |

Los tokens se comparan con `timingSafeEqual`. La respuesta ante un token malo es **`200 { success: false }`**, no un 401: peor REST, pero un cliente puede depender de ello y cambiarlo rompe contrato.

El rate limit es de 5/min porque es una vía **no autenticada** hacia la operación más cara del producto. Con el token legado derivable de la URL, ese limitador es lo único delante de la ruta — y **es por proceso**: el techo efectivo es 5 × instancias y los contadores se reinician en cada deploy.

### 12.2 El body decide qué despliega una entrega

```mermaid
flowchart TD
    A["POST /deploy/hook"] --> B["classifyPushDelivery(body)"]
    B -->|"push: solo pushes de rama"| C["Despliega la rama del push"]
    B -->|"ping: creación del hook en GitHub"| D["200, sin deploy"]
    B -->|"ignored: tag, payload no reconocido"| E["200 + evento push_ignored en activity"]
    B -->|"manual: sin body"| F["Despliega la rama configurada"]
```

La ruta **ignoraba** el body, así que cualquier POST desplegaba la rama configurada: un push a una rama de feature, un push de tag y el `ping` de creación del hook de GitHub iban todos a producción. Un payload de proveedor no reconocido debe quedarse en `ignored`: caer a `manual` es el bug original. Una entrega descartada registra un evento `push_ignored` en la actividad, porque un push que no despliega nada es exactamente cuando el usuario necesita ver que llegó.

### 12.3 Parsers, registro y matching

- **Estas dos rutas llevan un parser form-urlencoded, con alcance limitado.** El formulario de webhook de GitHub usa por defecto `application/x-www-form-urlencoded` con el JSON en un campo `payload`, y Fastify solo trae parsers de JSON y texto: ese default respondía **415** antes del handler, lo que el usuario solo ve como una entrega en rojo en GitHub. El registro se envuelve en `app.register()` para que el parser no afecte a todas las rutas JSON de la API.
- **Activar el toggle registra el webhook.** No es una escritura de settings cualquiera: la respuesta informa de si el registro funcionó, y el toggle **se queda activado** con la URL manual cuando el proveedor se niega (un token sin `admin:repo_hook` o sin rol Maintainer es el caso común). Volver a activar borra primero el hook previo, para que un repositorio no acabe con dos. Desactivar limpia `settings.deployHook` incluso si el borrado falló, y devuelve el motivo.
- **Bitbucket no se soporta deliberadamente**: no firma ninguna entrega, así que el registro solo podría autenticar por el token de la URL, que es justo lo que el registro existe para evitar.
- **`API_PUBLIC_URL` es lo que hace que todo esto funcione**: es la URL que se entrega al proveedor. Sin ella el backend devuelve la ruta del hook y el frontend le prefija su propia base de API, lo que sirve para `curl` en desarrollo y es inalcanzable para un proveedor.
- **`handleGitPushEvent` compara un `owner/repo` normalizado**, no la cadena cruda. Un webhook nombra el repositorio `owner/repo` mientras `projects.repository` guarda la URL web del proveedor para todo proyecto creado desde el selector de repos. El `.eq("repository", …)` anterior no coincidía nunca, así que el endpoint compartido respondía `{ success: true, triggered: 0 }` a cada push.
- **Quién disparó el deploy está en la fila**: `deployments.triggered_by` con valores `manual | push | hook`.

### 12.4 `requireWebhookSignature` no es un chequeo de proveedor

Nunca lo fue. Espera una cabecera `x-webhook-signature` con un HMAC hex desnudo, que es el esquema **propio** de Dockier: GitHub manda `sha256=…`, GitLab manda un token plano, Bitbucket no firma nada. Así que `POST /deploy/webhook/git-push` **no puede ser llamado por ningún proveedor** — es para un cliente que implemente el esquema de Dockier, típicamente un job de CI — y la UI no debe recomendarlo para un webhook de proveedor. Además su `WEBHOOK_SECRET` es compartido por instancia y la ruta hace matching de proyectos por repo+rama **entre tenants**: justo el fan-out cruzado que la ruta por proyecto evita. Para cualquier cosa de cara a un proveedor, usar la ruta por proyecto.

---

## 13. Análisis de seguridad

### 13.1 Arquitectura del scan

```mermaid
sequenceDiagram
    autonumber
    participant U as Usuario
    participant API
    participant Q as Cola security-scan
    participant W as Worker
    participant S as Subproceso nice 19
    participant DB

    U->>API: POST /code-analysis/scans
    API->>DB: rechaza si el proyecto ya tiene un scan vivo
    U->>API: POST /code-analysis/scans/:id/run
    API->>Q: encola, retryLimit 0
    Q->>W: job
    W->>S: spawn detached, grupo de procesos propio
    S->>S: clona el repo
    par
        S->>S: Semgrep sobre el corpus opengrep
    and
        S->>S: reglas regex de custom_rules
    and
        S->>S: escáner de datos sensibles
    and
        S->>S: sonar-scanner si está configurado
    end
    S-->>W: progreso y notificaciones por IPC
    W-->>U: WebSocket de progreso
    S->>DB: findings deduplicados
    S->>DB: completed, con guard de estado
```

### 13.2 Por qué el subproceso es *load-bearing*

**No inlinear nunca el scan en el proceso de la API.** Semgrep consume la mayoría de los núcleos de la máquina y no se puede limitar — `--jobs` se midió y apenas mueve la aguja. El hijo corre a `nice 19` para que la API gane toda carrera por CPU; sin eso, el sitio completo dejaba de responder durante todo el scan.

| Mecanismo | Detalle |
|---|---|
| **Un grupo de procesos por scan** | El runner se lanza `detached`, así que lidera un grupo que Semgrep y sonar-scanner heredan. Los timeouts y cancelaciones señalan `-pid`, no solo al runner (que dejaba a Semgrep huérfano hasta su propio timeout de 600 s). Hay una pasada final de SIGKILL al cerrar, y los grupos vivos se matan en el `exit` del padre, porque desacoplar también pierde el Ctrl-C de la terminal |
| **El padre limpia lo que un hijo muerto no puede** | El `finally` del hijo nunca corre tras una señal, así que el padre borra el clon (`build-<scanId[0..8]>-*` en tmpdir, **nunca** un barrido amplio) y elimina el proyecto scratch de SonarQube |
| **Deadline de 50 min** | Por debajo del `expireInSeconds` del job (3600), para que el scan falle por la vía normal con su motivo nombrado |
| **El hijo no alcanza el bus de eventos del padre** | `shared/events.ts` no tiene listeners ahí. Las notificaciones y los eventos WebSocket se repiten por el canal IPC; llamar a `emit` desde código de scan no notifica a nadie |

### 13.3 Escrituras de progreso y cancelación

`updateScanProgress` se llama una vez por fichero por motor, todas sin `await`. **Reclama su slot del throttle de 400 ms *antes* del round-trip a la base de datos** — reclamarlo después dejaba pasar a todos los llamantes concurrentes, lo que abría miles de sockets y mataba un scan de 5k ficheros con `EMFILE`. El UPDATE se restringe a `status in (running, pending)` para que una escritura ya en vuelo no pueda borrar el motivo de fallo que `markScanFailed` acaba de guardar.

La cancelación solo estampa `scans.cancel_requested_at`; la instancia que posee el subproceso lo sondea cada 5 s y termina el grupo. Esto funciona con cualquier número de instancias de backend: **no hay registro de subprocesos al que enrutar la petición**. Es una columna dedicada, no una clave en `scans.summary`, porque los escritores de progreso hacen read-modify-write del summary completo y un flag ahí se perdería si aterriza entre una de sus lecturas y su escritura.

Reglas que deben mantenerse:

- Un job cancelado **termina**, no falla. Un job cancelado en cola nunca arranca.
- La cola tiene `retryLimit: 0`. Un job fallido ya marcó su scan como fallido; un reintento lo re-ejecutaba sin verse y lo devolvía a `completed`.
- La escritura final de `completed` tiene guard de estado, igual que `markScanFailed`: un scan marcado como fallido mientras tanto (rancio o cancelado) **se queda fallido** y su resultado se descarta.
- **Un scan corriendo por proyecto**, con índice único parcial (`0089`). `createScan` rechaza por adelantado para no crear una fila huérfana, y `runScan` mapea el 23505 de una carrera perdida al mismo mensaje. Un hermano cuyo dueño murió se reconcilia primero, así que una caída no puede bloquear un proyecto.

### 13.4 Los motores

| Motor | Fuente de reglas | Degradación |
|---|---|---|
| Semgrep | Corpus opengrep curado en `code-analysis/rules/opengrep`, 1571 reglas, 30+ lenguajes. Versión pinneada (1.160.0) | Si no está disponible, el scan sigue con las reglas propias |
| Reglas propias | Tabla `custom_rules`, sembrada al arrancar, con overrides por tenant (`custom_rule_overrides`) y toggles | Siempre corre |
| SonarQube | Instancia Community autoalojada, proyecto scratch por scan | Si no está configurada, el motor se reporta como *skipped*, no como fallo |
| Datos sensibles | Heurísticas de código sobre migraciones SQL, esquemas Prisma, modelos Eloquent, interfaces TypeScript y clases Python. **Sin IA, sin coste** | Siempre corre |
| Dependencias | Parsea `package.json`, `composer.json`, `requirements.txt`, `Gemfile`; consulta la API batch de OSV.dev (gratis, sin clave) | Independiente del scan SAST |

Dos detalles del scanner de ficheros: salta entradas que sean symlinks (la misma decisión que `core.symlinks=false` en el clon, con el mismo trade-off), y la regla de Semgrep pasa `--` antes de los targets porque un fichero llamado `--exclude=x` se parseaba como opción y ocultaba sus propios hallazgos.

---

## 14. Integración Git y flujos de IA

### 14.1 Proveedores

| Proveedor | Estado real en código |
|---|---|
| GitHub | Soportado por completo (`GitHubProvider`) |
| GitLab cloud y self-hosted | Soportado por completo (`GitLabProvider`), incluidos grupos anidados |
| Bitbucket | **No soportado, y no está en el roadmap actual.** El enum lo acepta y `getGitProvider` devuelve `UnsupportedProvider`. Hay soporte parcial disperso — construcción de clone URL, parseo de payload de push — pero no hay cliente de proveedor, así que un usuario puede crear la conexión y nada funcionará. Eso es un hueco de validación, no una funcionalidad a medias: la conexión debería rechazarse en el alta |

La autenticación es por **personal access token**, cifrado en reposo. Es deliberado que Dockier no use el App/OAuth de GitHub ni la integración OAuth de GitLab, y eso tiene una consecuencia directa en Dokploy: los providers nativos de Dokploy (`saveGithubProvider`, `saveGitlabProvider`) están construidos alrededor de una App o integración registrada **dentro de** Dokploy, con `githubId` o `gitlabId` y un `gitlabProjectId` numérico. Dockier no los tiene, y mandar placeholders vacíos hace que Dokploy devuelva 500. Por eso **todo proveedor va por el provider de git custom**, con una clone URL HTTPS autenticada por token. Eso resuelve además los grupos anidados de GitLab de forma natural, porque la ruta completa vive en la URL en vez de partirse en owner/repository.

### 14.2 Flujos de IA

Todos comparten la misma disciplina: `fetch` directo contra OpenAI, JSON mode, validación manual de forma, **nunca lanzan**, y devuelven un estado de fallback en vez de romper la superficie.

| Flujo | Entrada | Salida | Caché |
|---|---|---|---|
| Análisis de proyecto en 8 secciones | Árbol de ficheros y manifiestos | Overview, How It Works, Tech Stack, Architecture, Data & Storage, Code Quality, Security, Deployment | `analysis_cache`, clave repo + rama + SHA de commit |
| Resumen de finding | Un finding | Texto explicativo | — |
| Plan y aplicación de fix | Finding + ficheros relevantes | Diff, luego rama + PR/MR real con reviewer | — |
| Revisión de PR | Diff del PR | Comentario publicado en el PR | — |
| Generación de MR | Fix aceptado | Rama, commit y merge request | — |
| Diagnóstico de fallo de build | Tail redactado del log | `{summary, suggestion}` | — |
| Revisión de Dockerfile | Dockerfile mecánico + manifiestos | Dockerfile revisado o aprobación | Solo ruta nativa |

**La clave de caché debe coincidir con el parser del frontend.** Hay dos parsers de `owner/repo` — `frontend/utils/parseOwnerRepo.ts` y `backend/git-integration/domain/repo-ref.ts` — y una discrepancia entre ellos deja entradas de caché que nadie lee.

### 14.3 La revisión IA de Dockerfile (solo ruta nativa)

Esta capa **solo existe en el pipeline nativo** (`DEPLOY_PROVIDER=native` o deploy estático), donde `analyzeAndGenerate()` genera un Dockerfile:

- **La generación mecánica es la autoridad.** `analyzeRepoConfig()` detecta el stack y `generateDockerfile()` produce el fichero desde plantillas basadas en reglas. Esto siempre corre.
- **La revisión IA es estrictamente best-effort y no fatal.** Cualquier fallo, timeout, respuesta inválida o revisión rechazada cae al Dockerfile mecánico. **Nunca lanza y no puede romper un deploy.**
- **Gating:** solo con `OPENAI_API_KEY` presente **y** `AI_DOCKERFILE_REVIEW !== "off"` **y** cuando el Dockerfile fue generado mecánicamente (no cuando se usa el del propio repo).
- **Validación de la propuesta:** se acepta solo si empieza por `FROM`, contiene `EXPOSE`, mide al menos el 50 % del original, no contiene patrones de secretos y difiere del original. Una revisión idéntica se trata como aprobación.
- **Calibración del prompt:** sesga hacia la aprobación y solo revisa ante problemas concretos (imagen base sin pin, dependencias instaladas después de copiar todo el código, ejecución como root, comando de build/arranque incorrecto, paquetes nativos ausentes, `EXPOSE` equivocado, secretos horneados). No debe hacer cambios estéticos. El modelo es sensible al encuadre: **tras cambiar el prompt o `OPENAI_MODEL` hay que re-ejecutar el smoke test en vivo** (`pnpm --filter @dockier/backend-fastify smoke:ai-review`).
- **Secretos:** `.env` nunca se lee. El contexto es `.env.example` más manifiestos no secretos — pero conviene saber que `readEnvExample` envía el **cuerpo completo** de ese fichero, valores incluidos, no solo los nombres de variable. Cualquier cosa commiteada en esas rutas sale de la red.

---

## 15. Operación del runtime

Cuatro servicios que no aparecen en `PRODUCT.md` pero son funcionalidad real y en uso. Todos describen un **servidor en marcha**, por lo que el cluster Runtime de la página de proyecto no aparece hasta que el proyecto ha desplegado al menos una vez.

### 15.1 Resolución del objetivo de ejecución

Los cuatro comparten un mismo punto de entrada, `resolveProjectRunner` en `shared/service-clients/command-execution.ts`, que es una fachada deliberada sobre el dominio del servicio `commands`.

```mermaid
flowchart TD
    A["resolveProjectRunner(projectId)"] --> B{"¿Tiene mapeo Dokploy?"}
    B -->|sí| C["SSH con la clave propia de Dockier<br/>→ docker exec contra &lt;app_name&gt;"]
    B -->|no, ruta legada| D{"Tipo de objetivo"}
    D -->|EC2| E["AWS SSM SendCommand"]
    D -->|ECS/Fargate| F["ECS RunTask"]
    D -->|Cloud Run| G["Cloud Run Jobs"]
    D -->|dev| H["docker exec local"]
```

### 15.2 `commands` — comandos on-demand

Ejecuta un comando dentro del contenedor desplegado desde el panel del proyecto. Timeout de 2 minutos. Los nombres de contenedor se validan contra `/^[a-z0-9][a-z0-9._-]*$/i` para impedir inyección de shell. Es una cola propia (`command-exec`), de modo que el panel no bloquea.

### 15.3 `processes` — procesos en background y cron

| Entidad | Qué es | Dónde vive |
|---|---|---|
| `background_processes` | Workers de cola: `queue_worker` con comando derivado del runtime (`php artisan queue:work`, equivalentes Node) o `custom` | Tabla + supervisión en el host |
| `scheduled_jobs` | Cron jobs con frecuencia predefinida o expresión custom validada | Script cron instalado en el host del servidor |

Dos defensas explícitas: el nombre de usuario Unix se valida contra `SAFE_CRON_USER` y la expresión cron se revalida al leer, porque filas guardadas antes de la validación de esquema pueden no cumplirla. Los jobs llevan heartbeat propio (`job-heartbeat.ts`), así que un cron que deja de ejecutarse es visible.

Los procesos se **restauran** tras un deploy, en una etapa posterior a los comandos post-deploy, para que una migración de la que depende un worker corra antes.

### 15.4 `observe` — heartbeats, logs y actividad

| Capacidad | Detalle |
|---|---|
| Heartbeats | `POST /projects/:id/heartbeats` crea uno; `GET /heartbeats/:id/ping` es el endpoint público que el job externo golpea. Un worker cron (`heartbeat-check`) marca los incumplidos según frecuencia y periodo de gracia |
| Logs | Tres tipos: `site`, `nginx_access`, `nginx_error`. Lee rutas conocidas de Laravel/PHP y nginx con fallbacks, o los logs del contenedor Dokploy. `LogEntry.source` es `"file"`, `"container"` o `null`; **`null` significa que `content` es un mensaje explicativo, no datos de log** — no hay nada que descargar ni limpiar |
| Actividad | `project_activity`, con búsqueda por descripción. El patrón `ilike` escapa la entrada del usuario (`escapePostgrestLike`), porque un término de búsqueda sin escapar en un filtro PostgREST es inyectable |

### 15.5 `network` — BasicAuth y redirects

Dos ramas:

- **Dokploy:** reconcilia los middlewares Traefik por aplicación. La estrategia es *leer lo que Dokploy tiene, borrarlo todo y recrear desde nuestra base de datos* — idempotente y sin deriva por actualizaciones parciales, igual que el modelo de "regenerar toda la configuración" del applier nginx. Un proyecto **compose** se reporta como proyecto Dokploy aunque este applier no pueda aplicarle reglas, deliberadamente: devolver `false` lo enrutaría al applier nginx/SSM legado, que intentaría reescribir una config de nginx por AWS SSM en un servidor que no corre ninguno de los dos — un fallo confuso en vez de una explicación clara.
- **nginx legado:** genera la configuración y la aplica por SSM en la ruta nativa.

El generador nginx encapsula una lección que se repite en este repositorio: **nunca recuperar estructura de un texto que acabas de renderizar, y nunca dejar que una línea no reconocida caiga al output**. El BasicAuth de sitio completo se devuelve como objeto `rootAuth: { realm, file }` y se emite desde ahí. Antes se empujaba a `locationBlocks` como texto y se recuperaba con `line.includes("location ")`, así que una regla cuyo **nombre** contenía `location ` se clasificaba como bloque de ruta: el bloque raíz conservaba `auth_basic_user_file` y perdía `auth_basic`, lo que hace que nginx **no pida credenciales en absoluto** mientras la lista de reglas y el log de actividad siguen reportando BasicAuth como activo.

### 15.6 `domains` — dominios y certificados

Ya cubierto en §10 (rama Dokploy, con Let's Encrypt vía Traefik) y §11.2 (rama estática). La tercera rama es el applier nginx/certbot legado, que corre en el **sistema operativo del host**, no dentro del contenedor, porque nginx y certbot viven ahí.

El estado de certificado vive en `ssl_certificates` con `provider_ref`, `validation_record`, `verification_state`, `verification_message`, `attach_started_at` e `issued_at` (write-once). El handle del CDN (`distributionId`, `distributionDomain`, `cdnIp`, `staticBucket`) vive en `InfraMetadata` dentro del jsonb `deployments.infra`, sin migración.

---

## 16. Notificaciones e integraciones de gestión

### 16.1 Notificaciones

Cuatro canales: `email` (Resend), `slack`, `webhook` e `in_app`. El canal in-app se siembra activado por defecto (`0042`). Entrega asíncrona vía pg-boss cuando `DATABASE_URL` está configurado.

Los eventos se emiten por el bus en proceso (`shared/events.ts`) y los maneja `registerNotificationEventHandlers`, que corre para **todos** los servicios porque los eventos son in-process. La excepción es el scan: su subproceso no alcanza el bus del padre y debe repetir las notificaciones por IPC.

La metadata de la notificación lleva contexto rico — rama, commit, contexto de deploy o scan — con un **límite de tamaño** que hay que respetar al añadir campos.

### 16.2 Integraciones de gestión de proyecto

**Implementados hoy: Linear y Jira.** `PM_PROVIDERS = ["linear", "jira"]` y el registro de providers contiene exactamente esos dos.

> `PRODUCT.md` y `DESCRIPTION.md` enumeran diez proveedores (Asana, GitHub Issues, GitLab Issues, ClickUp, Monday.com, Notion, Todoist, Basecamp). **Eso no está implementado.** Los issues de GitHub y GitLab sí existen, pero por el servicio `git-integration` (`POST /git/connections/:id/issues`), no por esta vía.

El flujo crea un issue desde un finding con título generado por IA, prioridad mapeada desde la severidad y estimación de esfuerzo. Las credenciales se cifran en reposo en `pm_integrations`.

**La pestaña Integrations de Settings está oculta a propósito** (`visible: false` en `Settings.tsx`): la funcionalidad existe en la API pero su superficie de configuración no se expone todavía. Es una decisión, no un olvido.

---

## 17. Operación y despliegue de la propia plataforma

### 17.1 Topología de despliegue

```mermaid
graph LR
    subgraph CF["Cloudflare"]
        PAGES["Pages: SPA"]
        SECRETS["Secrets Store"]
        BRIDGE["Worker secrets-bridge"]
    end
    subgraph RW["Railway"]
        BE["backend/Dockerfile<br/>healthcheck /healthz<br/>restart ON_FAILURE, máx 10"]
        PGR["PostgREST<br/>sin dominio público"]
    end
    subgraph SB["Neon"]
        PG[("Postgres")]
    end
    DOK["Dokploy autoalojado"]

    PAGES --> BE
    BE --> PGR --> PG
    BE --> DOK
    BRIDGE --> SECRETS
    BE -->|"LOAD_SECRETS_FROM=cloudflare"| BRIDGE
```

### 17.2 Configuración: dos niveles deliberados

| Nivel | Dónde se declara | Quién lo lee |
|---|---|---|
| **Variables que lee el proceso Fastify** | Esquema zod en `backend/src/shared/config.ts`, accedidas por el objeto validado `env` | El backend. Aquí viven los defaults y las reglas de formato, y el esquema es la lista autoritativa |
| **Variables de build y de operación** | Solo en `.env.example`, **deliberadamente no en el esquema** | `MIGRATE_URL` por `infra/setup-external-db.sh`; `GITHUB_APP_*`, `GITLAB_APP_*` y `AWS_*` por tooling; `LOAD_SECRETS_FROM` por el bootstrap de secretos, que corre **antes** de la validación y por tanto no puede depender de ella |

Al añadir una variable: al esquema **solo** si el proceso Fastify la lee; a `.env.example` siempre.

Variables críticas y su comportamiento en producción:

| Variable | Producción |
|---|---|
| `CORS_ORIGIN` | **Falla el arranque** si es `*` |
| `DATABASE_URL` | **Obligatoria**: sin ella no hay cola |
| `WEBHOOK_SECRET` | **Obligatoria**: sin ella los webhooks rechazan todo |
| `ENV_ENCRYPTION_KEY` | **Obligatoria**: todo secreto en reposo depende de ella |
| `DEPLOY_PROVIDER` | Default `dokploy`. Dejar sin fijar |
| `DOKPLOY_API_URL`, `DOKPLOY_API_TOKEN`, `DOKPLOY_SSH_KEY_ID` | Requeridas para desplegar; se avisa al arrancar y se falla rápido al desplegar |
| `DOKPLOY_DEFAULT_SERVER_IP` | **Solo para pruebas.** Registra una IP ya aprovisionada en vez de lanzar una VM. Dejar sin fijar |
| `API_PUBLIC_URL` | Necesaria para que push-to-deploy funcione de verdad |

> **Trampa que ha costado tiempo:** el parseo de comentarios inline difiere según el cargador. El `env_file` de docker compose conserva `KEY=   # nota` como el valor literal `# nota`. Por eso `DOKPLOY_DEFAULT_SERVER_IP` tiene una regex que falla al arrancar en vez de registrar `# nota` como dirección de servidor.

### 17.3 Migraciones

Fuente única de verdad: `migrations/`, prefijo numérico monótono. Se aplican con `pnpm db:migrate` → `infra/setup-external-db.sh`, que usa `MIGRATE_URL` (o `DIRECT_URL`) y no el pooler.

Reglas del repositorio:

- **Toda tabla nueva en `public` necesita `ENABLE ROW LEVEL SECURITY` escrito en su migración.** El event trigger que lo hacía solo desapareció con `0100`, junto con todas las políticas: la RLS queda **activada y sin políticas**, que deniega a cualquiera salvo el rol propietario con el que conecta PostgREST.
- **No se escribe migración para cambios que solo tocan datos** — filas de seed, concesión de permisos, backfill de filas existentes. Esos van como SQL idempotente documentado y ejecutado a mano.
- `/readyz` reporta `migrations: pending` con la lista de versiones, lo que convierte una migración no aplicada en un estado observable.

### 17.4 Secretos

Local: `.env` en la raíz, gitignored. Producción: Cloudflare Secrets Store, con `pnpm secrets:push` y `LOAD_SECRETS_FROM=cloudflare`, resuelto por un Worker puente (`cloudflare/secrets-bridge/`) en el arranque, **antes** de la validación de config.

### 17.5 Desarrollo local

```bash
pnpm install                              # instala + pipx install semgrep==1.160.0
docker compose up -d --wait sonarqube     # SonarQube en :9100, no :9000 (php-fpm)
pnpm backend:dev                          # tsx watch, :4000
pnpm frontend:dev                         # Vite
```

El `docker-compose.yml` de la raíz levanta SonarQube con su propio Postgres — **no** la base de datos de la aplicación, porque SonarQube gestiona su propio esquema y sería un segundo escritor — y opcionalmente el backend construido con el mismo Dockerfile que usa Railway, para que un scan local corra con exactamente las versiones de Semgrep y sonar-scanner que van a producción. El backend en compose y `pnpm backend:dev` se pelean por el puerto 4000 y por la cola: hay que elegir uno.

El servicio backend de compose necesita `init: true`: un scan lanza un runner que lanza Semgrep y sonar-scanner, y sin un init como PID 1 los descendientes huérfanos de un scan matado se reparentan a `node`, que nunca los recoge, y se acumulan como zombies.

### 17.6 Verificación

| Comando | Qué cubre |
|---|---|
| `pnpm typecheck` | `tsc --noEmit` en backend y frontend |
| `pnpm test` | Vitest, 200 ficheros de backend + 61 de frontend |
| `pnpm --filter frontend build` | Gate separado del typecheck: `tsc -b` cachea de forma agresiva y un `.tsbuildinfo` rancio ya ocultó un error real una vez |
| `pnpm design:check` | Detector del sistema de diseño; sale con 2 ante cualquier hallazgo. Las excepciones sancionadas viven en `.impeccable/config.json`, con alcance al fichero que las gana |
| `pnpm test:e2e` | 4 specs Playwright: smoke, responsive de Project Detail a 375/768/1440, alta de proveedor, cambio de workspace |
| `pnpm --filter @dockier/backend-fastify smoke:ai-review` | Smoke en vivo de la revisión IA de Dockerfile |
| `pnpm preflight:dokploy` | Comprobación de configuración contra la instancia Dokploy |

**No hay CI.** `.github/workflows/ci.yml` existe, declara exactamente estos gates y está limitado a `workflow_dispatch`: nunca se ha ejecutado en los runners de GitHub. Todo corre en local.

---

## 18. Deuda técnica, riesgos y decisiones abiertas

Esta sección está deliberadamente separada del resto: todo lo anterior describe el sistema; esto describe lo que hay que decidir.

### 18.1 Riesgos de arquitectura y seguridad

| # | Riesgo | Detalle | Severidad |
|---|---|---|---|
| R1 | **Una sola instancia Dokploy concentra la confianza de todos los clientes** | Su clave SSH privada abre como `root` todas las VMs de todos los tenants. Además es un punto único de fallo para toda capacidad de despliegue, y un objetivo de alto valor | Alta |
| R2 | **El código del tenant se ejecuta en el host del backend** en los builds estáticos | **Mitigado.** El build corría como root y podía leer `/proc/1/environ`, es decir todos los secretos de la plataforma; `isolateEnv` no lo impedía. Ahora baja a un uid sin privilegios (§11.1). Queda abierto el aislamiento de red y de sistema de ficheros: el cierre completo es construir en contenedor o en el CodeBuild del cliente | Media |
| R3 | **El entorno de producción comparte credenciales con el desarrollo local** y está atrasado | Un script, un backfill o una consulta tmp ejecutada desde el checkout local con el `.env` de la raíz apunta a la base de datos de producción | Alta |
| R4 | **El rate limit es por proceso** | El techo real es 5 × instancias y los contadores se reinician en cada deploy. En la ruta no autenticada del hook de push es la única defensa delante de la operación más cara. Antes de escalar horizontalmente: aceptar el techo multiplicado o mover el store a Redis | Media |
| R5 | **La credencial legada del hook de push es derivable de la URL** | Se mantiene solo por compatibilidad con URLs ya desplegadas. Cada hook que siga usándola es efectivamente público | Media |
| R6 | **`WEBHOOK_SECRET` es compartido por instancia** y `POST /deploy/webhook/git-push` hace matching de proyectos **entre tenants** por repo+rama | Fan-out cruzado de tenants. Preferir siempre la ruta por proyecto | Media |
| R7 | **No hay deadline de handler** | `requestTimeout` solo acota la recepción de la petición; los `handlerTimeout` de rutas son **inertes**. Una ruta lenta corre hasta terminar y el cliente debe tratar su propio timeout como "sigue en marcha" | Media |
| R8 | **Sin CI** | Ningún gate automático antes de mergear. Todo depende de que cada persona ejecute la verificación en local | Media |
| R9 | **Las colas dead-letter no tienen consumidor** | A propósito, pero significa que un job agotado solo se recupera con intervención manual. No hay alerta | Baja |
| R10 | **Sin objetivo formal de accesibilidad** | Hay base de facto (`prefers-reduced-motion`, ARIA, dos temas, responsive hasta móvil), pero ninguna conformidad declarada. Conviene decidirlo antes de que sea caro de retrofitear | Baja |

### 18.2 Código muerto o inalcanzable

| Qué | Estado | Recomendación |
|---|---|---|
| Adapters `aws-ecs.ts`, `gcp-cloudrun.ts`, `aws-ec2.ts` y `infra/pulumi-workspace.ts` | Solo alcanzables con `DEPLOY_PROVIDER=native` para un deploy de servidor, que **no funciona en contenedor** (sin CLI de Pulumi en la imagen). La estrategia `managed` ya no es producto | Candidatos a borrado. Decidir y ejecutar: hoy son miles de líneas que un lector razonable toma por vivas |
| Estrategia `managed` en el enum de la API y etiquetas de UI ("Running on ECS Fargate") | El wizard solo ofrece `vps`, `static` y `compose`; el enrutado manda `managed` a Dokploy | Retirar del enum tras comprobar filas históricas en `deployments.deploy_strategy` |
| `POST /deploy/tofu/generate` y `deployments.tofu_script` | `generateTofuPreview` **no genera OpenTofu**: produce un fichero de pares clave-valor. El pipeline nativo usa la columna para el programa y el estado de Pulumi | Decidir si la previsualización aporta algo. Hoy sugiere una capacidad que no existe |
| Build type `static` de Dokploy | Inalcanzable: `pipeline.ts` fija `isStaticSite: false` | Mantener el manejo (el puerto 80 ya está contemplado) pero no describirlo como funcionalidad |
| `DOKPLOY_STAGE.AI_RECOVERY` | Id reservado y **no emitido** | Mantener reservado mientras haya logs históricos con el marcador |
| Pipeline nativo (`lib/build-pipeline.ts`, `pipeline/`) | **No es borrable:** sigue siendo la ruta viva de los deploys estáticos bajo `DEPLOY_PROVIDER=dokploy` | No tocar pensando que es legado muerto |

### 18.3 Funcionalidad anunciada que no existe

| Anuncio en `PRODUCT.md` / `DESCRIPTION.md` | Realidad en código |
|---|---|
| Bitbucket soportado | **Solo GitHub y GitLab están soportados**, y Bitbucket no está en el roadmap actual. El enum lo acepta y `getGitProvider` devuelve `UnsupportedProvider`: el alta de conexión debería rechazarlo |
| Diez gestores de proyecto (Asana, ClickUp, Monday, Notion, Todoist, Basecamp, GitHub/GitLab Issues) | **Linear y Jira.** Los issues de GitHub/GitLab existen pero por `git-integration`, no por esta vía. La pestaña de Settings está oculta a propósito, así que hoy no hay forma de configurarlos desde la UI |
| Despliegue a ECS y Cloud Run | Retirado del producto; ver §18.2 |
| Tenancy plana sin jerarquía | Hay organizaciones **y** workspaces desde `0098` |

Hay además **controles de UI que no persisten nada**, catalogados en el repositorio: conviene auditarlos antes de que un usuario reporte "cambié un ajuste y no se guardó".

### 18.4 Decisiones abiertas

| # | Decisión | Contexto |
|---|---|---|
| D1 | **¿Un Dokploy por tenant, o empaquetado?** | Resolvería R1. Lo previsto con más seguridad es **empaquetar Dokploy** como se hizo con SonarQube, si es viable. Una instancia por tenant sigue sin decidirse y arrastraría los workspaces al mapeo |
| D2 | **¿Un proyecto = una VM es definitivo?** | Es el eje de coste del producto. Compartir servidor entre proyectos de un tenant reduciría cómputo y rompería el aislamiento actual |
| D3 | **¿Builds del tenant en contenedor o en el CodeBuild del cliente?** | Cierra el resto de R2. La parte urgente (lectura de los secretos de la plataforma) ya está cerrada bajando privilegios |
| D4 | **¿Reactivar CI?** | El workflow ya declara los gates correctos; solo hay que restaurar los triggers y aceptar la iteración inicial |
| D5 | **¿Objetivo de conformidad de accesibilidad?** | Sin decidir |
| D6 | **Los agregados del Dashboard** (`open_findings_total`, `latest_scans_for_projects`, `actionable_finding_counts`, badges, favicon-batch) están marcados para eliminación | No invertir trabajo ahí. Nota a conocer: esos recuentos son **tenant-wide** y no coinciden con la lista de proyectos del workspace activo |
| D7 | **¿Qué hacer con los appliers legados** de nginx/certbot (dominios) y nginx/SSM (red)? | Solo alcanzables en la ruta nativa, que hoy es exclusivamente estática — donde no aplican. Probablemente borrables con los adapters de R18.2 |

### 18.5 Cobertura de verificación

| Área | Estado |
|---|---|
| Deploy Dokploy, aplicación single-service | Verificado end-to-end, incluido teardown |
| Deploy compose, single y multi-service | Verificado end-to-end, incluido teardown en ambos |
| Dominios custom en multi-service | **Sin probar** |
| `commands` y `processes` en multi-service | **Sin probar** (sí probados y sin incidencias en single-service) |
| Deploy estático AWS | **Verificado end-to-end**, incluidos dominios custom sobre S3 + CloudFront, y de nuevo tras bajar privilegios en el build del tenant (§11.1) |
| Deploy estático GCP | **Sin probar a fondo.** El adapter y el front-end HTTPS por Compute REST existen, pero la ruta GCS + Cloud CDN no se ha ejercitado como la de AWS |
| Flujos de IA de git-integration | Testeables offline sin clave real de OpenAI |
| Servicios de backend sin cobertura de tests | Existen huecos catalogados; no asumir que un servicio tiene cobertura por el hecho de tener `__tests__/` |

---

## 19. Glosario

| Término | Significado en este sistema |
|---|---|
| **Tenant / organización** | La frontera de aislamiento. Toda fila con alcance lleva `organization_id`. Sinónimos en el código: `tenantId`, `organization_id` |
| **Workspace** | Capa organizativa entre organización y proyecto. **No** es frontera de permisos. `workspace_id` solo existe en `projects` |
| **Proyecto** | Un repositorio más una rama, con su infraestructura. `projects.id` es `TEXT` |
| **Deploy strategy** | Propiedad del despliegue que elige pipeline: `vps`, `compose`, `static` y el legado `managed` |
| **Build type** | Elección interna del pipeline Dokploy: `dockerfile`, `railpack`, `nixpacks`, `static` |
| **Native pipeline** | `executePipeline`. Hoy solo sirve deploys estáticos; con `DEPLOY_PROVIDER=native` serviría deploys de servidor pero necesita el CLI de Pulumi |
| **Dokploy Application** | Un recurso Dokploy: un contenedor desde un repositorio |
| **Dokploy Compose** | Un recurso Dokploy: N contenedores desde el fichero compose del repositorio. Un **tipo de recurso**, no un tipo de build |
| **Entry service / entry port** | El servicio del stack compose al que se adjunta el dominio y el puerto en el que escucha. Sin ambos no se adjunta dominio |
| **Advisory** | Ajuste que Dockier aplicó por el usuario y reporta al final de un deploy exitoso, para que se arregle en el repositorio |
| **`infra_state`** | Estado de la infraestructura del proyecto: `none`, `live`, `torn_down`. El botón de Tear Down exige `live` |
| **`triggered_by`** | Origen del despliegue: `manual`, `push`, `hook` |
| **Marcador de etapa** | `[stage:xxx]` en el log de deploy. El wizard parsea estos marcadores para renderizar la línea temporal |
| **Generación de permisos** | Contador por tenant capturado antes de leer la base de datos, que impide cachear una decisión obsoleta |
| **`sslip.io`** | Dominio gratuito que embebe la IP del servidor, por lo que resuelve sin configurar DNS. Lo que Dockier asigna a un deploy sin dominio custom. Solo HTTP |
| **`shortcut:`** | Convención de comentario del repositorio: marca un atajo deliberado, con su límite y la condición para mejorarlo |

---

## Apéndice A — Mapa de ficheros clave

| Para entender… | Leer |
|---|---|
| El arranque y el endurecimiento HTTP | `backend/src/app.ts`, `backend/src/run-server.ts` |
| Las variables de entorno y sus reglas | `backend/src/shared/config.ts` |
| El enrutado de pipelines | `backend/src/services/deploy/domain/worker.ts` |
| El pipeline Dokploy de aplicación | `.../dokploy/pipeline.ts` y `.../dokploy/stages/` |
| El pipeline compose | `.../dokploy/compose-pipeline.ts`, `lib/compose/` |
| Las trampas de la API de Dokploy | `.../dokploy/client.ts` |
| El teardown | `.../lifecycle/dokploy-teardown.ts`, `.../lifecycle/project-teardown.ts` |
| Los dominios estáticos | `services/domains/domain/static/` |
| El scan | `services/code-analysis/domain/scan-worker.ts`, `run-scan-subprocess.ts` |
| Permisos y su caché | `shared/permissions/authorization.ts`, `constants.ts` |
| Colas y workers | `shared/database/queue.ts` |
| Alcance de workspace | `shared/http/workspace-scope.ts`, `frontend/src/context/WorkspaceContext.tsx` |
| El wizard de deploy | `frontend/src/components/DeployWizard/` |
| Invariantes de implementación en detalle | `AGENTS.md` |
| Runbook de Dokploy | `docs/operations/dokploy.mdx` |
