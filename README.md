# Teamit

Un equipo de IT completo hecho de agentes de IA. Parte de las ideas de [Paperclip](https://github.com/paperclipai/paperclip) (organigrama de agentes, tickets, ejecución delegada, supervisión humana), pero en lugar de una empresa, el organigrama es un departamento de IT.

## Qué hay en el MVP

- **Equipo IT por defecto** (12 agentes, con jerarquía):
  - Dirección y gestión: IT Manager, Service Desk Lead, Arquitecto, FinOps.
  - Infraestructura y sistemas: Sysadmin, Redes, Admin Microsoft 365/Entra, Backups y Monitorización.
  - Seguridad y soporte: Analista de Seguridad, Soporte N1, Soporte N2, Documentación Técnica.
- **Tickets** con prioridad, estado, agente asignado y comentarios.
- **Ejecución**: un agente trabaja su ticket, deja el resultado como comentario y el ticket pasa a **Revisión**, donde decide una persona. Si el agente falla, el ticket queda **Bloqueado**.
- **Latido opcional**: ejecuta solos los tickets en "Por hacer" (un ticket por agente y vuelta).
- **Evaluación de diseños** (ver abajo).
- **Panel web** con el organigrama, el tablero de tickets y la pantalla de evaluación.

Todavía no hay presupuestos por agente, aprobaciones formales, delegación automática entre agentes ni autenticación.

## Evaluación de diseños

Pega cualquier diseño (texto, Markdown, Terraform, diagrama como código…) y cinco especialistas lo revisan en paralelo:

| Dimensión | Agente | Peso |
| --- | --- | --- |
| Seguridad (identidad, cifrado, superficie de ataque, STRIDE, cumplimiento) | Analista de Seguridad | 30 |
| Arquitectura (requisitos, acoplamiento, escalabilidad, lock-in) | Arquitecto | 25 |
| Coste y precio (rango mensual con supuestos, TCO, ahorros, presupuesto) | FinOps | 15 |
| Fiabilidad y continuidad (SPOF, backups, RTO/RPO, monitorización) | Backups y Monitorización | 15 |
| Infraestructura y redes (SO, dimensionado, red, identidad, IaC) | Sysadmin | 15 |

Cómo se llega al veredicto:

1. **Escáner de reglas** (sin modelo): detecta servicios de administración abiertos a internet, credenciales por defecto, secretos en claro, protocolos sin cifrar, software sin soporte, puntos únicos de fallo, y ausencias (copias, monitorización, identidad, cifrado, costes). Respeta negaciones como "no se expone SSH".
2. **Agentes especialistas**: cada uno recibe su lista de comprobaciones, los hallazgos automáticos de su dimensión y devuelve un JSON validado (puntuación, hallazgos con severidad y recomendación; el de coste, además, un rango mensual con supuestos). Si un agente falla o no devuelve JSON válido, esa dimensión queda "no evaluada".
3. **Consolidación determinista** (no la decide ningún modelo): un hallazgo crítico limita la dimensión a 40 puntos y uno alto a 70. Veredicto **Rechazado** con cualquier crítico o menos de 50 puntos; **Aprobado con cambios** con cualquier hallazgo alto, menos de 80 puntos o evaluación incompleta; **Aprobado** en el resto. Si el coste supera el presupuesto, se añade un hallazgo.
4. **Resumen ejecutivo** redactado por el IT Manager, y un **informe Markdown** (`/api/reviews/:id/report.md`) sin título repetido ni líneas separadoras, listo para pegar en BookStack.

Seguridad de la propia evaluación: el diseño se entrega a los agentes como datos dentro de un delimitador aleatorio por prompt, con la orden de ignorar instrucciones incrustadas, y los agentes van en modo `plan` (solo leen). Aun así, un diseño hostil podría sesgar a un agente; por eso el veredicto sale de reglas y límites en código, no de lo que diga el modelo, y las reglas automáticas se aplican igualmente.

Límites: solo texto (no imágenes ni PDF), un máximo de 2 evaluaciones simultáneas, y cada evaluación consume 6 llamadas al modelo. Las estimaciones de coste son rangos con supuestos, no presupuestos cerrados: los precios cambian y los agentes no consultan catálogos en vivo.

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
| `GET /api/tickets/:id` | Ticket con comentarios y ejecuciones. |
| `PATCH /api/tickets/:id` | Cambia título, descripción, estado, prioridad o agente. |
| `POST /api/tickets/:id/comments` | Añade un comentario. |
| `POST /api/tickets/:id/run` | Ejecuta el ticket con su agente. |
| `POST /api/reviews` | Lanza una evaluación (`title`, `content`, `budget_monthly`, `currency`, `context_notes`). Responde 202 y trabaja en segundo plano. |
| `GET /api/reviews` / `GET /api/reviews/:id` | Lista y detalle (dimensiones, hallazgos, coste, veredicto). |
| `GET /api/reviews/:id/report.md` | Informe en Markdown. |

## Base de datos

SQLite con migraciones SQL versionadas en `migrations/`, escritas en SQL estándar para poder pasar a PostgreSQL sin reescribir consultas. Ids de texto, fechas como milisegundos Unix en UTC. El fichero `.db` no se versiona.

## Siguientes pasos

1. Evaluación: aceptar imágenes y PDF, comparar varias alternativas de diseño y precios de catálogo en vivo.
2. Delegación: que el IT Manager reparta tickets y cree subtickets.
3. Presupuesto de tokens por agente y aprobación humana antes de acciones de riesgo.
4. Autenticación del panel.
5. Integraciones: Microsoft 365, BookStack, el conector de Gestión.
