# Aislamiento de los agentes

Con `TEAMIT_SANDBOX=docker` (o `podman`) cada ejecución de un agente corre en un **contenedor desechable** en lugar de en el
servidor. Esto es lo que cambia:

| | Sin aislamiento (`none`) | Con aislamiento |
| --- | --- | --- |
| Entorno que ve el agente | lista mínima de nombres (nunca `TEAMIT_*`) | solo lo que se le pasa: autenticación del modelo y credenciales del vault |
| Sistema de ficheros | el del servidor | de solo lectura; `/tmp` y el HOME son temporales |
| Carpeta del proyecto | lectura y escritura según el modo de Claude Code | **solo lectura**, salvo ejecuciones con plan aprobado |
| Red | la del servidor | **ninguna**; solo un socket hacia el proxy de salida de Teamit |
| Privilegios | los del servidor | usuario sin root, sin capacidades, `no-new-privileges`, memoria/CPU/procesos limitados |
| Acciones aprobadas | bloqueadas (salvo `TEAMIT_ALLOW_UNSANDBOXED_ACTIONS=1`) | permitidas |

## Puesta en marcha

```bash
npm run sandbox:build            # construye la imagen teamit-agent:latest (necesita Docker o Podman). Incluye `tvm`, el cliente de maquinas virtuales (docs/proxmox.md); el contexto de construccion es la raiz del proyecto, filtrado por .dockerignore
export TEAMIT_SANDBOX=docker
export ANTHROPIC_API_KEY=...     # o CLAUDE_CODE_OAUTH_TOKEN: es la autenticacion del modelo dentro del contenedor
npm run sandbox:check            # AUTOTEST: comprueba de verdad que el aislamiento funciona en tu máquina
npm start
```

**Ejecuta `npm run sandbox:check` antes de dar acciones a ningún agente.** Prueba, con un contenedor real, que: no es root,
no tiene capacidades, no ve el entorno del servidor ni el socket de Docker, no puede escribir en el sistema de ficheros ni en
la carpeta del proyecto (en modo plan), no tiene red directa ni DNS, que por el proxy pasa lo autorizado y se bloquea lo demás,
y que con un plan aprobado sí puede escribir en la carpeta.

## El proxy de salida

El contenedor no tiene red. Teamit levanta, por cada ejecución, un proxy en un socket de Unix que se monta en el contenedor
(`socat` lo convierte en `127.0.0.1:3128`). Solo se permite salir a:

* `api.anthropic.com` (el modelo);
* los destinos de los conectores del proyecto y de las credenciales que la ejecución usa (servidor SSH `host:puerto`, URL de las
  credenciales HTTP...);
* las fuentes oficiales de un experto;
* lo que el proyecto autorice (campo "Destinos de red permitidos" del proyecto) y `TEAMIT_SANDBOX_ALLOW_HOSTS`.

Nunca se llega a metadatos de nube ni a direcciones link-local, y un nombre autorizado que resuelva a loopback tampoco pasa. Cada
conexión permitida o denegada queda en la ejecución; un intento denegado genera el evento `egress_denied` (y aviso).

SSH sale por el mismo proxy (`ProxyCommand` con `nc`): la variable `_SSH_ARGS` de la credencial ya lo incluye.

## Variables

| Variable | Por defecto | Qué hace |
| --- | --- | --- |
| `TEAMIT_SANDBOX` | `none` | `none`, `docker` o `podman`. |
| `TEAMIT_SANDBOX_IMAGE` | `teamit-agent:latest` | Imagen del agente. |
| `TEAMIT_SANDBOX_NETWORK` | `proxy` | `proxy` (sin red + proxy filtrado), `none` (sin red alguna) u `open` (**red libre: quita la barrera de red**, solo para depurar). |
| `TEAMIT_SANDBOX_MEMORY` / `_CPUS` / `_PIDS` | `2g` / `2` / `256` | Límites por ejecución. |
| `TEAMIT_SANDBOX_USER` | el usuario del servidor | `uid:gid` con el que corre el agente (para que los ficheros que escriba en el proyecto sean tuyos). No ejecutes Teamit como root. |
| `TEAMIT_SANDBOX_ALLOW_HOSTS` | vacío | Destinos extra para todos los proyectos (`host`, `host:puerto`, `*.dominio`). |
| `TEAMIT_SANDBOX_PASS_ENV` | vacío | Nombres extra del entorno del servidor que SÍ pasan al agente. |
| `TEAMIT_ALLOW_UNSANDBOXED_ACTIONS` | desactivado | Permite ejecutar acciones aprobadas **sin** contenedor. No recomendado. |

## Límites (conviene saberlos)

* Un contenedor aísla mucho, no es una garantía absoluta: comparte el núcleo con el servidor. Para datos muy sensibles, usa
  Podman sin root o máquinas virtuales desechables.
* La clave del modelo (`ANTHROPIC_API_KEY`) está dentro del contenedor: el proxy solo deja usarla contra `api.anthropic.com`, y
  el tope de gasto por ejecución (`--max-budget-usd`) limita el daño, pero un agente podría leerla.
* Lo que la ejecución escribe en la carpeta del proyecto con un plan aprobado es real: la aprobación y el plan son el control.
