# Máquinas virtuales de los agentes con Proxmox

Los agentes pueden crear y usar máquinas **Linux o Windows** en tu Proxmox cuando las necesitan (probar un instalador, reproducir un fallo, levantar un servicio de prueba, validar un script en Windows…). Esta guía explica cómo funciona, cómo prepararlo en Proxmox y cómo comprobarlo.

## Cómo funciona

```
Agente (contenedor)  ──tvm──►  socket local  ──►  Intermediario de Teamit  ──►  Proxmox (API + agente invitado QEMU)
  sin credenciales               token por ejecución     aplica la política, cuotas, aprobación y registra todo
```

- El agente **nunca tiene el token de Proxmox**. Ejecuta `tvm create|exec|put|get|snapshot|destroy…`; la orden habla con un socket que solo existe durante esa ejecución, protegido por un token de esa ejecución.
- El **proyecto** de la ejecución lo fija Teamit, no el agente: un agente solo ve y toca las máquinas de **su** proyecto.
- Lo que el agente puede pedir lo marca la **política del proyecto** (la fija un administrador): plantillas permitidas, tamaño máximo, red, cuotas, caducidad y si hace falta aprobación.
- Las máquinas se crean **clonando plantillas** dentro de un **pool** de Proxmox y se etiquetan `teamit`. Teamit solo destruye máquinas de su inventario que además estén en ese pool.
- Los comandos se ejecutan con el **agente invitado de QEMU** (no hace falta SSH ni abrir puertos). En Windows se usa PowerShell.
- Todo queda registrado: cada máquina (quién, para qué, cuándo), cada comando (con las credenciales tapadas), cada aprobación y cada uso del token en el registro del vault.
- Las máquinas **caducan** (8 h por defecto, 48 h como máximo) y un barrendero las destruye solas; también limpia creaciones a medias.

## Qué decide cada cosa

| Decisión | Quién |
| --- | --- |
| Activar las máquinas en un proyecto, plantillas, cuotas, red, caducidad | Administrador |
| Aprobar la creación de una máquina cuya plantilla lo exige (Windows por defecto) | Administrador o responsable del proyecto |
| Pedir, usar, parar, ampliar y destruir máquinas dentro de la política | El agente (el responsable también puede ampliar y destruir desde el panel) |

## 1. Preparar Proxmox

### 1.1 Pool, red aislada y usuario

1. **Pool** (Datacenter → Permisos → Pools): crea uno, p. ej. `teamit`. Todas las máquinas de los agentes vivirán ahí.
2. **Red aislada**: crea un bridge o una zona SDN/VLAN **sin salida a tu red de producción** (p. ej. `vmbr-lab` o VLAN 50), con el cortafuegos de Proxmox o de tu router bloqueando el acceso a tus redes internas. **Teamit no puede garantizar este aislamiento: lo da Proxmox.** Una máquina de prueba con acceso a tu red interna es un puente hacia ella.
3. **Usuario y token**: crea un usuario (p. ej. `teamit@pve`) y, en Datacenter → Permisos → Tokens de API, un token `agentes` **con "Separación de privilegios" activada**. Guarda el secreto: solo se muestra una vez.

### 1.2 Permisos (mínimos)

Asigna al **token** (no al usuario con privilegios globales) estos permisos, y **solo en estas rutas**:

| Ruta | Rol/privilegios |
| --- | --- |
| `/pool/teamit` | `VM.Allocate`, `VM.Config.CPU`, `VM.Config.Memory`, `VM.Config.Network`, `VM.Config.Options`, `VM.PowerMgmt`, `VM.Snapshot`, `Pool.Audit`, y el del agente invitado: `VM.GuestAgent.Unrestricted` (Proxmox 9) o `VM.Monitor` (Proxmox 8) |
| `/vms/<id de cada plantilla>` | `VM.Clone`, `VM.Audit` |
| `/storage/<almacenamiento>` | `Datastore.AllocateSpace`, `Datastore.Audit` |
| `/sdn/zones/<zona>` (si usas SDN) | `SDN.Use` |

Los nombres exactos de privilegios cambian entre versiones: `npm run proxmox:check` te dice cuáles faltan. **No des permisos sobre `/`**: el comprobador avisa si el token los tiene.

### 1.3 Plantillas

Cada plantilla es una máquina convertida en plantilla (clic derecho → *Convertir en plantilla*) con:

- **Agente invitado de QEMU instalado y activo**, y la opción *Agente QEMU* habilitada en la máquina. Sin él, Teamit no puede ejecutar comandos ni conocer la IP (el creador espera a que responda y falla con un mensaje claro).
- **Linux**: cloud-init (opcional) o un usuario preparado; `qemu-guest-agent` (`apt install qemu-guest-agent && systemctl enable --now qemu-guest-agent`).
- **Windows**: instala los controladores VirtIO y el *QEMU Guest Agent* (del ISO de virtio-win), deja el servicio en automático y la red con DHCP. Con **Sysprep** si vas a clonar muchas.
- Sin credenciales, claves ni datos tuyos dentro: se clona tal cual.
- Pon discos **delgados** y tamaño razonable: cada clon es una copia completa.

Anota el **VMID** de cada plantilla.

## 2. Configurar Teamit

1. **Credencial**: en el vault, crea un secreto de tipo `proxmox`:
   - Parámetros: `url` (`https://pve.tudominio:8006`), `token_id` (`teamit@pve!agentes`), `fingerprint` (huella SHA-256 del certificado, con `:`; la ves en Proxmox → Nodo → Certificados) y `node` (nombre del nodo). `insecure_tls` solo para pruebas.
   - Campo secreto: `secret` (el secreto del token).
   - Es un tipo **interno**: nunca se entrega a los agentes, solo lo usa el intermediario.
2. **Política del proyecto**: en el panel, abre el proyecto → *Máquinas virtuales* → *Política y conexión con Proxmox*, edita el JSON y pulsa **Probar conexión** y **Guardar** (o `PUT /api/projects/:id/vm-policy`):

```json
{
  "enabled": true,
  "connection": "proxmox",
  "node": "pve1",
  "pool": "teamit",
  "bridge": "vmbr-lab",
  "vlan": 50,
  "storage": "local-lvm",
  "templates": [
    { "vmid": 9000, "name": "debian-12", "os": "linux",   "max_cores": 4, "max_memory_mb": 8192 },
    { "vmid": 9100, "name": "windows-2022", "os": "windows", "max_cores": 4, "max_memory_mb": 8192, "approval": "required" }
  ],
  "quotas": { "max_vms": 3, "max_cores": 8, "max_memory_mb": 16384, "max_creates_per_run": 3, "max_creates_per_day": 10, "max_exec_per_run": 300 },
  "ttl_hours": { "default": 8, "max": 48 },
  "allow_in_plan_mode": true
}
```

- `approval`: `auto` (por defecto en Linux) o `required` (por defecto en Windows): la máquina queda *pendiente* y se crea al aprobarla en el panel. Al aprobar se vuelve a validar contra la política vigente y las cuotas.
- `allow_in_plan_mode`: si `false`, los agentes solo pueden crear máquinas cuando una persona ha aprobado su plan (modo acción).
- Con la política desactivada (`enabled: false`, por defecto) los agentes no ven nada.

3. **Imagen del agente**: la orden `tvm` va en la imagen (`npm run sandbox:build` la copia desde `bin/tvm.mjs`; el contexto de construcción es ahora la raíz del proyecto, filtrado por `.dockerignore`).

## 3. Comprobarlo antes de dar acceso a los agentes

```bash
npm run proxmox:check -- <proyecto>                 # solo lectura: conexión, token, pool, permisos, plantillas, red
npm run proxmox:check -- <proyecto> --create-test   # además crea una máquina de prueba, ejecuta un comando dentro y la destruye
```

Comprueba: conexión y token (con la huella fijada), nodo, pool, permisos en el pool, `VM.Clone` en cada plantilla, permiso en el almacenamiento, que cada plantilla exista y esté marcada como plantilla, que exista el bridge, y avisa si el token tiene permisos globales. Con `--create-test` recorre el mismo camino que un agente (clonar, configurar la red, arrancar, esperar al agente invitado, ejecutar, destruir).

## 4. Lo que ve el agente

El agente recibe en su prompt las plantillas, los límites y sus máquinas actuales, y usa:

```
tvm templates                                   plantillas y límites
tvm create debian-12 --name lab --cores 2 --memory 2048 --ttl 4 --purpose "probar el instalador"
tvm exec lab -- apt-get install -y nginx        (Linux: sh -c · Windows: PowerShell)
tvm exec lab --script prueba.sh
tvm put lab /tmp/app.conf ./app.conf   ·   tvm get lab /var/log/syslog ./syslog
tvm snapshot lab base   ·   tvm rollback lab base
tvm stop|start lab   ·   tvm extend lab 4   ·   tvm destroy lab
```

`tvm exec` devuelve el código de salida del comando; los errores de política salen con código 4 (denegado) o 3 (cuota). La salida se recorta a 64 KB y se tapan los valores de las credenciales que la ejecución conoce.

## 5. Límites y riesgos conocidos (leer)

- **`tvm put` admite hasta 40 KB por fichero**: la API de Proxmox limita `file-write` (60 KiB en el esquema, unos 40-45 KB en la práctica según la comunidad). Para algo mayor, el agente lo trocea y lo une con `tvm exec`.

- **El aislamiento de red de las máquinas lo da Proxmox, no Teamit.** Configura el bridge/VLAN y el cortafuegos como si la máquina fuese hostil.
- **Un agente con `tvm exec` ejecuta código arbitrario dentro de la máquina**, que es justo su función. No metas en la plantilla nada que no quieras exponer y no pases credenciales por la línea de comandos (se registran, aunque tapadas si el vault las conoce).
- **Modo plan y herramientas**: para que un agente en modo "solo lectura" pueda usar `tvm` se arranca Claude Code con `--permission-mode default` y `--allowedTools "Bash(tvm:*),Read,Grep,Glob"` (en `-p`, lo no permitido se deniega) y el contenedor sigue montando el proyecto de solo lectura. Es el punto que más conviene **verificar con tu versión de Claude Code**; si no funciona, usa `allow_in_plan_mode: false` y deja las máquinas para los planes aprobados.
- Las máquinas **caducan** y se destruyen; las **instantáneas** se borran con la máquina. Un fallo del barrendero (Proxmox caído) se reintenta cada minuto; si algo quedara huérfano, está en el pool `teamit` y etiquetado.
- Proxmox 8 y 9 difieren en algunos privilegios y mensajes. Esto está probado contra un Proxmox simulado fiel a la API, no contra un servidor real: **`npm run proxmox:check --create-test` es la prueba que cuenta en tu instalación.**
