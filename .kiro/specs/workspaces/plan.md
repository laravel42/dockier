# Workspaces — plan de implementación

> **Estado: implementado (fases 1-3) el 2026-12. Falta aplicar la migración `0098_workspaces.sql` en Supabase (`pnpm db:migrate`) — el código ya está en el repo y la columna todavía no existe en la base.**
>
> Cambios respecto a este plan, decididos al implementar:
> - `project_tags` y `notifications` **no** llevan `workspace_id`. Las etiquetas son un vocabulario compartido y sus asignaciones son por proyecto, así que filtran solas; la campana queda del tenant completo, coherente con que todo miembro ve todos los workspaces. El patrón `workspace_id` nullable sigue disponible si algún día se quieren dividir.
> - La resolución del workspace activo es una función (`resolveWorkspaceId` en `shared/http/workspace-scope.ts`) llamada desde las dos rutas que la necesitan, no un plugin global: así ninguna otra ruta paga una consulta por request.
> - Las rutas de workspaces viven en el servicio `projects` (`routes/workspaces.ts`), no en un servicio nuevo, para no añadir una entrada a `SERVICE_NAMES` (que es también una unidad desplegable).
> - `projects.workspace_id` queda **nullable**, como `organization_id`: hay filas legacy sin organización que el backfill no puede colocar y un `NOT NULL` haría fallar la migración.
> - Permiso propio `workspace:manage` para crear/renombrar/borrar, en la plantilla Admin y no en Member. No `organization:manage`: es owner-only por diseño (`OWNER_ONLY_PERMISSIONS`, ningún rol lo puede tener), así que ningún Admin veía los botones. Los Admin **que ya existen** necesitan el grant una vez a mano (ver "Puesta en marcha"), no una migración: `seedDefaultRoles` solo corre al crear un tenant, así que las organizaciones nuevas lo reciben solas.
> - Las pestañas de Settings pasaron a vivir en la URL (`?tab=`), para que "Manage workspaces" del switcher aterrice en la pestaña correcta y no en Profile.
> - Mover un proyecto se expone en Project → Settings → General (fila "Workspace", visible con más de un workspace), no solo por API.

## Puesta en marcha

1. **Migración del esquema** (esta sí es una migración: crea tabla y columna):

   ```bash
   pnpm db:migrate          # aplica 0098_workspaces.sql
   ```

2. **Grant de `workspace:manage` a los Admin existentes** — una sola vez por base de datos ya poblada, por comando y no por migración (no toca el esquema). Idempotente, se puede repetir:

   ```bash
   psql "$MIGRATE_URL" <<'SQL'
   insert into permissions (id, key, resource, action, description)
   values ('workspace:manage', 'workspace:manage', 'workspace', 'manage', 'Create, rename, and delete workspaces')
   on conflict (key) do nothing;

   insert into role_permissions (role_id, permission_id)
   select r.id, 'workspace:manage' from roles r where r.system_key = 'admin'
   on conflict (role_id, permission_id) do nothing;
   SQL
   ```

   El `insert` en `permissions` es por si el backend aún no ha reiniciado: `seedPermissions` lo hace solo en el próximo arranque que cree un tenant. Se identifica el rol por `system_key = 'admin'`, no por nombre, porque un tenant puede haberlo renombrado. Member queda fuera a propósito.

   Tras el grant, un Admin ve los botones en cuanto expire la caché de permisos (30 s).

**Riesgo de hacerlo por comando:** no queda constancia en el repo de si se aplicó, y cualquier otra base ya poblada (staging, el portátil de otro) necesita la misma ejecución manual. Si algún día aparece un entorno nuevo con datos viejos y los Admin no ven los botones, esto es lo primero que hay que mirar.

Jerarquía objetivo: `organization` (tenant, ya existe) → `workspace` (nuevo) → `project` → todo lo demás.

## Punto de partida (verificado en el código)

- `tenantId` del JWT **es** `organizations.id`. 456 referencias a `organization_id` en `backend/src`, 0 en el frontend (el frontend nunca ve el tenant: va dentro del token).
- 49 tablas. De las que llevan `organization_id`, **la mayoría también lleva `project_id`**: `deployments`, `scans`, `domains`, `commands`, `background_processes`, `scheduled_jobs`, `security_rules`, `redirect_rules`, `project_env_files`, `project_wp_configs`, `project_activity`, `heartbeats`, `ssl_categories`/`ssl_certificates`, los `*_cache`, `dokploy_*`.
- Solo estas llevan `organization_id` **sin** `project_id`: `projects`, `users`, `roles`, `organization_memberships`, `git_connections`, `server_providers`, `ssh_keys`, `notification_channels`, `notifications`, `pm_integrations`, `project_tags`, `custom_rules`, `custom_rule_overrides`, `opengrep_rules`, `sonarqube_rules`, `engine_settings`, `quality_gates`, `findings`, `repo_cache`.
- `projects` se consulta en 10 archivos (24 queries). `requireProjectAccess` (`shared/http/project-access.ts`) ya es el chokepoint de toda ruta con `:projectId`.

## Decisión 1 — `workspace_id` va en `projects`, no en 25 tablas

Todo lo que cuelga de un proyecto hereda el workspace por `project_id`. Poner `workspace_id` en cada tabla hija obliga a tocar ~450 call sites, a backfillear 25 tablas y abre un modo de fallo nuevo: una fila cuyo `workspace_id` no coincide con el de su proyecto.

Consecuencia: el filtro por workspace se aplica **solo en los endpoints de lista/creación de proyectos y en los agregados del Dashboard**. En las rutas `:projectId` el workspace se *deriva* del proyecto; la autorización sigue siendo org + permiso (ver Decisión 4).

## Decisión 2 — recursos de organización: `workspace_id` nullable = compartido

Fase 1 los deja tal cual (compartidos por toda la organización): `git_connections`, `server_providers`, `ssh_keys`, `notification_channels`, `pm_integrations`, roles/permisos/miembros, y toda la configuración de herramientas de seguridad (`custom_rules`, `opengrep_rules`, `sonarqube_rules`, `custom_rule_overrides`, `engine_settings`, `quality_gates` — AGENTS.md define los overrides de reglas como política de organización; partirlos por workspace es otro diseño).

Si más adelante se quiere dividir alguno, el patrón es `workspace_id UUID NULL REFERENCES workspaces(id)` con **NULL = visible en todos los workspaces**, y el filtro `.or("workspace_id.is.null,workspace_id.eq.<ws>")`. Nada que exista hoy necesita backfill con eso.

Sí se dividen en fase 1, porque son listas que el usuario ve por workspace:
- `project_tags` → `workspace_id NOT NULL` (son etiquetas de proyectos).
- `notifications` → `workspace_id NULL` (las de organización quedan NULL y se ven siempre). Es la única tabla hija que necesita columna propia: no tiene `project_id` y la campana saldría mezclada.

## Decisión 3 — el workspace activo viaja en un header, no en el JWT

`X-Workspace-Id`, puesto en un sitio del frontend (`services/request.ts`, junto al `Authorization`), resuelto por un plugin nuevo `shared/http/workspace-scope.ts` que:

1. lee el header, valida que el workspace existe y que su `organization_id === auth.tenantId` (si no: 403, nunca fallback silencioso a otro workspace);
2. si el header falta, usa el workspace `is_default` de la organización (compatibilidad con clientes viejos y con `curl`);
3. deja `request.workspaceId`.

Por qué no en el JWT como `switchTenant`: obligaría a re-firmar el token en cada cambio, rompería dos pestañas en workspaces distintos, y dejaría tokens válidos apuntando a un workspace borrado. El header además no toca `verifyAuthToken` ni la firma de sesión.

Riesgo asumido: un endpoint de lista que se olvide de filtrar muestra proyectos de otro workspace. Mitigación: el filtro vive dentro de `listProjects`/`getDashboardStats`, no en las rutas, y un test de scope (abajo) lo cubre.

## Decisión 4 — el workspace es organizativo, no una frontera de permisos (decidido)

Todo miembro del tenant ve todos los workspaces. El workspace agrupa y filtra; la autorización sigue siendo organización + permiso, exactamente como hoy. Por tanto:

- **No** hay `workspace_memberships`.
- El cache de permisos mantiene su clave `${userId}:${tenantId}` y sus invalidaciones intactas.
- `requireProjectAccess` **no** filtra por workspace: un deep link a un proyecto de otro workspace del mismo tenant sigue funcionando (el frontend mueve el selector al workspace del proyecto).
- Ningún permiso nuevo. Gestionar workspaces va con `organization:manage`, verlos con `project:view`.

La alternativa (un miembro solo ve sus workspaces) exigiría la tabla de membresías, re-llavear el cache a `${userId}:${tenantId}:${workspaceId}` con su generación por tenant, y el chequeo en `requireProjectAccess`. Nada de este plan la bloquea si algún día se quiere, pero no se construye nada "por si acaso" para ella.

## Fases

### Fase 1 — esquema y backfill (1 migración)

`supabase/migrations/0098_workspaces.sql`:

```sql
create table if not exists workspaces (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null,
  slug text not null,
  is_default boolean not null default false,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (organization_id, slug)
);
create unique index workspaces_one_default on workspaces(organization_id) where is_default;
```

- `projects.workspace_id uuid references workspaces(id)`, `project_tags.workspace_id`, `notifications.workspace_id` (nullable).
- Backfill: un workspace `Default` (`slug: 'default'`, `is_default: true`) por organización existente; `update projects set workspace_id = <default>`; igual para `project_tags`. Después `alter column workspace_id set not null` en `projects` y `project_tags`.
- `create index idx_projects_workspace on projects(workspace_id)`.
- RLS: la migración 0084 la activa automáticamente en tablas nuevas, pero hay que añadir la policy de lectura org-scoped como en 0082, o Supabase avisa por advisor.
- El `on delete cascade` de `workspaces → projects` **no** se pone: borrar un workspace con proyectos debe refusarse en el dominio (mismo criterio que `deleteRole`), porque un cascade se llevaría infra desplegada sin pasar por teardown.

### Fase 2 — backend

- `shared/http/workspace-scope.ts` (plugin de la Decisión 3) + registro en `app.ts`.
- `services/workspaces/` nuevo servicio: `GET/POST/PATCH/DELETE /workspaces`, `GET /workspaces/:id`. Permisos: lectura con `project:view`, escritura con `organization:manage`. Delete refusa si quedan proyectos.
- `createTenant` (`auth/domain/tenant.ts`) crea el workspace `Default` junto con la organización y los roles. Sin eso, una organización nueva no tiene dónde crear proyectos.
- `projects/domain/projects.ts`: `listProjects` filtra por `workspace_id`; `createProject` lo escribe; `getProject` lo devuelve. Nada más cambia ahí.
- **Agregados del Dashboard: no se tocan.** `open_findings_total(p_organization_id)`, `latest_scans_for_projects`, `actionable_finding_counts`, `favicon-batch.ts` y las rutas de badges siguen agregando por organización. Decidido así porque esa parte del producto se va a eliminar pronto; dividirla por workspace sería trabajo que se borra. Límite conocido: los números del Dashboard son del tenant completo y no coinciden con la lista de proyectos del workspace activo.
- `notifications`: escribir `workspace_id` cuando el evento tiene proyecto; la lista filtra `workspace_id.is.null,workspace_id.eq.<ws>`.
- Mover un proyecto entre workspaces: `PATCH /projects/:id` con `workspaceId`. Es un `update` de una columna; no toca infra ni Dokploy.
- **Workers y colas no cambian**: los jobs de pg-boss llevan `projectId`/`tenantId` y consultan por `organization_id`; el workspace se deriva del proyecto cuando hace falta. Es el beneficio directo de la Decisión 1.

### Fase 3 — frontend

- `services/session.ts`: `getWorkspaceId`/`setWorkspaceId` en localStorage (junto a token y userId).
- `services/request.ts`: añade `X-Workspace-Id` cuando existe. Un sitio.
- `services/workspaces.ts` + `WorkspaceSwitcher` **a la derecha del logo** en `TopNavbar.tsx`: la celda izquierda del grid pasa de `<AppBrand>` suelto a `flex items-center gap-2 min-w-0` con el brand y el switcher. Un `DropdownMenu` (el primitivo de la casa, ya importado en ese archivo), no un `<select>`.
  - El grid de la barra es `[1fr_auto]` / `lg:[1fr_auto_1fr]`, así que el switcher come del `1fr` izquierdo: trigger con `max-w-[10rem] truncate` para que un nombre largo no empuje la navegación central.
  - Responsive: oculto por debajo de `sm` (ahí el logo ya comparte fila con el botón de menú y el perfil) y renderizado como primera fila del `Drawer` móvil, con la misma lista.
  - Al cambiar: `switchTo` del `WorkspaceContext` escribe el id, sube un `epoch` y navega a `/projects`. `Layout` usa ese `epoch` como `key` del `<Suspense>` de las rutas, así que las páginas se remontan y vuelven a pedir datos con el header nuevo — sin recargar el documento y sin re-login. El `epoch` no cambia en la primera carga, así que una visita normal no paga un fetch extra. Si estás en el detalle de un proyecto de otro workspace, salir a la lista evita quedarse mirando algo que ya no está en el workspace activo.
  - Un solo workspace (el caso de toda cuenta existente tras el backfill): el switcher igual se muestra, con la opción de crear otro. Esconderlo con uno solo haría la función indescubrible.
- Pantalla de gestión en `Settings` (crear, renombrar, borrar, mover proyectos).
- Deep links: en fase 1 la URL no lleva workspace. Si entras a un proyecto de otro workspace, el header no coincide con el proyecto; como `requireProjectAccess` no filtra por workspace, funciona, y el frontend puede cambiar el selector al workspace del proyecto al cargarlo. Meter el workspace en la URL (`/w/:slug/...`) es un cambio de routing completo: fase 5, si lo pides.

### Fase 4 — no existe

Era las membresías por workspace. Descartada por la Decisión 4.

## Pruebas

- Test de scope en `services/projects/__tests__/`: dos workspaces de la misma organización, `listProjects` de uno no devuelve los proyectos del otro.
- Test del plugin: header de un workspace de otra organización → 403; header ausente → workspace default.
- Test de borrado: workspace con proyectos → error, no cascade.
- `shared/__tests__/test-helpers.ts` y los fixtures que insertan `projects` necesitan `workspace_id` (si la columna queda NOT NULL, los tests que insertan proyectos fallan hasta actualizarlos).

## Lo que deliberadamente no se hace

- No se divide la configuración de herramientas de seguridad ni los roles por workspace (Decisión 2).
- No hay roles ni membresías por workspace (Decisión 4).
- `dokploy_tenant_projects` sigue mapeando **un proyecto Dokploy por organización**. Un proyecto Dokploy por workspace es defendible (aísla recursos en Dokploy) pero cambia el `UNIQUE` de la tabla y la etapa `ensure-project`; decisión aparte.
- No se renombra `organization_id` ni `tenantId` a nada. 456 call sites y cero beneficio funcional.
