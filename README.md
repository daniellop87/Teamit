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

Todavía no hay presupuestos por agente, aprobaciones formales ni autenticación.

## Uso

Requiere Node 22.13 o superior. No tiene dependencias.

```bash
npm start            # http://127.0.0.1:3000, runtime "mock" (no gasta tokens)
npm test
```

Para usar agentes reales con Claude Code:

```bash
TEAMIT_RUNTIME=claude npm start
```

### Variables de entorno

| Variable | Por defecto | Qué hace |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Dónde escucha. El panel no tiene login: no lo expongas. |
| `TEAMIT_DB` | `data/teamit.db` | Fichero SQLite. |
| `TEAMIT_RUNTIME` | `mock` | `mock` o `claude`. |
| `TEAMIT_PERMISSION_MODE` | `plan` | Modo de permisos de Claude Code. En `plan` los agentes solo leen y proponen. |
| `TEAMIT_WORKDIR` | directorio actual | Carpeta desde la que trabajan los agentes. |
| `TEAMIT_CLAUDE_BIN` | `claude` | Ejecutable de Claude Code. |
| `TEAMIT_AUTORUN` | desactivado | Con `1`, activa el latido. |
| `TEAMIT_HEARTBEAT_MS` | `30000` | Intervalo del latido. |

## API

| Método y ruta | Descripción |
| --- | --- |
| `GET /api/agents` | Equipo completo. |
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

## Base de datos

SQLite con migraciones SQL versionadas en `migrations/`, escritas en SQL estándar para poder pasar a PostgreSQL sin reescribir consultas. Ids de texto, fechas como milisegundos Unix en UTC. El fichero `.db` no se versiona.

## Siguientes pasos

1. Presupuesto de tokens por agente y aprobación humana antes de acciones de riesgo.
2. Autenticación del panel.
3. Integraciones: Microsoft 365, BookStack, el conector de Gestión.
