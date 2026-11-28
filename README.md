# Teamit

Un equipo de IT completo hecho de agentes de IA. Parte de las ideas de [Paperclip](https://github.com/paperclipai/paperclip) (organigrama de agentes, tickets, ejecución delegada, supervisión humana), pero en lugar de una empresa, el organigrama es un departamento de IT.

## Qué hay en el MVP

- **Equipo IT por defecto** (10 agentes, con jerarquía):
  - Dirección y gestión: IT Manager, Service Desk Lead.
  - Infraestructura y sistemas: Sysadmin, Redes, Admin Microsoft 365/Entra, Backups y Monitorización.
  - Seguridad y soporte: Analista de Seguridad, Soporte N1, Soporte N2, Documentación Técnica.
- **Tickets** con prioridad, estado, agente asignado y comentarios.
- **Ejecución**: un agente trabaja su ticket, deja el resultado como comentario y el ticket pasa a **Revisión**, donde decide una persona. Si el agente falla, el ticket queda **Bloqueado**.
- **Latido opcional**: ejecuta solos los tickets en "Por hacer" (un ticket por agente y vuelta).
- **Panel web** con el organigrama y el tablero de tickets.

- **Delegación**: un agente con equipo a cargo (p. ej. el IT Manager) puede cerrar su respuesta con un bloque ```` ```delegar ```` (array JSON) y Teamit crea subtickets en "Por hacer" para sus reportes directos (máx. 10 por ejecución y 2 niveles de profundidad).

- **Proyectos independientes**: cada ticket pertenece a un proyecto (por defecto `General`) y los agentes trabajan en la subcarpeta del proyecto (`workdir`, relativa a `TEAMIT_WORKDIR` y nunca fuera de ella). Los subtickets heredan el proyecto.
- **Conectores compartidos e individuales**: cada conector se configura con su alcance, `shared` (disponible en todos los proyectos) o `project` (solo en uno), y se puede cambiar o desactivar en cualquier momento. El agente solo ve en su prompt los conectores de su proyecto y solo recibe en su entorno los secretos de esos conectores. Un conector no guarda el secreto: guarda el **nombre** de la variable de entorno que lo contiene (`secret_env`).

- **Expertos por tecnología**: se añaden desde el panel o la API con su tecnología y una lista de **fuentes oficiales** (solo `https`). Su prompt les obliga a consultar la documentación oficial antes de responder, comprobar versión vigente, deprecaciones y avisos de seguridad, seguir las buenas prácticas del fabricante, citar URL y versión/fecha, y marcar como "no verificado" lo que no puedan contrastar. Con el runtime `claude` solo pueden leer la web en los dominios de sus fuentes (`WebFetch(domain:...)`), y buscar en general solo si se activa `web_search`. Cuelgan del IT Manager (o del responsable que se indique), que puede delegarles tickets. Con el runtime `mock` no consultan nada.
- **Canal de mejoras para herramientas**: si un experto detecta algo que mejoraría una herramienta conectada (p. ej. tu herramienta de diseño), cierra su respuesta con un bloque ```` ```mejora ```` y Teamit registra una solicitud sobre ese conector. Solo puede apuntar a conectores visibles en el proyecto del ticket, y se descartan duplicados abiertos. El responsable de la herramienta las consume por API (`GET /api/connectors/:id/improvements`) o por **webhook**: si el conector tiene `config.improvements_webhook`, cada solicitud se envía por POST (con `Authorization: Bearer` si el conector tiene `secret_env`) y queda registrado si la entrega funcionó, con reintento manual.

- **Autenticación**: el panel y la API exigen iniciar sesión. Dos roles: `admin` (configura proyectos, conectores, expertos y usuarios) y `member` (trabaja con tickets: crear, comentar, ejecutar, gestionar mejoras). Contraseñas con scrypt (mín. 12 caracteres), sesiones por cookie `HttpOnly` + `SameSite=Strict` (el token se guarda hasheado, caduca a los 7 días), bloqueo tras 5 intentos fallidos, comprobación de `Origin` contra CSRF y cabeceras de seguridad. Cambiar la contraseña, el rol o desactivar a un usuario cierra sus otras sesiones, y no se puede dejar el sistema sin administradores.

- **Pantalla de configuración (admin)**: desde el panel se pueden crear, editar y borrar agentes (cargo, departamento, responsable y su prompt de sistema), editar expertos (tecnología, fuentes, búsqueda web), editar proyectos (descripción y carpeta de trabajo) y conectores (config JSON, webhook de mejoras, variable del secreto), además de gestionar usuarios. Se impide crear ciclos en el organigrama, borrar al responsable raíz o a agentes con equipo, tickets o ejecuciones. El runtime, el modo de permisos y el latido se muestran en solo lectura: se cambian con variables de entorno.

Todavía no hay presupuestos por agente ni aprobaciones formales.

## Uso

Requiere Node 22.13 o superior. No tiene dependencias.

```bash
npm start            # http://127.0.0.1:3000, runtime "mock" (no gasta tokens)
npm test
```

**Primer acceso**: al arrancar sin usuarios se crea el administrador `admin` con una contraseña aleatoria que se imprime **una sola vez** en la consola. Para elegirla tú: `TEAMIT_ADMIN_USER` y `TEAMIT_ADMIN_PASSWORD` (solo se usan si no hay usuarios). Más usuarios: desde el panel (admin) o por línea de comandos:

```bash
npm run user -- create-user ana admin     # la contraseña sale de TEAMIT_NEW_PASSWORD o se genera
npm run user -- set-password ana          # recuperar un acceso perdido (cierra sus sesiones)
```

Si sirves el panel por HTTPS (recomendado en cuanto salga de tu máquina), arranca con `TEAMIT_COOKIE_SECURE=1`.

Para usar agentes reales con Claude Code:

```bash
TEAMIT_RUNTIME=claude npm start
```

### Variables de entorno

| Variable | Por defecto | Qué hace |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Dónde escucha. Exige login, pero no lo expongas sin HTTPS. |
| `TEAMIT_DB` | `data/teamit.db` | Fichero SQLite. |
| `TEAMIT_RUNTIME` | `mock` | `mock` o `claude`. |
| `TEAMIT_PERMISSION_MODE` | `plan` | Modo de permisos de Claude Code. En `plan` los agentes solo leen y proponen. |
| `TEAMIT_WORKDIR` | directorio actual | Carpeta desde la que trabajan los agentes. |
| `TEAMIT_CLAUDE_BIN` | `claude` | Ejecutable de Claude Code. |
| `TEAMIT_ADMIN_USER` / `TEAMIT_ADMIN_PASSWORD` | `admin` / aleatoria | Primer administrador (solo si no hay usuarios). |
| `TEAMIT_COOKIE_SECURE` | desactivado | Con `1`, la cookie de sesión solo viaja por HTTPS. |
| `TEAMIT_AUTORUN` | desactivado | Con `1`, activa el latido. |
| `TEAMIT_HEARTBEAT_MS` | `30000` | Intervalo del latido. |

## API

Todas las rutas (salvo `POST /api/auth/login`) exigen sesión. Autenticación: `POST /api/auth/login` (`username`, `password`), `POST /api/auth/logout`, `GET /api/auth/me`, `POST /api/auth/password` (`current`, `new`). Usuarios (solo admin): `GET/POST /api/users`, `PATCH/DELETE /api/users/:id`. Las rutas de proyectos, conectores y expertos que modifican datos son solo para admin.

| Método y ruta | Descripción |
| --- | --- |
| `GET /api/agents` | Equipo completo. Solo admin: `POST /api/agents` (`name`, `title`, `department`, `manager_id`, `role` o `system_prompt`), `PATCH`/`DELETE /api/agents/:id`. |
| `GET /api/settings` | Resumen del entorno (solo lectura, solo admin). |
| `GET /api/tickets` | Lista de tickets. |
| `POST /api/tickets` | Crea un ticket (`title`, `description`, `priority`, `assignee_id`). Con agente va a "todo", sin agente a "backlog". |
| `GET /api/tickets/:id` | Ticket con comentarios, ejecuciones y subtickets. |
| `PATCH /api/tickets/:id` | Cambia título, descripción, estado, prioridad o agente. |
| `POST /api/tickets/:id/comments` | Añade un comentario. |
| `POST /api/tickets/:id/run` | Ejecuta el ticket con su agente. |

### Proyectos y conectores

| Método y ruta | Descripción |
| --- | --- |
| `GET/POST /api/projects`, `GET/PATCH /api/projects/:id` | Proyectos (`name`, `description`, `workdir`). |
| `GET /api/projects/:id/connectors` | Conectores efectivos del proyecto: compartidos + propios, solo activos. |
| `GET/POST /api/connectors` | Lista (`?project_id=` filtra) y alta. Campos: `name`, `type`, `scope` (`shared`\|`project`), `project_id`, `config` (JSON sin secretos), `secret_env`, `enabled`. |
| `GET/PATCH/DELETE /api/connectors/:id` | Cambiar alcance, config o activarlo/desactivarlo; borrar. |
| `GET /api/tickets?project_id=` | Tickets de un proyecto. `POST /api/tickets` acepta `project_id`. |

### Expertos y mejoras

| Método y ruta | Descripción |
| --- | --- |
| `GET/POST /api/experts`, `GET/PATCH/DELETE /api/experts/:id` | Expertos (`name`, `technology`, `sources`, `web_search`, `manager_id`). |
| `GET /api/improvements` | Solicitudes de mejora; filtros `connector_id`, `project_id`, `status`. |
| `POST /api/improvements` | Solicitud de una persona (`connector_id`, `title`, `description`, `rationale`, `sources`, `priority`). |
| `PATCH /api/improvements/:id` | Cambia el estado: `open`, `accepted`, `rejected`, `done`. |
| `POST /api/improvements/:id/deliver` | Reintenta la entrega al webhook del conector. |
| `GET /api/connectors/:id/improvements` | Bandeja de una herramienta concreta. |

## Base de datos

SQLite con migraciones SQL versionadas en `migrations/`, escritas en SQL estándar para poder pasar a PostgreSQL sin reescribir consultas. Ids de texto, fechas como milisegundos Unix en UTC. El fichero `.db` no se versiona.

## Siguientes pasos

1. Presupuesto de tokens por agente y aprobación humana antes de acciones de riesgo.
2. Autenticación del panel.
3. Integraciones: Microsoft 365, BookStack, el conector de Gestión.
