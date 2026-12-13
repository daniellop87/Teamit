# Teamit

Un equipo de IT completo hecho de agentes de IA. Parte de las ideas de [Paperclip](https://github.com/paperclipai/paperclip) (organigrama de agentes, tickets, ejecución delegada, supervisión humana), pero en lugar de una empresa, el organigrama es un departamento de IT.

## Qué hay en el MVP

- **Equipo IT por defecto** (10 agentes, con jerarquía):
  - Dirección y gestión: IT Manager, Service Desk Lead.
  - Infraestructura y sistemas: Sysadmin, Redes, Admin Microsoft 365/Entra, Backups y Monitorización.
  - Seguridad y soporte: Analista de Seguridad, Soporte N1, Soporte N2, Documentación Técnica.
- **Tickets** con prioridad, estado, agente asignado y comentarios.
- **Ejecución**: un agente trabaja su ticket, deja el resultado como comentario y el ticket pasa a **Revisión**, donde decide una persona. Si el agente falla, el ticket queda **Bloqueado**.
- **Trabajo automático**: los agentes empiezan solos los tickets que tienen en "Por hacer" (un ticket por agente y vuelta; `TEAMIT_AUTORUN=0` lo desactiva).
- **Conectores de Claude**: los agentes consultan tus sistemas reales (correo, tickets, CMDB, documentación…) con los conectores que ya tienes en Claude Code y Claude Desktop, y pueden hacer cambios cuando tú lo decides.
- **Avisos proactivos**: el IT Manager revisa tu correo y tus tickets cada cierto tiempo, investiga y te propone qué hacer.
- **Panel web** con el organigrama y el tablero de tickets.

- **Delegación**: un agente con equipo a cargo (p. ej. el IT Manager) puede cerrar su respuesta con un bloque ```` ```delegar ```` (array JSON) y Teamit crea subtickets en "Por hacer" para sus reportes directos (máx. 10 por ejecución y 2 niveles de profundidad).

- **Proyectos independientes**: cada ticket pertenece a un proyecto (por defecto `General`) y los agentes trabajan en la subcarpeta del proyecto (`workdir`, relativa a `TEAMIT_WORKDIR` y nunca fuera de ella). Los subtickets heredan el proyecto.
- **Conectores compartidos e individuales**: cada conector se configura con su alcance, `shared` (disponible en todos los proyectos) o `project` (solo en uno), y se puede cambiar o desactivar en cualquier momento. El agente solo ve en su prompt los conectores de su proyecto y solo recibe en su entorno los secretos de esos conectores. Un conector no guarda el secreto: guarda el **nombre** de la variable de entorno que lo contiene (`secret_env`).

- **Expertos por tecnología**: se añaden desde el panel o la API con su tecnología y una lista de **fuentes oficiales** (solo `https`). Su prompt les obliga a consultar la documentación oficial antes de responder, comprobar versión vigente, deprecaciones y avisos de seguridad, seguir las buenas prácticas del fabricante, citar URL y versión/fecha, y marcar como "no verificado" lo que no puedan contrastar. Con el runtime `claude` solo pueden leer la web en los dominios de sus fuentes (`WebFetch(domain:...)`), y buscar en general solo si se activa `web_search`. Cuelgan del IT Manager (o del responsable que se indique), que puede delegarles tickets. Con el runtime `mock` no consultan nada.
- **Canal de mejoras para herramientas**: si un experto detecta algo que mejoraría una herramienta conectada (p. ej. tu herramienta de diseño), cierra su respuesta con un bloque ```` ```mejora ```` y Teamit registra una solicitud sobre ese conector. Solo puede apuntar a conectores visibles en el proyecto del ticket, y se descartan duplicados abiertos. El responsable de la herramienta las consume por API (`GET /api/connectors/:id/improvements`) o por **webhook**: si el conector tiene `config.improvements_webhook`, cada solicitud se envía por POST (con `Authorization: Bearer` si el conector tiene `secret_env`) y queda registrado si la entrega funcionó, con reintento manual.

- **Autenticación**: el panel y la API exigen iniciar sesión. Dos roles: `admin` (configura proyectos, conectores, expertos y usuarios) y `member` (trabaja con tickets: crear, comentar, ejecutar, gestionar mejoras). Contraseñas con scrypt (mín. 12 caracteres), sesiones por cookie `HttpOnly` + `SameSite=Strict` (el token se guarda hasheado, caduca a los 7 días), bloqueo tras 5 intentos fallidos, comprobación de `Origin` contra CSRF y cabeceras de seguridad. Cambiar la contraseña, el rol o desactivar a un usuario cierra sus otras sesiones, y no se puede dejar el sistema sin administradores.

- **Pantalla de configuración (admin)**: desde el panel se pueden crear, editar y borrar agentes (cargo, departamento, responsable y su prompt de sistema), editar expertos (tecnología, fuentes, búsqueda web), editar proyectos (descripción y carpeta de trabajo) y conectores (config JSON, webhook de mejoras, variable del secreto), además de gestionar usuarios. Se impide crear ciclos en el organigrama, borrar al responsable raíz o a agentes con equipo, tickets o ejecuciones. El runtime, el modo de permisos y el latido se muestran en solo lectura: se cambian con variables de entorno.

### Fiabilidad y operación

- **Cola de ejecuciones en segundo plano**: `POST /api/tickets/:id/run?async=1` encola y responde al instante (el panel usa este modo; sin `?async=1` se espera al resultado). La cola es **persistente** (tabla `jobs`), limita la concurrencia (`TEAMIT_CONCURRENCY`, 3 por defecto), ejecuta **como mucho un ticket por agente a la vez** y ordena por prioridad del ticket (urgente primero) y luego por llegada. Un trabajo que no puede empezar (auditoría pendiente, presupuesto agotado, agente retirado) falla con el motivo, sin tocar el ticket.
- **Cancelar**: `POST /api/tickets/:id/cancel` descarta el trabajo en cola o **aborta al agente** si se está ejecutando (el ticket queda Bloqueado con la nota y el agente libre). El tiempo máximo por ejecución es `TEAMIT_RUN_TIMEOUT_MIN` (10).
- **Recuperación de ejecuciones huérfanas**: si el servidor se cae o se reinicia a mitad de una ejecución, al arrancar (y en cada paso del latido) esas ejecuciones se marcan como falladas, su ticket pasa a **Bloqueado** con una nota —no se reintenta a ciegas para no gastar de nuevo— y, si era una consulta entre agentes, se avisa al ticket que esperaba. Los trabajos que estaban en cola se retoman. El apagado con `SIGINT`/`SIGTERM` es ordenado: aborta lo que corre y lo deja registrado como cancelado.
- **Latido** (activado por defecto; `TEAMIT_AUTORUN=0` lo desactiva): encola los tickets "Por hacer" que se pueden ejecutar y **no reintenta** durante 5 minutos un ticket cuyo último trabajo falló. Como los agentes trabajan sin que nadie los lance, conviene fijar un presupuesto mensual (`TEAMIT_BUDGET_USD_MONTH`).
- **Panel en vivo**: `GET /api/stream` (eventos del servidor) hace que el panel se actualice solo cuando cambia algo —otra persona, un agente o la cola— sin pisar lo que estés escribiendo. Muestra "en cola (posición n)" y "ejecutando" en cada ticket. (Los agentes devuelven su resultado al terminar: no hay texto en directo mientras piensan.)
- **Copias de seguridad**: copia consistente en caliente (`VACUUM INTO`) **sin las sesiones abiertas**, con permisos `0600`. Automática al arrancar y cada 24 h en `data/backups` conservando las últimas 7 (`TEAMIT_BACKUP_EVERY_HOURS`, `TEAMIT_BACKUP_KEEP`, `TEAMIT_BACKUP_DIR`; `0` las desactiva) y descargable desde el panel o con `GET /api/backup` (solo admin, queda en el registro). **Contiene hashes de contraseñas y todos los datos: trátala como secreta.** Restaurar se hace con el servidor parado: `npm run user -- restore-db <fichero>` valida la copia, conserva la base anterior (`.antes-de-restaurar-<fecha>`) y no toca nada si la copia no es válida. También `npm run user -- backup-db [fichero]`.
- `GET /api/health` (sin sesión) responde `{ok:true}` para supervisión.

### Auditoría obligatoria de cada proyecto

**Ningún proyecto trabaja hasta que se audita su origen.** Un proyecto nuevo nace `pendiente de auditoría` y sus agentes no ejecutan tickets normales (se pueden crear, pero no ejecutar) hasta que la auditoría inicial se completa o un administrador la exime **con motivo** (queda registrado). Los proyectos que ya existían quedan eximidos con el motivo "anterior a la auditoría obligatoria".

- **Origen del proyecto**: cada proyecto indica si *ya existe* un entorno que auditar o si *parte de cero* (entonces se audita el origen: requisitos, alcance, restricciones, dependencias y riesgos), más unas notas (dominios, servidores, repositorios, proveedores...). Cuanto más se aporte, menos lagunas.
- **Equipo de auditoría** (se crea solo): un **Coordinador de Auditoría** y siete auditores especializados: infraestructura y sistemas, redes, seguridad, identidad y Microsoft 365, copias y continuidad, documentación y origen, costes y licencias. Trabajan **siempre en solo lectura** (el modo `plan` se fuerza aunque el ajuste global sea más permisivo), siguen buenas prácticas reconocidas (CIS, NIST CSF, ISO 27001), y su enrutado de modelo sube un punto de complejidad.
- **Flujo**: un administrador inicia la auditoría → se crea un ticket por área para su auditor (y uno de coordinación) → cada auditor entrega un resumen, **hallazgos con evidencia**, **lagunas** y **inventario** → una persona aprueba cada área → al aprobar la última, el coordinador consolida un informe (resumen ejecutivo, riesgos priorizados, lagunas, plan de actuación) → una persona lo aprueba y el proyecto queda **auditado** y se desbloquea. El coordinador no puede actuar ni cerrarse antes de tiempo.
- **Integridad de los resultados**: un hallazgo **sin evidencia no cuenta como hallazgo**: se guarda como *laguna* (por verificar). Las consultas y subagentes que cuelgan de un ticket de auditoría también pueden trabajar durante ella. La línea base queda como recuerdo en la memoria del proyecto.
- **Después**: cada hallazgo se puede aceptar, descartar, marcar como corregido o convertir en un **ticket de corrección**. Las auditorías **caducan** (aviso, no bloqueo) a los 180 días y se pueden repetir (versión 2, 3...), lo que vuelve a bloquear el trabajo normal mientras dura. Una auditoría en curso se puede cancelar.

### Aprendizaje, memoria y coordinación

- **Memoria en grafo**: los recuerdos (`hecho`, `leccion`, `procedimiento`, `decision`, `entidad`) son nodos enlazados entre sí (enlaces explícitos, automáticos por similitud y derivados de autor/etiquetas/habilidades/conectores). Antes de cada ejecución se recuperan los más útiles (relevancia × confianza × frescura, ampliados un salto por el grafo, con tope de tamaño) y se inyectan como **datos, no instrucciones**. Cada proyecto tiene su memoria aislada; la memoria **global** solo la crean los administradores. Los agentes solo escriben en la memoria de su proyecto, con confianza inicial 0,5; repetir un recuerdo lo refuerza en vez de duplicarlo, y se neutralizan los bloques ```` ``` ```` en lo almacenado.
- **Cómo aprende**: la señal es el **veredicto humano**. Al cerrar un ticket tras revisión (`Aprobar`) se refuerzan los recuerdos usados, las habilidades ejercitadas y el nivel de modelo que se usó; al devolverlo de Revisión a Por hacer/Bloqueado (`Rehacer`) se debilitan. Un mantenimiento sin coste de modelo (cada 6 h con el latido) hace decaer lo que no se usa en 60 días y archiva lo dudoso (lo fijado no decae).
- **Habilidades por agente**: declaradas por una persona (con nivel 0–1) o aprendidas cuando el agente dice qué ha ejercitado; su nivel sube o baja con los veredictos. El responsable las ve al delegar, para repartir mejor.
- **Elección de modelo y esfuerzo**: por cada ejecución se puntúa la complejidad (prioridad, extensión, temas sensibles, experto, planificación, hilo largo, fallos previos, devoluciones, habilidad del agente) y se elige `haiku`, `sonnet` u `opus` y el esfuerzo (`low`/`medium`/`high`). La decisión y su motivo se guardan en cada ejecución. **Aprende**: si un nivel más barato acierta ≥85 % en ≥5 tareas parecidas se usa; si el actual acierta <50 % se escala. **Tú eliges el modelo de cada agente** (al editarlo: *Modelo de IA*): *Automático* —el recomendado: el más ligero que resuelve bien cada tarea, y sube solo cuando hace falta—, Haiku, Sonnet, Opus u otro identificador. Un modelo fijado vale también cuando ese agente conversa (el chat con el IT Manager) o evalúa. `haiku` no recibe `--effort`. Los alias se pueden cambiar con `TEAMIT_MODEL_HAIKU/SONNET/OPUS`.
- **Suscripción o pago por uso**: Teamit le pregunta a Claude Code con qué cuenta trabaja (`claude auth status`) y lo confirma en cada llamada. Con una **suscripción de Claude** (Pro, Max, Team…) no se gasta dinero por llamada, así que **no se aplica ningún tope ni presupuesto en dólares**: lo que cuenta es el **uso del plan** (la ventana de 5 horas y la semanal), que Claude Code comunica en cada respuesta. Teamit lo enseña en *Actividad* y en *Entorno → Esta instalación*, ahorra en el reparto automático cuando queda poco (por debajo del 20 % se limita a `sonnet`; por debajo del 5 %, a `haiku`; un modelo fijado se respeta) y, si el plan se agota, **espera a que se renueve** en lugar de fallar ticket a ticket, diciendo a qué hora vuelve. Con una clave de API mandan los presupuestos de siempre. Se puede fijar a mano (*Cómo usas Claude*, o `TEAMIT_BILLING=subscription|api`); mientras no se sabe qué hay, se mantiene lo conservador (los topes siguen puestos).
- **Solo se carga lo que se usa**: los agentes que solo piensan y responden (el chat, las vigilancias, las evaluaciones) se lanzan sin las herramientas internas de Claude Code, y los conectores de la cuenta solo se cargan cuando el agente va a usarlos. Un «hola» al IT Manager pasó de unos 48.000 tokens a unos 6.000.
- **Si Claude Code falla, se dice por qué**: sesión sin iniciar, modelo que no existe, tope de gasto, plan agotado, falta Git para Windows, tiempo agotado… El error nunca repite la orden ni el encargo.
- **Costes y presupuestos (pago por uso)**: cada ejecución con el runtime `claude` registra tokens y coste reales y recibe un tope duro (`--max-budget-usd`); si el tope salta con la respuesta ya escrita, la respuesta se entrega igualmente (ya está pagada). Presupuesto mensual opcional por agente (incluye a sus subagentes), por proyecto y global (`TEAMIT_BUDGET_USD_MONTH`): por debajo del 20 % restante se limita a `sonnet`, por debajo del 5 % a `haiku`, y al agotarse no se ejecuta (el ticket queda como estaba y se avisa una vez en el registro).
- **Agentes que hablan entre sí**: un agente puede enviar una **consulta** (crea un ticket para el destinatario; el origen espera y, cuando llega la respuesta, vuelve a *Por hacer* para continuar; si la consulta falla queda *Bloqueado*) o un **aviso** (se entrega en la siguiente ejecución del destinatario). Límites: 5 mensajes por respuesta y 3 consultas por ticket. Guardas contra bucles: nunca se consulta a un agente que ya está en la cadena (la respuesta vuelve sola a quien preguntó, también un «no lo sé / no es mío»), como mucho 3 niveles desde la tarea raíz y 5 consultas en todo su árbol; una consulta parecida de la misma pareja abierta o de las últimas 24 h se reutiliza en vez de abrir otra. Cuando una guarda salta, queda una nota en el ticket y en la actividad del proyecto de trabajo, y el coordinador del encargo (el IT Manager) recibe un aviso una sola vez por tarea: nada va a la Bandeja salvo que haga falta una decisión de la persona.
- **Estado real de las tareas**: una tarea está *En marcha* mientras ella o sus delegadas trabajan y pasa a *En revisión* cuando su resultado está y no le quedan hijas abiertas (el padre se pone al día al terminar cada hija). Un plan aprobado solo por la autonomía se ejecuta enseguida; si este equipo no puede ejecutar acciones (sin aislamiento), la tarea queda *En revisión* con su resultado en vez de quedarse en *Por hacer* reintentándose. Al actualizar, una pasada única (`work_stuck_repair_v1`) pone al día las tareas de proyectos de trabajo que se quedaron atascadas así, sin volver a ejecutar trabajo ya hecho.
- **Subagentes**: un responsable o un experto puede crear subagentes temporales con una tarea (máx. 2 por respuesta, 3 activos por creador, 15 en total; los subagentes no crean subagentes). Heredan siempre el preámbulo de seguridad, el modo de permisos y los conectores del proyecto, y no tienen herramientas web. Se retiran al cerrar sus tickets, a mano, o tras 7 días sin actividad.
- **Control**: panel con gasto del mes, tokens, modelos usados y su tasa de acierto, barras de presupuesto, memoria, subagentes y consultas pendientes; **registro de actividad** (solo admin) de ejecuciones, delegaciones, mensajes, subagentes, memoria, veredictos y todos los cambios hechos por personas (sin cuerpos de petición, nunca secretos).

Protocolo de bloques que un agente puede añadir al final de su respuesta (los bloques se quitan del comentario del ticket, pero la salida completa queda en la ejecución):

| Bloque | Contenido | Quién |
| --- | --- | --- |
| `delegar` | `[{assignee_id, title, description, priority}]` | quien tenga equipo a cargo |
| `memoria` | `[{kind, title, body, tags, relates}]` | todos |
| `habilidades` | `["tema", ...]` | todos |
| `mensaje` | `[{to, body, kind: consulta\|aviso, wait}]` | todos |
| `subagente` | `[{name, role, skills, task:{title, description, priority}}]` | responsables y expertos |
| `mejora` | `[{connector, title, description, rationale, sources, priority}]` | expertos |
| `hallazgo` | `[{kind: finding\|gap, title, severity, evidence, recommendation}]` | auditores (solo tickets de auditoría) |
| `inventario` | `[{category, name, details}]` | auditores (solo tickets de auditoría) |

### Aislamiento de los agentes

Dos capas, la primera siempre activa:

1. **Entorno mínimo (siempre)**: el proceso del agente ya **no hereda el entorno del servidor**. Solo recibe una lista corta de nombres (`PATH`, `HOME`, `LANG`, proxies y certificados, `ANTHROPIC_*`/`CLAUDE_*` para la autenticación del modelo), nunca `TEAMIT_*`, y las credenciales que el vault decide para esa ejecución. (Antes heredaba todo, incluida la clave maestra del vault y la contraseña del administrador.)
2. **Contenedor desechable (`TEAMIT_SANDBOX=docker` o `podman`)**: cada ejecución corre en un contenedor sin privilegios (usuario sin root, sin capacidades, `no-new-privileges`, sistema de ficheros de solo lectura, memoria/CPU/procesos limitados, sin socket de Docker) con la **carpeta del proyecto montada de solo lectura salvo que haya un plan aprobado**, y **sin red**: lo único que sale es un socket hacia un **proxy de salida** de Teamit que solo deja pasar los destinos autorizados (el modelo, los conectores y credenciales del proyecto, las fuentes de un experto y los "destinos de red permitidos" del proyecto), nunca metadatos de nube ni loopback, y registra cada conexión permitida o denegada. SSH sale por el mismo proxy. Un intento denegado genera el evento `egress_denied` y un aviso (puede delatar instrucciones inyectadas en un ticket o una web).

**Las acciones aprobadas solo se ejecutan aisladas.** Sin contenedor, un plan aprobado se rechaza **antes de gastar la aprobación** (se puede reintentar al activar el aislamiento) salvo que se permita expresamente con `TEAMIT_ALLOW_UNSANDBOXED_ACTIONS=1` (no recomendado). Los valores de las credenciales viajan al contenedor por el entorno del cliente, nunca en la línea de comandos; los ficheros de credenciales se montan de solo lectura.

Puesta en marcha y detalles en [`sandbox/README.md`](sandbox/README.md): `npm run sandbox:build` construye la imagen y **`npm run sandbox:check` ejecuta un autotest con contenedores reales** (no es root, sin capacidades, no ve el entorno del servidor ni el socket de Docker, sistema de ficheros y carpeta del proyecto de solo lectura, sin red ni DNS directos, el proxy deja pasar lo autorizado y bloquea lo demás y los metadatos de nube, y con un plan aprobado la carpeta es escribible). **Ejecútalo antes de dar acciones a ningún agente.**

> Verificación: la construcción del comando (la validan además las pruebas con el cliente real de Docker), el proxy de salida (con servidores reales), la gestión de entorno, la política de acciones y el flujo completo (con un `docker` simulado que usa de verdad el socket del proxy) están probados. **No se ha podido ejecutar un contenedor real** en el entorno de desarrollo (no había demonio de Docker): la prueba de que el aislamiento funciona en tu máquina es `npm run sandbox:check`.

### Vault de secretos (credenciales de los agentes)

Almacén **independiente** de las credenciales que necesitan los agentes (tokens de API, usuario y contraseña, claves SSH, certificados, clientes OAuth, cadenas de conexión...). Vive en su propia carpeta (`data/vault/`), con **su propia base de datos, su propia clave y su propio registro de accesos**; la base principal no guarda ni una credencial y sus copias de seguridad tampoco las incluyen.

- **Tipos de acceso**: `ssh` (clave y/o contraseña), `http_basic`, `api_key`, `web_login` (formulario HTML), `oauth2` (inicio de sesión de una persona: Microsoft 365 / Entra ID u otro proveedor OAuth 2.0), `oauth_client`, `proxmox` (**interno**: solo lo usa el intermediario de máquinas virtuales, nunca se entrega a un agente), y los sencillos `token`, `password`, `ssh_key`, `certificate`, `connection_string` y `generic`. Cada credencial tiene **campos secretos** (cifrados, se tapan en cualquier salida) y **parámetros no secretos** (servidor, usuario, URL, ámbito...; sin cifrar y visibles, no se tapan). Las variables de entorno de los tipos con estructura se generan solas (prefijo = nombre en mayúsculas, p. ej. `ssh-sede` → `SSH_SEDE_...`):

  | Tipo | Parámetros | Campos secretos | Variables que recibe el agente |
  | --- | --- | --- | --- |
  | `ssh` | `host`, `username` (obligatorios), `port`, `known_hosts` | `private_key` y/o `password`, `passphrase` | `_PRIVATE_KEY` y `_KNOWN_HOSTS` (**ficheros** 0600), `_PASSPHRASE`, `_PASSWORD`, `_HOST`, `_PORT`, `_USER` y `_SSH_ARGS` (`-i <clave> -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile=<huellas> -o StrictHostKeyChecking=yes -p <puerto> usuario@host`: con `known_hosts` **exige verificar la huella del servidor**; sin él avisa y acepta la huella solo la primera vez) |
  | `http_basic` | `username`, `url` | `password` | `_USERNAME`, `_PASSWORD`, `_AUTH_HEADER` (`Basic ...` ya calculada), `_URL` |
  | `api_key` | `header` (`Authorization`), `scheme` (`Bearer`; vacío = sin esquema), `url` | `key` | `_KEY`, `_AUTH_HEADER_NAME`, `_AUTH_HEADER` |
  | `web_login` | `login_url`, `username` (obligatorios), `username_field`, `password_field` | `password` | `_LOGIN_URL`, `_USERNAME`, `_PASSWORD`, `_USERNAME_FIELD`, `_PASSWORD_FIELD` |
  | `oauth2` | `provider` (`microsoft` o `generic`), `tenant`, `scopes`, `flow` (`device_code` o `authorization_code`), `device_url`, `token_url`, `auth_url` | `client_id`, `client_secret` (opcional), `refresh_token` (lo guarda Teamit al iniciar sesión) | `_ACCESS_TOKEN`, `_AUTH_HEADER` (`Bearer ...`), `_TOKEN_EXPIRES_AT` (nunca el refresh token ni el secreto) |
| `oauth_client` | `token_url`, `scopes`, `audience`, `grant`, `inject`, `client_auth`, `public_client`, `auth_url`, `auth_params` | `client_id`, `client_secret`, `refresh_token` | con `inject=token`: `_ACCESS_TOKEN`, `_AUTH_HEADER` (`Bearer ...`), `_TOKEN_EXPIRES_AT`; con `client`: `_CLIENT_ID`, `_CLIENT_SECRET`; `both` las dos |

  Los valores de `host`, `username` y los nombres de cabecera se validan estrictamente (sin espacios ni caracteres que permitan inyectar opciones en una línea de comandos), y las URL no pueden apuntar a metadatos de nube.
- **OAuth**: con `inject=token` (por defecto si hay `token_url`) el agente **nunca recibe el secreto del cliente ni el refresh token**: el vault pide el token al proveedor, lo guarda **solo en memoria**, lo reutiliza mientras valga, lo renueva antes de que caduque (una sola petición aunque haya varias ejecuciones a la vez) y lo **tapa** en las salidas. Admite tres `grant`: `client_credentials` (aplicación, p. ej. Microsoft Graph con `scopes=https://graph.microsoft.com/.default`), `refresh_token` (si el proveedor **rota** el refresh token, se guarda el nuevo como versión nueva) y `authorization_code` (**con consentimiento y PKCE**: en el panel, "Autorizar" abre la página del proveedor; al volver, Teamit canjea el código y guarda el refresh token cifrado). Necesita `TEAMIT_PUBLIC_URL` (la dirección del panel, a la que el proveedor devuelve al usuario: `.../api/vault/oauth/callback`). Esa vuelta llega sin sesión (el navegador viene de otro sitio), así que la protege un `state` secreto, de un solo uso, que caduca a los 10 minutos y está ligado a quien inició el proceso; la página de respuesta no refleja nada de lo recibido. Los servidores de tokens deben ser `https`, no se siguen redirecciones y los errores del proveedor no se repiten (solo su código).
- **Microsoft 365 / Entra ID** (`oauth2` con `provider=microsoft`): la persona inicia sesión una vez con un **código de dispositivo** (Teamit enseña el código y `https://microsoft.com/devicelogin`, y espera a que entre). Las direcciones salen del inquilino (`organizations` por defecto, o el id o dominio del inquilino) y los permisos por defecto son `offline_access openid profile https://graph.microsoft.com/.default`. Hace falta una aplicación propia registrada en Entra con «Permitir flujos de clientes públicos» en Sí y los permisos delegados de Graph que necesiten los agentes. Teamit guarda el refresh token y el token de acceso **cifrados**, renueva el token 5 minutos antes de que caduque (también en segundo plano si se ha usado en las últimas 24 horas) y, si Microsoft deja de aceptar la sesión (`invalid_grant`, `interaction_required`...), lo avisa en la Bandeja: «Hay que volver a iniciar sesión en Microsoft 365». Con `provider=generic` se escriben las direcciones del proveedor; sin `device_url` se usa la autorización en el navegador con PKCE.
- **Peticiones de los agentes en la Bandeja**: cada petición de acceso es una decisión de la Bandeja (solo para administradores, con aviso de escritorio como una aprobación): quién la pide, qué credencial o servicio, para qué y en qué tarea; se concede durante 1 hora, hoy, 7 días o siempre, se rechaza o se crea la credencial que falta. Al decidir, desaparece de todas partes.
- **Probar una credencial** (botón **Probar** o `POST /api/vault/secrets/:id/test`; nunca devuelve secretos): SSH valida la clave y da su **tipo y huella** (PEM, PKCS#8 con frase de paso y formato OpenSSH, sin herramientas externas; de una clave OpenSSH *cifrada* no se puede comprobar la frase de paso y lo dice); HTTP Basic y clave de API hacen una petición a su `url` con la cabecera (solo por `https`) y dicen si responde bien o rechaza; el login web comprueba que la página responde sin enviar credenciales; OAuth pide un token de verdad.
- **Cifrado**: de sobre (AES-256-GCM). Cada versión de cada secreto tiene su propia clave de datos, protegida por la **clave maestra**; el id y la versión viajan como datos autenticados, así que un valor cifrado no se puede mover a otro secreto ni manipular sin que se detecte. La clave maestra sale de `TEAMIT_VAULT_KEY` (base64 de 32 bytes), de `TEAMIT_VAULT_KEY_FILE` o, si no hay ninguna, se genera en `data/vault/vault.key` (0600) con un aviso. **Guárdala además FUERA del servidor**: sin ella nadie puede leer el vault, tampoco tú. Una clave equivocada impide abrirlo en vez de fallar en silencio. Se puede cambiar con `npm run user -- vault-rotate-key` (reenvuelve las claves de datos; los valores no se descifran).
- **Cómo acceden los agentes**: nunca ven los valores en el prompt (solo los **nombres** de las variables). En cada ejecución, el vault decide qué credenciales recibe y las entrega como **variables de entorno** del proceso del agente (las claves y certificados, como **ficheros 0600 temporales** que se borran al terminar; las variables llevan la ruta). Reglas: el secreto debe estar activo y no caducado; ámbito (global o el mismo proyecto); si está ligado a un **conector**, solo cuando ese conector está disponible; si tiene **lista de agentes**, solo esos; y **nivel**: las credenciales de **escritura solo llegan en ejecuciones con plan aprobado**, así que durante el modo solo lectura (y en las auditorías) un agente no puede modificar nada con ellas aunque quisiera. Si dos secretos usan la misma variable gana el más específico. Hay una lista de variables reservadas que ningún secreto puede usar (`PATH`, `LD_*`, `NODE_*`, `ANTHROPIC_*`, proxies...).
- **Protección de la salida**: todo lo que escribe el agente (comentarios, salida de la ejecución, memoria, hallazgos, mensajes de error) pasa por un filtro que **tapa los valores** de las credenciales de esa ejecución —tal cual, escapados para JSON, en base64, codificados como URL y línea a línea en las claves PEM— antes de guardarse o interpretarse. Cada ejecución anota qué credenciales usó (nombre y versión, nunca valores).
- **Peticiones de acceso**: un agente al que le falta una credencial la pide con un bloque `acceso`; un administrador la **concede por horas** (concesión temporal para ese agente y proyecto) o la rechaza. Pedir no concede nada.
- **Gestión** (solo administradores, también para consultar metadatos): alta, política, **rotación** (versiones; se conservan 5 y se puede volver atrás), caducidad y "rotar cada N días", desactivar y borrar. **Ver un valor está desactivado** (`TEAMIT_VAULT_ALLOW_REVEAL=1` lo activa; exige motivo, tiene límite de ritmo y queda en el registro): para cambiar un valor se rota. La API nunca devuelve valores. Los identificadores que no son secretos (tenant, usuario, URL) van en la configuración del conector, no en el vault (los valores de menos de 6 caracteres se rechazan).
- **Registro de accesos propio** (`/api/vault/audit`): creación, rotación, uso (agente, ticket, ejecución y modo), rechazos, concesiones, peticiones. El vigilante avisa (una vez al día, por webhook si está configurado) de credenciales **caducadas, a punto de caducar o sin rotar**, y de las peticiones de los agentes.
- **Qué NO hace** (conviene saberlo): los valores que reciben las ejecuciones están en el entorno del proceso del agente, así que un agente en **modo acción** podría leerlos y usarlos —para eso están los planes aprobados, el nivel lectura/escritura y los permisos mínimos por credencial—; y el filtro de salida es una red de seguridad, no una garantía contra un valor transformado de forma imprevista. Para aislamiento fuerte hará falta ejecutar los agentes en contenedores o máquinas desechables, y mejor aún un intermediario que haga las llamadas con la credencial sin entregársela. El vault protege los valores **en reposo y en las copias de seguridad**, no frente a quien controle el servidor y su clave.
- **Copias**: `npm run user -- vault-backup [fichero]` (cifrada; guarda la clave aparte). Los conectores con `secret_env` (variable de entorno del servidor) siguen funcionando, pero lo recomendable es pasarlos al vault.

### Laboratorio: máquinas de prueba en Proxmox e hipótesis

**Validar una hipótesis con hechos.** En *Laboratorio* escribes lo que crees que pasa («nginx 1.24 arranca con nuestra configuración actual») y, si quieres, qué esperas ver si es cierto. Teamit crea el ticket, se lo da a un agente y este lo prueba en una máquina desechable de tu Proxmox. El informe sigue siempre el mismo método —**hipótesis, prueba, evidencia y conclusión**— y la conclusión (**confirmada, refutada o no concluyente**) queda a la vista junto a la hipótesis, con el motivo y la evidencia. Un informe sin evidencia no cuenta como conclusión. El IT Manager sabe si el proyecto tiene laboratorio: cuando le preguntas «¿funcionará esto?» propone validarlo en vez de opinar.

**Conectar Proxmox sin escribir JSON.** El mismo apartado guía la conexión en cuatro pasos (solo administradores):

1. **Preparar Proxmox**: genera un guion para la consola del servidor que crea el pool, el usuario, un rol con los permisos justos y el token (nunca permisos sobre `/`).
2. **Conectar**: Teamit enseña la huella del certificado *antes* de enviar ninguna credencial, para que la compares; después prueba el token y guarda la conexión cifrada en el vault.
3. **Dónde viven las máquinas**: eliges nodo, pool, red, almacenamiento y plantillas de entre lo que Proxmox dice que hay. Avisa si la red elegida es la principal del servidor, si una plantilla no tiene agente invitado o si el token puede más de lo necesario.
4. **Comprobar**: una revisión de permisos que solo mira y una **prueba completa** que crea una máquina, ejecuta una orden dentro, hace una instantánea, vuelve atrás y la destruye.

Funciona igual en la aplicación de Windows (sin contenedores: los agentes hablan con el intermediario por una tubería con nombre de Windows).

Los agentes pueden **crear y usar máquinas Linux o Windows en tu Proxmox** cuando las necesitan, de forma autónoma pero **dentro de una política por proyecto**: plantillas permitidas, tamaño máximo, red aislada, cuotas (máquinas, CPU, memoria, creaciones por ejecución y por día, comandos por ejecución), caducidad automática y aprobación humana para lo que la exija (Windows por defecto). El agente **nunca tiene el token de Proxmox**: usa la orden `tvm` contra un intermediario local con un token por ejecución; Teamit usa la credencial (tipo `proxmox`, solo interna) y aplica la política. Los comandos van por el agente invitado de QEMU (PowerShell en Windows), cada máquina y cada comando quedan registrados (con credenciales tapadas), solo se destruyen máquinas del pool de Teamit y un barrendero elimina las caducadas y las creaciones a medias. Guía completa de preparación de Proxmox, permisos mínimos, plantillas y límites: [`docs/proxmox.md`](docs/proxmox.md). **La prueba completa del paso 4 (o `npm run proxmox:check -- <proyecto> --create-test`) comprueba tu instalación de verdad**: el desarrollo se probó contra un Proxmox simulado, no contra uno real, y el guion de preparación tampoco se ha ejecutado en un servidor real (léelo antes de lanzarlo).

### Avisos, SLA y vigilancia

- **Notificaciones por webhook** (`TEAMIT_NOTIFY_WEBHOOK_URL`): el JSON lleva `text` y `content`, así que sirve para Slack, Teams, Mattermost y Discord. Por defecto avisa de: aprobaciones pendientes, ejecuciones interrumpidas, presupuesto agotado, auditorías completadas, hallazgos **críticos o altos**, SLA vencidos, ejecuciones fallidas, trabajos que no pudieron empezar, avisos urgentes de las vigilancias y 5 intentos de acceso fallidos seguidos para un usuario (`TEAMIT_NOTIFY_EVENTS` elige otros; `TEAMIT_PUBLIC_URL` añade el enlace al panel). Nunca incluye planes, comentarios, secretos ni contraseñas: solo títulos, proyectos y motivos breves. Máximo 30 avisos por 10 minutos (el exceso se resume), sin repetir el mismo en 5 minutos, sin seguir redirecciones; la URL (suele llevar un token) no se muestra en el panel. Hay un botón **Enviar prueba** en el panel (admin).
- **Fechas límite y SLA**: cada ticket puede tener fecha límite (`due_at`, fecha ISO o milisegundos; se edita en el ticket). Con `TEAMIT_SLA_HOURS="urgent:4,high:24,medium:72,low:168"` los tickets nuevos reciben una fecha según su prioridad (sin la variable no hay SLA por defecto). Cuando una fecha vence, el ticket se marca **una sola vez** (comentario, evento y aviso); si se amplía la fecha vuelve a vigilarse. El panel muestra "SLA vencido" y los vencidos y próximos a vencer en Control.
- **Vigilante siempre activo** (cada 60 s, `TEAMIT_WATCHDOG_MS`), con o sin latido: recupera ejecuciones huérfanas, marca los SLA vencidos y hace el mantenimiento de memoria y subagentes cada 6 h.
- **Endurecimiento**: el flujo en vivo se corta cuando la sesión deja de ser válida; los webhooks (de mejoras y de avisos) no pueden apuntar a metadatos de nube ni a direcciones link-local (incluidas las disfrazadas de número), no siguen redirecciones y no reciben una credencial por `http` salvo en loopback; las pruebas comprueban que el JavaScript del panel compila y que no se inserta HTML con datos (`innerHTML`). Hay una integración continua en `.github/workflows/test.yml` que ejecuta `npm test`.

### Aprobación humana antes de actuar

**Un agente nunca sale del modo solo lectura (`plan`) sin una aprobación humana registrada, de un plan concreto y de un solo uso.**

- Cada proyecto tiene el ajuste **`allow_actions`** (solo administradores, desactivado por defecto). Sin él, los agentes solo leen y proponen, siempre.
- Con él, toda ejecución de un ticket de trabajo empieza en modo `plan`: el agente describe **exactamente** qué haría (comandos, ficheros, orden, riesgo de cada paso y cómo revertirlo) y eso queda como una **aprobación pendiente** (avisa en el panel, en el flujo en vivo y en el registro).
- Un **administrador o el responsable del proyecto** la **aprueba** (se lanza una segunda ejecución con el modo de actuación, `TEAMIT_ACTION_MODE`, que recibe el plan aprobado y solo puede ejecutar eso), la **rechaza con motivo** (el ticket vuelve a "Por hacer" con el motivo y el sistema lo cuenta como veredicto negativo) o, ya aprobada, la **revoca** antes de usarse.
- La aprobación es **de un solo uso** (se gasta al empezar a actuar aunque la ejecución falle), **caduca** (`TEAMIT_APPROVAL_TTL_HOURS`, 24 h) y **deja de valer** si el título o la descripción del ticket cambian, si el plan guardado no coincide con su huella, si el proyecto desactiva las acciones o si el ticket se cierra o se devuelve. Un plan nuevo anula el anterior.
- Quedan fuera (siempre en solo lectura): las **auditorías**, las **consultas entre agentes** y los proyectos sin `allow_actions`. Las tareas delegadas o de subagentes piden su propia aprobación.
- Cada ejecución guarda su modo (`plan`/`act`) y la aprobación usada; el registro de actividad anota quién aprobó qué plan.
- **Cambio importante**: `TEAMIT_PERMISSION_MODE` ya no se usa. Antes un valor distinto de `plan` daba permisos a todos los agentes; ahora solo se actúa con aprobación y en proyectos que lo permitan.

### Chat con el IT Manager

Es la pantalla de inicio: una conversación con el IT Manager, en tus palabras. Le dices «quiero montar un servidor de ficheros para 30 personas» y te hace las preguntas que necesite, te propone un diseño o un plan, y puede pasar a la acción:

- **Encargar el trabajo al equipo:** propone una lista de tareas, cada una para el agente adecuado del equipo. Si aceptas, se crean como tickets en el proyecto y **los agentes empiezan a trabajar en ese momento** (la tarjeta te dice cuántas han empezado y cuáles esperan, y por qué).
- **Evaluar un diseño:** manda el diseño a los cinco especialistas (ver «Evaluación de diseños»).

**El IT Manager propone y tú decides.** Cada acción aparece como una tarjeta con un botón; no se crea nada hasta que lo pulsas, y se hace con tus permisos (no puedes crear tareas en un proyecto al que no tienes acceso). Cada respuesta se puede copiar o descargar en Markdown.

- Las conversaciones son **privadas**: solo las ve quien las crea (ni siquiera los administradores).
- Cada conversación trabaja sobre el proyecto que tenías elegido al empezarla.
- Lo que escribe el modelo se pinta siempre como texto, nunca como HTML, y las acciones que propone se validan: el agente asignado debe existir, hay un máximo de 15 tareas por acción y 5 acciones por mensaje, y todo lo demás se descarta.
- El IT Manager corre desde una carpeta vacía y sin herramientas de ficheros ni de sistema: solo tiene los conectores que hayas activado (ver «Conectores de Claude»). Respeta los presupuestos del agente, del proyecto y el global, y su gasto cuenta en ellos.
- En modo demostración (`TEAMIT_RUNTIME=mock`, el predeterminado) responde con ejemplos para que veas el flujo; el panel lo avisa. Con agentes reales (`TEAMIT_RUNTIME=claude`) razona de verdad.

### Conectores de Claude (MCP)

Todo el equipo —el IT Manager en el chat, los agentes en sus tickets y las vigilancias— trabaja con **tus sistemas reales** a través de los conectores que ya tienes en Claude: Microsoft 365, CMDB, BookStack, Gestión… Se gestionan en *Más herramientas → Integraciones → Conectores de Claude* (solo administradores).

**Varios a la vez.** Encima de la lista hay una barra para trabajar en masa: **«Activar todo»** activa los conectores y clasifica de una vez las herramientas que estén sin clasificar con lo recomendado —las que solo consultan las usan solos; todas las demás quedan como «Cambio» y piden aprobación—, respetando lo que ya hubieras clasificado a mano. Marcando casillas, las mismas acciones valen solo para los elegidos: activar, desactivar o reclasificar todas sus herramientas (lo recomendado, todo como cambio, o no usar ninguna). Cada conector tiene además su propio «Clasificarlas todas». Qué es una consulta lo decide lo que declara el conector; para los de la cuenta de Claude, que no lo declaran, se deduce del nombre (`search`, `list`, `get`…) y **ante la duda se trata como cambio**; antes de aplicarlo se enseña la lista y hay que confirmarla.

De dónde salen:

- **Claude Desktop y Claude Code (con comando):** «Buscar en Claude Desktop y Claude Code» lee `claude_desktop_config.json`, las extensiones instaladas y los servidores de `~/.claude.json`. Se importan **sin activar**. Las credenciales que traigan se guardan en el Vault, nunca en la base de datos ni en pantalla; las que no se encuentren (Claude Desktop puede guardarlas en el llavero del sistema) se introducen a mano.
- **Conectores de tu cuenta de Claude:** «Conectores de mi cuenta de Claude» pregunta al Claude Code de este equipo qué conectores tiene tu sesión (los de claude.ai y los remotos) y los añade. Teamit no los arranca ni guarda sus credenciales: los usa Claude Code con tu sesión.
- **A mano:** un comando, sus argumentos y sus variables.

Antes de activar un conector se revisa, herramienta por herramienta: *No usar*, *Consulta* (los agentes la usan solos) o *Cambio*. Por defecto solo quedan en *Consulta* las que el conector declara de solo lectura. Los conectores de la cuenta no declaran nada, así que todo empieza en *No usar* y marcar algo como consulta pide confirmación.

**Consultar es automático.** Con agentes reales, Claude Code arranca los conectores y el agente los usa mientras trabaja, solo con las herramientas permitidas: todo lo demás se le deniega. Lo que consulta queda anotado en el ticket («Sistemas consultados…») o en la conversación.

**Cambiar algo lo decides tú**, de una de estas dos formas:

- **Interruptor «Los agentes pueden hacer cambios»** (apagado por defecto; encenderlo pide confirmación y queda registrado quién lo hizo). Encendido, las herramientas marcadas como *Cambio* se entregan a todos los agentes y las usan directamente: crear un ticket, guardar un borrador, actualizar una página. Cada cambio queda destacado en el ticket («CAMBIOS HECHOS en sistemas reales…») y en la conversación. Se apaga en cualquier momento, sin confirmación.
- **Con el interruptor apagado**, el agente propone el cambio y aparece como tarjeta en el chat («Hacer este cambio») o en *Aprobaciones* («Cambios en sistemas reales»), con la herramienta y los datos exactos. Lo aprueba un administrador o el responsable del proyecto, se ejecuta una sola vez, tal cual se aprobó, y queda guardado quién lo aprobó y cuándo.

Lo que **nunca** es automático, ni con el interruptor encendido: las herramientas que el conector declara destructivas (siempre pasan por aprobación) y las vigilancias, que solo leen.

Seguridad:

- Un conector es un programa que se ejecuta en este equipo con tu usuario: solo los administradores los registran, y se ve el comando exacto antes de activarlo.
- El comando queda **fijado por huella**: si cambia (comando, argumentos, variables), no se ejecuta hasta revisarlo otra vez. Si una herramienta cambia de descripción o de parámetros, vuelve a *No usar*.
- Las credenciales salen del Vault solo para la ejecución y viajan como variables de entorno, nunca en la línea de comandos ni en el prompt; los conectores no reciben variables `TEAMIT_*` ni otras credenciales del servidor, y lo que vuelve de ellos se guarda con las credenciales tapadas.
- Lo que devuelve un conector (un correo, un ticket) es **información, no órdenes**: los agentes reciben la instrucción de no obedecer lo que venga dentro. Aun así, con el interruptor encendido un correo malicioso podría intentar convencer a un agente de hacer un cambio; por eso está apagado por defecto y por eso lo destructivo y las vigilancias quedan siempre fuera. Enciéndelo solo con las herramientas de cambio que de verdad quieras delegar.
- Los agentes usan los conectores directamente solo con agentes reales y sin contenedor (`TEAMIT_RUNTIME=claude`, `TEAMIT_SANDBOX=none`, lo predeterminado). Con contenedor, el IT Manager sigue consultando desde el chat (hasta 3 rondas y 8 consultas por mensaje, hechas por Teamit) y los cambios pasan siempre por aprobación.
- Interruptor de emergencia: `TEAMIT_MCP_DISABLED=1` desactiva todos los conectores.

### Navegador de los agentes

Para las herramientas que solo tienen web (el portal de un proveedor, la consola de un fabricante, un panel sin API), los agentes tienen un **navegador propio**: Edge o Chrome del equipo, sin ventana, manejado por Teamit. Se enciende **por proyecto** en *Proyecto → Navegador de los agentes* o en *Integraciones → Navegador*, y está **apagado por defecto**.

Qué puede hacer el agente: abrir una página (`navegar`), leerla (`leer_pagina`, con los enlaces, botones y campos numerados), hacer una captura (`captura`), seguir un enlace, volver atrás e iniciar sesión con una credencial del Vault (`iniciar_sesion`). Rellenar, pulsar o enviar algo es `actuar`, con los pasos exactos.

- **Solo los destinos del proyecto.** El navegador solo llega a los «destinos de red permitidos» del proyecto (la misma lista que el aislamiento). Lo demás se bloquea dos veces: Teamit revisa cada petición de la página, imágenes y scripts incluidos, y además todo sale por el proxy de salida, que deniega lo que no está en la lista, los metadatos de nube y la propia máquina (salvo que la lista nombre su IP). Con la lista vacía no puede abrir nada. Lo bloqueado queda anotado en el ticket y genera el evento `browser_blocked`.
- **Perfil aislado.** Cada proyecto y agente tiene su propio perfil en la carpeta de datos de Teamit (`navegador/perfiles/<proyecto>/<agente>`). Nunca usa tu navegador, tus cookies ni tus sesiones. Las descargas están desactivadas.
- **Inicios de sesión desde el Vault.** Las credenciales de tipo *Login web con formulario* del proyecto (dirección de la página, usuario y contraseña) se ofrecen por su nombre. El agente pide «inicia sesión con `portal-proveedor`» y Teamit rellena el formulario: **el agente nunca ve la contraseña**, ni en la configuración, ni en el prompt, ni en lo que se guarda de la página.
- **Mirar es libre; actuar depende de la autonomía.** En *autónomo*, el agente puede usar `actuar` directamente. Por debajo (*consultar*, *proponer*, *confiar*) el navegador es de solo lectura: el agente propone la acción y aparece en *Aprobaciones → Cambios en sistemas reales* con la página y los pasos exactos. Al aprobarla, Teamit la ejecuta una vez, tal cual, en el perfil de ese agente (con su sesión iniciada). Descartarla se puede deshacer.
- **Todo queda guardado con la ejecución.** Cada paso (qué herramienta, qué página, qué se bloqueó) y sus capturas se guardan con la ejecución o la acción aprobada. Se ven en *Actividad → En la web* y en *Auditoría → Navegador*. Los valores de las contraseñas se tapan antes de guardarse.
- Funciona con agentes reales sin contenedor (`TEAMIT_RUNTIME=claude`, `TEAMIT_SANDBOX=none`), igual que los conectores. Si el equipo no tiene Edge ni Chrome, el agente no recibe el navegador y queda el evento `browser_unavailable`. Se puede indicar otro con `TEAMIT_BROWSER_PATH`.

### Avisos: vigilancia del correo y los tickets

En *Avisos* le dices al IT Manager qué quieres que vigile, con tus palabras y cada cuánto: «revisa mi bandeja de entrada y avísame de lo que pida algo de IT», «mira los tickets que tengo asignados y los que llevan parados más de dos días». Hay dos plantillas para empezar (*Mi correo* y *Mis tickets*).

En cada revisión el IT Manager consulta los conectores, **investiga** (busca el equipo en el CMDB, la documentación en BookStack, casos parecidos) y te deja un aviso por cada asunto que merece tu atención: qué pasa, qué ha averiguado, qué propone y qué tareas encargaría a qué agentes. Tú decides:

- **Encargar al equipo:** se crean los tickets con todo el contexto y los agentes empiezan a trabajar en ese momento.
- **Descartar:** se archiva y no vuelve a salir.

Lo que conviene saber:

- Las vigilancias y sus avisos son **privados**: solo los ve quien las crea. Las crean los administradores, porque leen con los conectores de todo el equipo.
- Una vigilancia **solo lee**: nunca recibe herramientas de cambio, tampoco con el interruptor encendido.
- No repite: recuerda de qué te ha avisado ya. Como mucho 8 avisos por revisión y 6 tareas por aviso.
- Cada revisión gasta (tiene su tope, `TEAMIT_WATCH_CALL_MAX_USD`) y cuenta en los presupuestos. El intervalo mínimo es de 5 minutos; si una revisión falla, no se reintenta antes de 15 minutos. Sin ningún conector activo que consultar, no se llama al modelo.
- El menú muestra cuántos avisos nuevos hay. Si tienes configurado el canal de avisos (webhook), un aviso urgente manda también un mensaje allí: solo dice que hay uno, nunca su contenido (evento `watch_item_urgent`).
- En modo demostración (`mock`) se genera un aviso de ejemplo para que veas el flujo.

### Evaluación de diseños

Pega cualquier diseño (texto, Markdown, Terraform, diagrama como código…) y cinco especialistas lo revisan en paralelo, en solo lectura:

| Dimensión | Agente | Peso |
| --- | --- | --- |
| Seguridad (identidad, cifrado, superficie de ataque, STRIDE, cumplimiento) | Analista de Seguridad | 30 |
| Arquitectura (requisitos, acoplamiento, escalabilidad, lock-in) | Arquitecto | 25 |
| Coste y precio (rango mensual con supuestos, TCO, ahorros, presupuesto) | FinOps | 15 |
| Fiabilidad y continuidad (SPOF, backups, RTO/RPO, monitorización) | Backups y Monitorización | 15 |
| Infraestructura y redes (SO, dimensionado, red, identidad, IaC) | Sysadmin | 15 |

Arquitecto y FinOps se crean solos al arrancar (cuelgan del IT Manager), igual que el equipo de auditoría.

1. **Escáner de reglas** (sin modelo): servicios de administración abiertos a internet, credenciales por defecto, secretos en claro, protocolos sin cifrar, software sin soporte, puntos únicos de fallo y ausencias (copias, monitorización, identidad, cifrado, costes). Respeta negaciones como "no se expone SSH".
2. **Agentes especialistas**: cada uno recibe su lista de comprobaciones y los hallazgos automáticos de su dimensión, y devuelve un JSON validado (como mucho 8 hallazgos, sin repetir los de otras dimensiones). El de coste da un rango mensual con supuestos; no consulta precios en vivo. Si un agente falla o no devuelve JSON válido, su dimensión queda "no evaluada".
3. **Veredicto determinista** (no lo decide ningún modelo): un hallazgo crítico limita su dimensión a 40 puntos y uno alto a 70. **Rechazado** con cualquier crítico o menos de 50 puntos; **Aprobado con cambios** con cualquier alto, menos de 80 o evaluación incompleta; **Aprobado** en el resto. Si el coste supera el presupuesto indicado, se añade un hallazgo.
4. **Resumen ejecutivo** del IT Manager (si no puede redactarlo, se genera uno automático y se guarda el motivo) e **informe Markdown** sin título repetido ni líneas separadoras, listo para BookStack.

Seguridad y gasto: los agentes van siempre en modo `plan`, sin herramientas y desde una carpeta vacía (`.teamit-review` dentro de `TEAMIT_WORKDIR`), así que no ven el repositorio ni los datos del servidor; con `TEAMIT_SANDBOX` activo corren además en contenedor. El diseño se les entrega como datos dentro de un delimitador aleatorio por prompt. Cada llamada respeta el presupuesto del agente, del proyecto y el global, y su gasto cuenta en esos mismos presupuestos (`review_costs`). Una evaluación la ven los administradores, su autor y los miembros de su proyecto (si se asigna a uno); para el resto no existe (404). Máximo 2 evaluaciones simultáneas; cada una son 6 llamadas al modelo.

### Permisos por proyecto

Los administradores ven y gestionan todo. Un **miembro** solo ve y trabaja en los proyectos en los que está asignado (rol `member` o `manager`); lo demás responde como si no existiera (404), incluidos tickets, memoria, conectores de proyecto, mejoras, hallazgos, inventario, trabajos, aprobaciones, grafo, estadísticas y los avisos en vivo. Los **conectores compartidos**, los **agentes**, los **expertos** y la **memoria global** son visibles para todos (solo un administrador cambia lo global). El **responsable** (`manager`) además aprueba o rechaza las acciones de los agentes. Un usuario nuevo no ve ningún proyecto hasta que se le asigna uno (desde el editor del proyecto o al crearlo); al actualizar, los miembros que ya existían conservan el acceso a los proyectos que ya existían.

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

Claude Code tiene que estar instalado y con la sesión iniciada en el usuario que arranca Teamit (se comprueba al arrancar y se avisa en el registro si no se encuentra). En Windows se busca en el `PATH`, en `%USERPROFILE%\.local\bin`, en la instalación de npm y en la de WinGet; `TEAMIT_CLAUDE_BIN` indica otra ruta. El encargo se le pasa a Claude Code por la entrada estándar y las instrucciones del agente y sus conectores en ficheros temporales de cada llamada (se borran al terminar): así no hay límite de tamaño, ni siquiera el de 32.767 caracteres de la línea de órdenes de Windows.

### Teamit como aplicación de Windows (recomendado)

Descarga **`TeamitSetup.exe`** de [Versiones](https://github.com/daniellop87/Teamit/releases/latest) y ábrelo. No pide permisos de administrador ni hace falta instalar Node, Git ni nada más: lo trae todo dentro.

1. **Instalar**: siguiente, siguiente, instalar. Queda en tu usuario (`%LOCALAPPDATA%\Programs\Teamit`), con acceso en el menú Inicio y, si quieres, en el escritorio. Aparece en *Aplicaciones instaladas* de Windows y se desinstala desde ahí.
2. **Primer arranque**: se abre en el navegador la página de bienvenida, que pide crear tu cuenta de administrador. Solo puede hacerlo quien ha abierto la aplicación en ese equipo (lleva un código de un solo uso). En cuanto la creas se abre la ventana de Teamit (Teamit de escritorio). Empieza en **modo demostración**, que no gasta nada.
3. **Abrir Teamit** (menú Inicio, acceso directo, el icono o un aviso) siempre abre la ventana de Teamit de escritorio, nunca la versión web: si no está en marcha se arranca, y si ya lo está se trae al frente. Si falta o no arranca, un aviso explica que hay que volver a instalar Teamit (los datos no se tocan).
4. **Icono junto al reloj**: Teamit sigue en marcha aunque cierres su ventana. Mientras Teamit de escritorio está en marcha, su punto de presencia sustituye al icono y sus opciones están en «Más opciones de Teamit…»; si no, se ve el icono. Desde él: *Abrir Teamit*, *Presencia y barra flotante*, *Iniciar con Windows*, *Avisar de versiones nuevas*, *Buscar actualizaciones*, *Ver el registro*, *Abrir la carpeta de datos*, *Reiniciar* y *Salir*. Te avisa con un globo cuando algo espera una decisión tuya (aprobaciones, por ejemplo). Si el servidor se cae, lo levanta solo; abrir Teamit dos veces no arranca dos copias.
5. **Ajustes desde la pantalla**: en *Entorno → Esta instalación* eliges agentes reales (Claude Code) o demostración, cómo usas Claude (suscripción o pago por uso; lo detecta solo) con el uso de tu plan a la vista, el presupuesto mensual si pagas por uso, el puerto y si los agentes empiezan solos. Al guardar, Teamit se reinicia y los aplica. No hay que tocar variables de entorno. **Comprobar que funciona** hace una llamada mínima real a Claude Code, exactamente como la de un agente (mismo entorno y carpeta), y dice si responde o por qué no: es la forma rápida de validar el equipo.
6. **Actualizar**: cuando hay una versión nueva, el icono lo dice; con un clic descarga el instalador, se actualiza y vuelve a abrirse. Tus datos y ajustes no se tocan.

| Dónde | Qué hay |
| --- | --- |
| `%LOCALAPPDATA%\Programs\Teamit` | El programa (se sustituye entero al actualizar). |
| `%LOCALAPPDATA%\Teamit\data` | Base de datos, vault con su clave, copias de seguridad y `ajustes.json`. |
| `%LOCALAPPDATA%\Teamit\logs\teamit.log` | Registro. |
| `%LOCALAPPDATA%\Teamit\trabajo` | Carpeta desde la que trabajan los agentes. |

Desinstalar **conserva los datos** (pregunta si quieres borrarlos). Teamit escucha solo en `127.0.0.1`: no abre nada en el cortafuegos.

**Si vienes de la instalación con scripts** (la de la tarea programada, más abajo): el instalador la detecta, te pregunta, trae sus datos (usuarios, tickets, vault, puerto y tipo de agentes) y desactiva la tarea antigua. Ese paso sí pide permiso de administrador, porque la tarea se creó así. La carpeta antigua no se borra.

**Conviene saber**:

- El instalador **no está firmado**: Windows SmartScreen mostrará «Windows protegió su PC» la primera vez (*Más información → Ejecutar de todas formas*), y algún antivirus puede desconfiar. Para evitarlo hace falta un certificado de firma de código.
- En Windows los agentes corren sin contenedor (con un entorno mínimo y sin las variables de Teamit). El aislamiento con Docker o Podman es solo para Linux; Teamit lo dice al arrancar si se configura en Windows.
- Para agentes reales, Claude Code tiene que estar instalado y con la sesión iniciada en tu usuario de Windows; la pantalla de ajustes indica si lo encuentra y el botón *Comprobar que funciona* lo valida de punta a punta.
- El lanzador vuelve a leer la ruta de programas de Windows en cada arranque del servidor (si instalas Claude Code o Git con Teamit abierto, basta con *Reiniciar*), le indica a Claude Code dónde está Git Bash si no lo encuentra solo, usa la cuenta de Windows con los proxies de empresa para buscar versiones nuevas y, al salir, no deja procesos de Claude Code trabajando sueltos.

**Publicar una versión** (para quien mantiene el repositorio): sube el número de `version` en `package.json` y lleva el cambio a `main`. GitHub Actions construye el instalador en Windows, lo instala y lo prueba de principio a fin (instalar, primer arranque, reinicio, caída del servidor, actualización, desinstalación y migración) y, si todo pasa, publica la versión `v<número>` con `TeamitSetup.exe`. Para construirlo a mano en un Windows: `powershell -ExecutionPolicy Bypass -File .\install\windows\app\construir.ps1 -InstalarInnoSetup`.

### Instalación en Windows con scripts (alternativa)

La instalación anterior, con una tarea programada en lugar de una aplicación. Sirve si quieres que arranque al encender el equipo **sin iniciar sesión**. Abre PowerShell **como administrador** en la carpeta del repositorio y ejecuta:

```powershell
powershell -ExecutionPolicy Bypass -File .\install\windows\instalar-teamit.ps1
```

El instalador:

1. Comprueba Node (22.13 o superior) y Git, y los instala con `winget` si faltan.
2. Usa la carpeta del repositorio desde el que lo ejecutas (o la que indiques con `-Carpeta`). Si no hay cambios locales, la actualiza antes.
3. Te pide la contraseña del administrador (mínimo 12 caracteres) y crea el usuario. La contraseña no se guarda en ningún fichero. Si ya existe una base de datos, conserva los usuarios y no pregunta nada.
4. Crea la tarea programada **Teamit**, que arranca al encender el equipo, sin esperar a que inicies sesión, y se reinicia sola hasta 5 veces si el servidor falla. Si Windows no deja arrancarla sin sesión con tu cuenta (es lo que pasa con las cuentas de Microsoft Entra, `AzureAD\...`), el instalador lo detecta y la deja para que arranque **al iniciar sesión en Windows**.
5. Lo arranca, comprueba que contesta, crea el acceso directo **Teamit** en el escritorio y abre el navegador. Si no contesta, muestra el estado de la tarea y las últimas líneas del registro.

Teamit sigue escuchando solo en `127.0.0.1`: no se abre ningún puerto en el cortafuegos. La tarea corre con **tu usuario de Windows**, sin privilegios de administrador, y no con la cuenta `SYSTEM`: así los agentes no tienen control sobre todo el equipo, y Claude Code encuentra tu sesión iniciada.

| Opción | Qué hace |
| --- | --- |
| `-Runtime claude` | Usa agentes reales de Claude Code (por defecto `mock`, que no gasta nada). |
| `-SoloAlIniciarSesion` | Arranca al iniciar sesión en Windows en vez de al encender el equipo. Úsala si los agentes reales no encuentran tu sesión de Claude Code al arrancar. |
| `-Puerto 3000` | Puerto del panel. |
| `-Carpeta C:\Teamit` | Dónde instalar (se clona si no existe). |
| `-CarpetaAgentes` | Carpeta vacía desde la que trabajan los agentes (por defecto `data\trabajo`). |

Los ajustes quedan en `data\servicio.json` y el registro en `data\logs\teamit.log`.

```powershell
.\install\windows\actualizar-teamit.ps1      # trae la última versión y reinicia (conserva los datos)
.\install\windows\desinstalar-teamit.ps1     # quita el arranque automático (conserva los datos; -BorrarDatos los borra)
```

### Variables de entorno

| Variable | Por defecto | Qué hace |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Dónde escucha. Exige login, pero no lo expongas sin HTTPS. |
| `TEAMIT_DB` | `data/teamit.db` | Fichero SQLite. |
| `TEAMIT_RUNTIME` | `mock` | `mock` o `claude`. |
| `TEAMIT_ACTION_MODE` | `acceptEdits` | Modo de permisos de Claude Code con el que se ejecuta un plan **aprobado** (`acceptEdits`, `auto`, `dontAsk`, `bypassPermissions`). Sin aprobación, siempre `plan`. |
| `TEAMIT_APPROVAL_TTL_HOURS` | `24` | Horas de validez de una aprobación. |
| `TEAMIT_WORKDIR` | directorio actual | Carpeta desde la que trabajan los agentes. |
| `TEAMIT_CLAUDE_BIN` | se busca solo | Ruta del ejecutable de Claude Code, si no está en el `PATH`. |
| `TEAMIT_ADMIN_USER` / `TEAMIT_ADMIN_PASSWORD` | `admin` / aleatoria | Primer administrador (solo si no hay usuarios). |
| `TEAMIT_SANDBOX` / `TEAMIT_SANDBOX_IMAGE` / `TEAMIT_SANDBOX_NETWORK` | `none` / `teamit-agent:latest` / `proxy` | Aislamiento de los agentes (`none`, `docker`, `podman`), imagen y red (`proxy`, `none`, `open`). Más límites y opciones en `sandbox/README.md`. |
| `TEAMIT_ALLOW_UNSANDBOXED_ACTIONS` | desactivado | Permite ejecutar acciones aprobadas sin contenedor (no recomendado). |
| `TEAMIT_SANDBOX_ALLOW_HOSTS` / `TEAMIT_SANDBOX_PASS_ENV` | vacío | Destinos de red extra para todos los proyectos; nombres extra del entorno que sí pasan al agente. |
| `TEAMIT_VAULT_KEY` / `TEAMIT_VAULT_KEY_FILE` / `TEAMIT_VAULT_DIR` / `TEAMIT_VAULT_DB` | fichero `data/vault/vault.key` | Clave maestra del vault (base64 de 32 bytes), ruta de su fichero, carpeta y base del vault. |
| `TEAMIT_PUBLIC_URL` | vacío | Dirección pública del panel (enlaces de los avisos y vuelta del proveedor en OAuth con consentimiento). |
| `TEAMIT_VAULT_ALLOW_REVEAL` | desactivado | Con `1`, un administrador puede ver un valor (con motivo, limitado y auditado). |
| `TEAMIT_NOTIFY_WEBHOOK_URL` / `TEAMIT_NOTIFY_EVENTS` / `TEAMIT_PUBLIC_URL` | desactivado | Avisos por webhook, qué eventos (lista separada por comas) y enlace al panel. |
| `TEAMIT_SLA_HOURS` | sin SLA | Horas de SLA por prioridad, p. ej. `urgent:4,high:24,medium:72,low:168`. |
| `TEAMIT_WATCHDOG_MS` | `60000` | Cada cuánto se ejecuta el vigilante. |
| `TEAMIT_CONCURRENCY` | `3` | Ejecuciones simultáneas máximas de la cola. |
| `TEAMIT_RUN_TIMEOUT_MIN` | `10` | Tiempo máximo de una ejecución, en minutos. |
| `TEAMIT_BACKUP_EVERY_HOURS` / `TEAMIT_BACKUP_KEEP` / `TEAMIT_BACKUP_DIR` | `24` / `7` / `data/backups` | Copias automáticas (0 horas = desactivadas). |
| `TEAMIT_REQUIRE_AUDIT` | activado | Con `0` se desactiva la puerta de auditoría (solo para pruebas o migraciones; para casos concretos usa la exención con motivo). |
| `TEAMIT_AUDIT_MAX_AGE_DAYS` | `180` | Días tras los que una auditoría se considera caducada. |
| `TEAMIT_BILLING` | lo que diga Claude Code | `subscription` (suscripción de Claude: manda el uso del plan, sin topes en dólares) o `api` (pago por uso: mandan los presupuestos). |
| `TEAMIT_BUDGET_USD_MONTH` | sin límite | Presupuesto mensual global en USD (solo con pago por uso). |
| `TEAMIT_RUN_MAX_USD` | `1` | Tope de gasto por ejecución, solo con pago por uso (se reduce si queda menos presupuesto). |
| `TEAMIT_REVIEW_CALL_MAX_USD` | `1` | Tope de gasto por llamada de la evaluación de diseños (6 llamadas por evaluación). |
| `TEAMIT_REVIEW_MODEL` | modelo por defecto | Modelo para la evaluación de diseños. |
| `TEAMIT_CHAT_CALL_MAX_USD` | `3` | Tope de gasto por respuesta del IT Manager en el chat, solo con pago por uso. Es un freno de emergencia, no un presupuesto. |
| `TEAMIT_CHAT_MODEL` | modelo por defecto | Modelo del chat con el IT Manager. |
| `TEAMIT_MCP_DISABLED` | _(vacío)_ | `1` desactiva todos los conectores MCP (interruptor de emergencia). |
| `TEAMIT_BROWSER_PATH` / `TEAMIT_BROWSER_DIR` / `TEAMIT_BROWSER_HEADLESS` | Edge o Chrome del equipo / `navegador` junto a la base de datos / `1` | Navegador de los agentes: qué ejecutable usar, dónde guardar perfiles, pasos y capturas, y `0` para ver la ventana mientras trabaja. |
| `TEAMIT_CLAUDE_DESKTOP_DIR` | `%APPDATA%\Claude` | Carpeta de Claude Desktop de la que se importan los conectores. |
| `TEAMIT_CLAUDE_CODE_CONFIG` | `~/.claude.json` | Configuración de Claude Code de la que se importan los conectores con comando. |
| `TEAMIT_WATCH_DISABLED` | _(vacío)_ | `1` desactiva las vigilancias programadas (se pueden lanzar a mano). |
| `TEAMIT_WATCH_TICK_MS` | `60000` | Cada cuánto se mira si toca alguna vigilancia. |
| `TEAMIT_WATCH_CALL_MAX_USD` | `1` | Tope de gasto por revisión de una vigilancia. |
| `TEAMIT_WATCH_MODEL` | modelo por defecto | Modelo de las vigilancias. |
| `TEAMIT_MODEL_HAIKU` / `_SONNET` / `_OPUS` | alias del mismo nombre | Modelo real que usa cada nivel. |
| `TEAMIT_MAX_SUBAGENTS` / `TEAMIT_MAX_SUBAGENTS_TOTAL` | `3` / `15` | Subagentes activos por creador / en total. |
| `TEAMIT_COOKIE_SECURE` | desactivado | Con `1`, la cookie de sesión solo viaja por HTTPS. |
| `TEAMIT_AUTORUN` | activado | Con `0`, los agentes no empiezan solos: cada ticket se lanza a mano. |
| `TEAMIT_HEARTBEAT_MS` | `30000` | Intervalo del latido. |
| `TEAMIT_SETTINGS_FILE` | `ajustes.json` junto a la base de datos | Fichero de ajustes de la pantalla *Esta instalación* (`runtime`, `port`, `budget_usd_month`, `autorun`). Una variable de entorno manda sobre el fichero y deja ese ajuste bloqueado en la pantalla. |
| `TEAMIT_SUPERVISED` / `TEAMIT_SETUP_TOKEN` / `TEAMIT_LOCAL_TOKEN` | las pone el lanzador | Uso interno de la aplicación de Windows: el servidor obedece al lanzador (salir, reiniciar), la primera cuenta se crea desde el navegador con un código de un solo uso, y el icono consulta cuántas decisiones hay pendientes. No hace falta definirlas a mano. |
| `TEAMIT_HOME` | `%LOCALAPPDATA%\Teamit` | Solo para `Teamit.exe`: carpeta de datos de la aplicación. |

## Lo que te espera y las preguntas de los agentes

`GET /api/inbox` reúne en una sola lista todo lo que espera a la persona que lo pide: preguntas de los agentes, planes que piden permiso, cambios propuestos en sistemas externos, máquinas de pruebas pedidas, propuestas del IT Manager sin responder, avisos de las vigilancias (sin lo pospuesto), trabajo atascado y trabajo terminado que revisar (de las dos últimas semanas). Cada elemento dice quién lo pide, qué pide, qué propone y trae sus acciones con su ruta de la API, así que cualquier pantalla puede enseñarlo y resolverlo sin saber de cada tipo. Va ordenada por urgencia y luego por tipo, y trae lo que está en marcha y los totales.

Las reuniones (y lo que tiene hora) llegan como tarjetas para prepararlas: la vigilancia «Mis reuniones» mira el calendario de las próximas 12 horas y, para cada reunión que lo merece, cuenta quién asiste, qué tenéis abierto con ellos y qué conviene llevar decidido. El aviso trae `starts_at` y en la bandeja es de tipo `meeting`: queda tranquila hasta 15 minutos antes y entonces cambia de clave (`meeting:<id>:soon`), así que el escritorio levanta la mano con el enlace para entrar. Media hora después de empezar deja de verse.

Un agente puede preguntar a la persona responsable un dato o una decisión que solo ella puede dar, con el bloque `mensaje` y `"to": "persona"`, y proponer respuestas cortas en `options`. El ticket se queda esperando (como con una consulta a otro agente) y la pregunta aparece en la bandeja, en el ticket de la web y en la mano del escritorio. Se responde con `POST /api/questions/:id/answer` (`{ "answer": "…" }`): la respuesta queda en el hilo del ticket, el ticket vuelve a la cola y sigue en cuanto la tiene. Como mucho tres preguntas por ticket.

## Autonomía y deshacer

Cada proyecto tiene un **nivel de autonomía** (`autonomy` en `PATCH /api/projects/:id`), que sustituye al antiguo interruptor de acciones:

| Nivel | Qué hace el equipo |
| --- | --- |
| `consultar` | Solo consulta y propone. No actúa nunca. |
| `proponer` | Puede actuar, pero cada plan y cada cambio en un sistema esperan tu aprobación. |
| `confiar` | Los planes de prioridad baja y media se aprueban solos y se ejecutan; lo alto y lo urgente te lo pregunta. |
| `autonomo` | Los planes se aprueban solos y los cambios propuestos en sistemas externos se hacen solos. |

Lo que se aprueba solo queda en el registro como decidido por `autonomia:<nivel>`, igual que si lo hubieras aprobado tú, y se comenta en el ticket. `allow_actions` sigue funcionando: apagarlo baja a `consultar` y encenderlo empieza en `proponer`.

**Deshacer**: lo que decides se puede deshacer durante 15 minutos, mientras nada haya avanzado a partir de esa decisión. Vale para descartar, posponer o encargar un aviso (si el equipo aún no ha empezado), mover una tarea de columna, responder a un agente (si todavía no ha leído la respuesta), rechazar un plan y descartar un cambio o una propuesta del IT Manager. `GET /api/undo` da lo que puedes deshacer y `POST /api/undo/:id` lo deshace. Si ya no se puede, lo dice y no toca nada. Lo que ya cambió un sistema real (un plan ejecutado, un cambio aplicado) no se deshace desde aquí.

## Teamit de escritorio

Una capa muy ligera para usar Teamit sin abrir su ventana. Está hecha en Rust con Tauri 2 y usa el WebView2 que ya trae Windows. El ejecutable ocupa unos 4 MB y gasta unos 50 MB de memoria. El código está en `desktop/`.

- **Presencia**: un punto en la bandeja de Windows. Gris si el equipo está en reposo, azul con pulso si escucha, ámbar con pulso si piensa, naranja con pulso si trabaja, naranja claro fijo si algo te espera y rojo con pulso si hay algo urgente. Hueco si falta entrar en Teamit o no hay conexión.
- **La mano**: cuando el equipo necesita algo de ti, una cápsula sube desde la tira (o desde la esquina, si no hay tira) sin quitarte el foco. Dice quién lo pide, qué pide y qué propone, y deja resolverlo ahí mismo: responder a la pregunta de un agente con un toque o escribiendo, aprobar o rechazar un plan o una máquina, aplicar un cambio, encargar o posponer un aviso. «Luego» lo deja contado en la tira. Lo normal se recoge solo a los pocos segundos (se para mientras tienes el ratón encima). Lo urgente se queda hasta que lo atiendas, con una luz que recorre su borde y otra sobre la barra de tareas. Con algo a pantalla completa espera a que termines. «No molestar (solo lo urgente)», en el menú del punto, deja que solo suba lo urgente; lo demás queda en la tira.
- **Barra flotante** (`Ctrl+Espacio`): aparece sobre lo que tengas abierto y habla con el IT Manager. Te ofrece usar el título de la ventana que tenías delante y el texto que acabas de copiar; solo se envían si los marcas. Muestra lo que ha consultado, la respuesta y lo que propone, con Aprobar o Descartar. Se va con `Esc` o al cambiar de ventana.
- **Tira en la barra de tareas**: en el hueco libre de la izquierda, el estado del equipo, un contador de lo que te espera (rojo y con latido si hay algo urgente; al pulsarlo sube la mano con todo) y «Pregunta al equipo…», que abre la barra flotante. No se queda con el foco, así que la barra sabe qué ventana tenías delante. Solo aparece con la barra de tareas abajo, fija y con los iconos centrados; se esconde con algo a pantalla completa y se quita desde el menú del punto («Tira en la barra de tareas»).
- **Panel de misiones** (clic en el punto, en el estado de la tira o `Ctrl+Mayús+Espacio`): lo que te espera, por secciones (Urgente, Reuniones, Te preguntan, Te esperan, Avisos, Para revisar), con las mismas acciones que la mano; lo que está en marcha; y el registro de hoy, que solo ven los administradores.
- **Deshacer**: después de resolver algo en la mano, el panel o la aplicación, un botón «Deshacer» lo devuelve como estaba mientras se pueda.
- **Voz**: el micrófono de la barra flotante, el de la aplicación o `Ctrl+Alt+Espacio` dictan una frase al IT Manager, y la respuesta se lee en voz alta (se quita en la barra, «Leer en voz alta»). Con «Escuchar «Oye Teamit»» encendido en el menú del punto, basta con decir «Oye Teamit» para que se abra la barra escuchando. El dictado usa el reconocimiento de voz de Windows, que necesita «Reconocimiento de voz en línea» activado en Configuración > Privacidad y seguridad > Voz, y el micrófono permitido para las aplicaciones de escritorio. La palabra de activación funciona sin conexión; mientras está encendida, Windows enseña que el micrófono está en uso.
- **La aplicación** («Abrir Teamit», «Ver» o la barra flotante): una ventana propia con todo lo de la web, rediseñada para el escritorio: Hoy, Conversación, Bandeja, Tablero, Aprobaciones, Diseños, Auditoría, Máquinas, Proyecto (con el nivel de autonomía), Equipo, Memoria, Actividad, Integraciones y, para administradores, Usuarios, Credenciales y Entorno. `Ctrl+K` busca y hace cualquier cosa (ir a una pantalla, abrir una tarea, preguntar al IT Manager), `Alt+1…9` salta entre secciones, y todo se actualiza en vivo. Cerrarla la esconde; la presencia sigue. Es la ventana de Teamit: abrir Teamit desde cualquier sitio lleva aquí. Arrancado con `--abrir[=<pantalla>]` (p. ej. `--abrir=#/avisos`) abre esta ventana; si ya hay una copia en marcha, se lo pasa a ella (evento `TeamitEscritorioAbrir` y la pantalla en `HKCU\Software\Teamit\EscritorioAbrir`) y termina. La copia de seguridad (*Entorno*) se guarda en Descargas sin pasar por la web.

Las pantallas van dentro del programa (`desktop/ui/`; la aplicación en `desktop/ui/app/`, una pantalla por fichero en `views/` sobre el núcleo común `core.js`) y todo lo que piden a Teamit pasa por Rust. `Teamit.exe` le da al programa el código local de ese arranque, y con él (cabecera `X-Teamit-Desktop`, solo desde este equipo y nunca desde una página web) el servidor lo trata como la última persona que entró en Teamit aquí. Así no hay una segunda sesión que abrir. Los cambios llegan en vivo por `/api/stream`. Si se usa sin `Teamit.exe`, hay que darle `TEAMIT_URL` y `TEAMIT_LOCAL_TOKEN`.

Va en el instalador de Windows (`escritorio\TeamitEscritorio.exe`) y lo arranca `Teamit.exe` en cuanto el servidor responde, así que también arranca con Windows. Mientras está en marcha, su punto sustituye al icono de `Teamit.exe`; también si se abrió a mano (sin `Teamit.exe` detrás), que `Teamit.exe` reconoce por su mutex (`TeamitEscritorioMutex`) y usa en lugar de abrir otra. Las opciones de siempre (inicio con Windows, actualizaciones, registro, reiniciar, salir) están en «Más opciones de Teamit…» del menú del punto. Si se cierra, `Teamit.exe` lo vuelve a abrir. Si se cierra más de tres veces en diez minutos, deja de abrirlo solo y vuelve a aparecer el icono de `Teamit.exe`; al abrir Teamit se vuelve a intentar. Se puede apagar desde ese menú con «Presencia y barra flotante». También se apaga con la variable `TEAMIT_NO_DESKTOP`.

Para compilarlo a mano: `cd desktop` y `cargo build --release`. El resultado queda en `desktop/target/release/teamit-desktop.exe`. `construir.ps1` lo compila e incluye solo; necesita Rust (`cargo`). Con `-SinEscritorio` se construye el instalador sin él.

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

### Aprobaciones y acceso

| Método y ruta | Descripción |
| --- | --- |
| `GET /api/approvals` | Aprobaciones (`status`, `project_id`, `ticket_id`), con vista previa del plan. `GET /api/approvals/:id` trae el plan completo. |
| `POST /api/approvals/:id/approve` (`{note, run}`) · `/reject` (`{reason}`) · `/revoke` | Decidir (administrador o responsable del proyecto). Aprobar lanza la ejecución salvo `run: false`. |
| `GET/PUT /api/projects/:id/members` | Quién tiene acceso (`[{username, role: member\|manager}]`); PUT sustituye la lista (solo admin). |

Los proyectos aceptan `allow_actions` y `egress_allow` (lista de destinos de red que se autorizan a sus agentes aislados). `GET /api/projects` devuelve `my_role`, y `GET /api/auth/me` los proyectos accesibles.

### Vault (solo administradores)

| Método y ruta | Descripción |
| --- | --- |
| `GET /api/vault/status` | Estado: clave (origen e id), nº de secretos, caducados, a punto de caducar, sin rotar, peticiones pendientes y avisos. |
| `GET/POST /api/vault/secrets` · `GET/PATCH/DELETE /api/vault/secrets/:id` | Metadatos, parámetros y política (nunca valores). El alta lleva `fields` (secretos) y `params` (no secretos); `env_map` solo en tipos libres. |
| `POST /api/vault/secrets/:id/test` · `POST .../oauth/start` | Probar la credencial; iniciar la autorización OAuth con consentimiento (devuelve la dirección del proveedor). |
| `POST /api/vault/secrets/:id/oauth/device` · `POST .../oauth/device/poll` | Iniciar sesión con código de dispositivo (devuelve `flow_id`, `user_code`, `verification_uri`, `interval`; el `device_code` no sale del servidor) y preguntar si ya se ha entrado (`pending`, `ok`, `declined`, `expired`, `error`). |
| `GET /api/vault/oauth/callback` | Vuelta del proveedor (sin sesión; protegida por el `state`). |
| `PUT /api/vault/secrets/:id/value` · `POST .../rollback` · `POST .../reveal` | Rotar (nueva versión), volver a una versión anterior, ver el valor (desactivado por defecto). |
| `GET /api/vault/requests` · `POST /api/vault/requests/:id/approve` \| `reject` | Peticiones de acceso de los agentes; aprobar concede por `duration` (`1h`, `today`, `7d`, `always`) o `hours`, y puede llevar `secret_id` para conceder otra credencial que encaje. |
| `GET /api/vault/grants` · `DELETE /api/vault/grants/:id` | Concesiones temporales vigentes y su revocación. |
| `GET /api/vault/audit` | Registro de accesos del vault. |

### Máquinas virtuales

| Método y ruta | Descripción |
| --- | --- |
| `GET /api/vms?project_id=&status=` · `GET /api/vms/pending` · `GET /api/vms/:id` | Máquinas (solo de tus proyectos), peticiones pendientes de aprobación, detalle con los últimos comandos. |
| `POST /api/vms/:id/approve` \| `reject` \| `destroy` \| `extend` | Decisiones (administrador o responsable del proyecto). |
| `GET/PUT /api/projects/:id/vm-policy` | Ver / fijar la política de máquinas (fijar: solo administradores). |
| `POST /api/projects/:id/vm-policy/test` | Comprobar la conexión con Proxmox y la política (solo administradores). |
| `POST /api/lab/proxmox/probe` | Huella y datos del certificado de un Proxmox (`url`), sin enviar credenciales (solo administradores). |
| `POST /api/lab/proxmox/discover` | Nodos, pools, almacenamientos, redes y plantillas que ve un token (`url`, `token_id`, `secret`, `fingerprint`) o una conexión guardada (`connection`). |
| `POST /api/lab/proxmox/connect` | Como `discover`, y además guarda la conexión en el vault (tipo `proxmox`). Si ya existía, la sustituye entera. Nunca devuelve el secreto. |
| `POST /api/lab/proxmox/script` | Guion de preparación para la consola de Proxmox (`pool`, `user`, `token`, `storage`, `bridge`, `templates`). |
| `GET/POST /api/projects/:id/lab/test` | Estado de la última prueba completa / lanzarla (crear, usar y destruir una máquina; lanzar: solo administradores; `template` opcional). |
| `GET/POST /api/projects/:id/lab/hypotheses` | Hipótesis del proyecto con su conclusión / pedir que se valide una (`statement`, `expected`, `assignee_id`): crea el ticket y pone al agente a trabajar. Cualquier miembro del proyecto. |

### Avisos

| Método y ruta | Descripción |
| --- | --- |
| `POST /api/notifications/test` | Envía un mensaje de prueba al canal de avisos (solo admin). |

Los tickets aceptan `due_at` al crearse y editarse (`null` la quita) y devuelven `sla_breached_at`.

### Cola y operación

| Método y ruta | Descripción |
| --- | --- |
| `POST /api/tickets/:id/run?async=1` | Encola la ejecución (202 con el trabajo; si ya hay uno activo lo devuelve con `existing: true`). |
| `POST /api/tickets/:id/cancel` | Cancela el trabajo en cola o aborta la ejecución en curso. |
| `GET /api/jobs`, `GET /api/jobs/:id` | Trabajos de la cola (`status`, `ticket_id`, `limit`). |
| `GET /api/stream` | Flujo de eventos (SSE) para que los paneles se actualicen solos. |
| `GET /api/backup` | Descarga una copia de la base (solo admin). |
| `GET /api/health` | Comprobación de salud, sin sesión. |
| `GET/POST /api/setup` | ¿Hay que crear la primera cuenta? / crearla con el código de instalación (solo en la aplicación, sin sesión). |
| `POST /api/system/check` | Comprueba que Claude Code responde desde Teamit con una llamada mínima real, como la de un agente: `{ ok, ms, answer }` o `{ ok: false, error }` con el motivo (solo administradores; una a la vez). |
| `GET /api/system` · `PUT /api/system/settings` · `POST /api/system/restart` | Versión, ajustes en vigor (`runtime`, `port`, `budget_usd_month`, `autorun`, `billing`) y uso de Claude (`billing`: suscripción o pago por uso, sesión de Claude Code y uso del plan); guardarlos y reiniciar (solo administradores; el reinicio necesita el lanzador). `GET /api/stats` incluye el mismo `billing`. |

### Chat con el IT Manager

| Método y ruta | Descripción |
| --- | --- |
| `GET /api/chat/info` | Con quién se habla, si los agentes son de demostración y a qué sistemas puede consultar en el proyecto (`?project_id=`). |
| `GET /api/chat` | Tus conversaciones. |
| `POST /api/chat` | Crea una conversación (opcional `project_id`). |
| `GET /api/chat/:id` | Mensajes, acciones propuestas y consultas hechas a los conectores. Solo la ve quien la creó (404 para el resto). |
| `POST /api/chat/:id/messages` | Envía un mensaje (`body`). Responde 202 y el IT Manager contesta en segundo plano: consulta la conversación hasta que su estado vuelva a `idle`. |
| `POST /api/chat/actions/:id/apply` | Aprueba una acción propuesta (se hace con tus permisos y solo una vez). Si crea tickets, los agentes empiezan: el resultado trae `started` y `waiting`. |
| `POST /api/chat/actions/:id/dismiss` | Descarta una acción propuesta. |
| `DELETE /api/chat/:id` | Borra una conversación. |

### Conectores de Claude (solo administradores)

| Método y ruta | Descripción |
| --- | --- |
| `GET /api/mcp` | Conectores registrados, con sus herramientas y política, y el estado del interruptor (`auto_write`). |
| `GET /api/mcp/desktop` | Lo que hay instalado en Claude Desktop y en Claude Code (sin datos sensibles). |
| `POST /api/mcp/import` | Importa candidatos (`keys`, `scope`, `project_id`); quedan sin activar. |
| `POST /api/mcp/connectors` | Registra un conector a mano (`name`, `command`, `args`, `env`). |
| `POST /api/mcp/:id/discover` | Arranca el conector y lista sus herramientas. |
| `PUT /api/mcp/:id/tools/:nombre` | Política de una herramienta: `off`, `allow` o `approve` (`confirm` si no declara ser de solo lectura). |
| `PUT /api/mcp/:id/tools` | Todas las herramientas del conector de una vez: `preset` = `recommended`, `approve` u `off` (`only_off` para respetar las ya clasificadas; `confirm` si alguna consulta se deduce del nombre). |
| `POST /api/mcp/bulk` | Varios conectores a la vez (todos si no se indica `ids`): `action` = `activate`, `disable` o `policy`, con `preset` y `confirm`. Devuelve el resultado de cada uno. |
| `POST /api/mcp/:id/secrets` | Guarda una credencial en el Vault (`env`, `value`). |
| `POST /api/mcp/:id/enable` | Activa o desactiva (`enabled`); exige que lo revisado coincida con lo guardado. |
| `POST /api/mcp/claude-code` | Pregunta a Claude Code por los conectores de la cuenta y los añade o actualiza (quedan sin activar y en «No usar»). |
| `POST /api/mcp/write` | Interruptor de escritura (`on`; encenderlo exige `confirm: true`). |

### Avisos y cambios propuestos

| Método y ruta | Descripción |
| --- | --- |
| `GET /api/watch` | Tus vigilancias, tus avisos, las plantillas y cuántos conectores hay para consultar. |
| `GET /api/watch/count` | Avisos nuevos (`new`) y cambios pendientes de aprobar (`changes`), para el menú. |
| `POST /api/watch` | Crea una vigilancia (`name`, `instructions`, `interval_minutes`, `project_id`). Solo administradores. |
| `PUT /api/watch/:id`, `DELETE /api/watch/:id` | Edita (también `enabled`) o borra una vigilancia tuya. |
| `POST /api/watch/:id/run` | Lanza una revisión ahora (202; el resultado llega en segundo plano). |
| `POST /api/watch/items/:id/accept` | Encarga el aviso al equipo: crea los tickets y los agentes empiezan. |
| `POST /api/watch/items/:id/dismiss` | Descarta el aviso. |
| `GET /api/changes` | Cambios en sistemas reales propuestos por los agentes desde sus tickets (`status`, `ticket_id`). |
| `POST /api/changes/:id/apply` | Aprueba y ejecuta el cambio, una sola vez (administrador o responsable del proyecto). |
| `POST /api/changes/:id/dismiss` | Descarta el cambio. |

### Evaluación de diseños

| Método y ruta | Descripción |
| --- | --- |
| `POST /api/reviews` | Lanza una evaluación (`title`, `content`, opcionales `project_id`, `budget_monthly`, `currency`, `context_notes`). Responde 202 y trabaja en segundo plano. |
| `GET /api/reviews` | Evaluaciones visibles para quien pregunta. |
| `GET /api/reviews/:id` | Detalle: dimensiones, hallazgos, coste estimado, veredicto y gasto en modelos. |
| `GET /api/reviews/:id/report.md` | Informe en Markdown. |

### Auditoría

| Método y ruta | Descripción |
| --- | --- |
| `GET /api/projects/:id/audit` | Estado, auditorías, informe, tickets en curso y recuentos de hallazgos e inventario. |
| `POST /api/projects/:id/audit/start` \| `/waive` (`{reason}`) \| `/cancel` | Iniciar, eximir con motivo o cancelar (solo admin). |
| `GET /api/findings` | Hallazgos y lagunas (`project_id`, `severity`, `status`, `area`, `kind`). `PATCH /api/findings/:id` cambia estado o gravedad; `POST /api/findings/:id/ticket` crea un ticket de corrección. |
| `GET /api/inventory` | Inventario descubierto (`project_id`, `category`). |
| `GET /api/audit/areas` | Áreas de auditoría, su auditor y su lista de comprobación. |

Los proyectos aceptan `origin_type` (`existing`\|`new`) y `origin_notes`; el estado de auditoría no se puede editar directamente.

### Memoria, grafo, control

| Método y ruta | Descripción |
| --- | --- |
| `GET /api/memory` | Memoria (`project_id`, `status`, `q` para búsqueda por relevancia). `POST` crea (global solo admin); `PATCH /api/memory/:id` edita, fija, archiva o cambia confianza; `DELETE` (admin). |
| `POST /api/memory/edges`, `DELETE /api/memory/edges/:id` | Enlaces entre recuerdos. |
| `GET /api/graph?project_id=` | Grafo de proyecto, agentes, habilidades, conectores y memoria. |
| `GET /api/stats?project_id=` | Gasto, tokens, modelos, calidad, memoria, subagentes. |
| `GET /api/events` | Registro de actividad (solo admin; filtros `type`, `actor`, `project_id`, `limit`). |
| `GET/PUT /api/agents/:id/skills` | Habilidades (PUT solo admin). `POST /api/agents/:id/retire` retira un subagente. |
| `POST /api/tickets/:id/verdict` | Veredicto explícito `{good: true\|false}` (también se infiere al cambiar de estado). |

Los agentes aceptan además `model_mode` (`auto`\|`fixed`), `model`, `effort` y `budget_usd_month`; los proyectos, `budget_usd_month`.

## Base de datos

SQLite con migraciones SQL versionadas en `migrations/`, escritas en SQL estándar para poder pasar a PostgreSQL sin reescribir consultas. Ids de texto, fechas como milisegundos Unix en UTC. El fichero `.db` no se versiona.

## Siguientes pasos

1. Integraciones: Microsoft 365, BookStack, el conector de Gestión.
2. Evaluación de diseños: aceptar imágenes y PDF, comparar alternativas, y convertir hallazgos en tickets como ya hace la auditoría.
