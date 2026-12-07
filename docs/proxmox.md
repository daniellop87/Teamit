# Laboratorio: máquinas de prueba con Proxmox

Los agentes pueden crear y usar máquinas **Linux o Windows** en tu Proxmox cuando las necesitan (probar un instalador, reproducir un fallo, levantar un servicio de prueba, validar un script en Windows…), y tú puedes pedirles que **validen una hipótesis** con una prueba real. Esta guía explica cómo funciona, cómo conectarlo y cómo comprobarlo.

## Cómo funciona

```
Agente  ──tvm──►  canal local  ──►  Intermediario de Teamit  ──►  Proxmox (API + agente invitado QEMU)
sin credenciales   token por ejecución   aplica la política, cuotas, aprobación y registra todo
```

- El agente **nunca tiene el token de Proxmox**. Ejecuta `tvm create|exec|put|get|snapshot|destroy…`; la orden habla con un canal que solo existe durante esa ejecución, protegido por un token de esa ejecución. En Linux es un socket local; en Windows, una tubería con nombre (`\\.\pipe\teamit-…`). Con los agentes en contenedor, `tvm` va en la imagen; sin contenedor (la aplicación de Windows), Teamit la pone en la ruta del agente.
- El **proyecto** de la ejecución lo fija Teamit, no el agente: un agente solo ve y toca las máquinas de **su** proyecto.
- Lo que el agente puede pedir lo marca la **política del proyecto** (la fija un administrador): plantillas permitidas, tamaño máximo, red, cuotas, caducidad y si hace falta aprobación.
- Las máquinas se crean **clonando plantillas** dentro de un **pool** de Proxmox y se etiquetan `teamit`. Teamit solo destruye máquinas de su inventario que además estén en ese pool.
- Los comandos se ejecutan con el **agente invitado de QEMU** (no hace falta SSH ni abrir puertos). En Windows se usa PowerShell.
- Todo queda registrado: cada máquina (quién, para qué, cuándo), cada comando (con las credenciales tapadas), cada aprobación y cada uso del token en el registro del vault.
- Las máquinas **caducan** (8 h por defecto, 48 h como máximo) y un barrendero las destruye solas; también limpia creaciones a medias.

## Qué decide cada cosa

| Decisión | Quién |
| --- | --- |
| Conectar Proxmox, activar el laboratorio en un proyecto, plantillas, cuotas, red, caducidad | Administrador |
| Aprobar la creación de una máquina cuya plantilla lo exige (Windows por defecto) | Administrador o responsable del proyecto |
| Pedir que se valide una hipótesis | Cualquier miembro del proyecto |
| Pedir, usar, parar, ampliar y destruir máquinas dentro de la política | El agente (el responsable también puede ampliar y destruir desde el panel) |

## 1. Conectarlo con el asistente

En el panel, abre el proyecto → **Laboratorio** → *Conectar con Proxmox*. Son cuatro pasos y solo hay que hacerlos una vez; cada uno se pliega cuando está hecho.

### Paso 1: preparar Proxmox

Teamit entra con un token que solo puede tocar un pool de pruebas. Si no lo tienes, pulsa **Generar el guion**: indica el nombre del pool y, si los sabes, los números de las plantillas, el almacenamiento y la red. Copia el guion a la consola del servidor Proxmox y ejecútalo como root.

Qué hace el guion (es corto y se puede leer entero):

- Crea el pool, el usuario `teamit@pve` (sin contraseña: solo se usa su token) y el rol `TeamitLab` con los permisos de la tabla de más abajo.
- Crea el token `teamit@pve!agentes` con separación de privilegios.
- Da permisos **solo** sobre el pool, las plantillas, el almacenamiento y la red indicados. Nunca sobre `/`.
- Al terminar enseña la dirección, el id del token, su secreto (una sola vez) y la huella del certificado.

Se puede repetir sin miedo: no crea un segundo token ni cambia lo que ya está. No crea redes ni plantillas, y no toca tus máquinas.

**No se ha ejecutado contra un Proxmox real** durante el desarrollo (sí contra un `pveum` simulado): léelo antes de lanzarlo. Si prefieres hacerlo a mano, la sección 2 dice qué crear.

### Paso 2: conectar

1. Escribe la dirección (`https://192.168.1.10:8006`; vale pegarla del navegador) y pulsa **Ver certificado**. Teamit se asoma al servidor **sin enviar ninguna credencial** y enseña la huella del certificado.
2. Si el certificado es propio (lo normal en Proxmox), compara la huella con la del servidor: tu nodo → *Sistema* → *Certificados* → `pve-ssl.pem`, o la que enseñó el guion. Si no coincide, no sigas. Al marcar que coincide, Teamit la deja **fijada**: si un día cambia, la conexión se corta en lugar de fiarse.
3. Escribe el id del token (`teamit@pve!agentes`) y su secreto, y pulsa **Conectar y guardar**. Teamit prueba el token y guarda la conexión cifrada en el vault (tipo `proxmox`, de uso interno: nunca se entrega a los agentes).

La comprobación del certificado no se puede desactivar desde el asistente. Volver a conectar sustituye la conexión guardada entera.

### Paso 3: dónde viven las máquinas

Teamit pregunta a Proxmox qué hay y te deja elegir: nodo, pool, red, VLAN, almacenamiento y plantillas, con su sistema y si su creación pide aprobación (Windows, por defecto sí). Avisa cuando:

- La red elegida es **la principal del servidor** (la que tiene puerta de enlace): las máquinas de prueba estarían en tu red real.
- Una plantilla **no tiene el agente invitado** activado: no se podría ejecutar nada dentro.
- El token **puede más de lo necesario** (permisos sobre todo el servidor).
- El token no ve pools, redes o plantillas (y por qué).

Al guardar, el laboratorio queda activado en el proyecto con cuotas prudentes (3 máquinas, 8 CPU, 16 GB, 8 horas de vida). Se cambian en *Avanzado*.

### Paso 4: comprobar que funciona

- **Comprobar permisos**: solo mira. Conexión y token, nodo, pool, permisos en el pool, permiso para clonar cada plantilla, que cada plantilla lo sea, que exista la red, y que el token no tenga permisos globales.
- **Prueba completa**: recorre el mismo camino que un agente. Crea una máquina, espera al agente invitado, ejecuta una orden dentro, hace una instantánea, vuelve atrás y la destruye. Si algo falla dice en qué paso, y la máquina a medias se destruye igualmente. Tarda unos minutos.

Lo mismo por línea de comandos:

```bash
npm run proxmox:check -- <proyecto>                 # solo lectura
npm run proxmox:check -- <proyecto> --create-test   # además crea, usa y destruye una máquina
```

## 2. Preparar Proxmox a mano

### 2.1 Pool, red aislada y usuario

1. **Pool** (Datacenter → Permisos → Pools): crea uno, p. ej. `teamit`. Todas las máquinas de los agentes vivirán ahí.
2. **Red aislada**: crea un bridge o una zona SDN/VLAN **sin acceso a tu red de producción** (p. ej. `vmbr9` o VLAN 50), con el cortafuegos de Proxmox o de tu router bloqueando tus redes internas. **Teamit no puede garantizar este aislamiento: lo da Proxmox.** Una máquina de prueba con acceso a tu red interna es un puente hacia ella. Si las pruebas van a instalar paquetes, esa red necesita salida a Internet (NAT) y DHCP, pero no acceso a lo tuyo.
3. **Usuario y token**: crea un usuario (p. ej. `teamit@pve`) y, en Datacenter → Permisos → Tokens de API, un token `agentes` **con «Separación de privilegios» activada**. Guarda el secreto: solo se muestra una vez.

### 2.2 Permisos (mínimos)

Con separación de privilegios, un token solo puede lo que pueden **a la vez** su usuario y él. Por eso los permisos se dan **a los dos** (usuario y token), y **solo en estas rutas**:

| Ruta | Rol o privilegios |
| --- | --- |
| `/pool/teamit` | `VM.Allocate`, `VM.Audit`, `VM.Config.CPU`, `VM.Config.Memory`, `VM.Config.Network`, `VM.Config.Options`, `VM.PowerMgmt`, `VM.Snapshot`, `Pool.Audit`, y el del agente invitado: `VM.GuestAgent.Unrestricted` (Proxmox 9) o `VM.Monitor` (Proxmox 8). El guion los agrupa en el rol `TeamitLab`. |
| `/vms/<número de cada plantilla>` | `PVETemplateUser` (`VM.Clone`, `VM.Audit`) |
| `/storage/<almacenamiento>` | `PVEDatastoreUser` (`Datastore.AllocateSpace`, `Datastore.Audit`) |
| `/sdn/zones/localnetwork/<red>` (Proxmox 8 o posterior), o tu zona SDN | `PVESDNUser` (`SDN.Use`) |

Los nombres exactos de privilegios cambian entre versiones: **Comprobar permisos** te dice cuáles faltan. **No des permisos sobre `/`**: el comprobador avisa si el token los tiene. Si el token no puede listar las redes del nodo (depende de la versión y de sus permisos), el asistente lo dice y el nombre de la red se escribe a mano.

### 2.3 Plantillas

Cada plantilla es una máquina convertida en plantilla (clic derecho → *Convertir en plantilla*) con:

- **Agente invitado de QEMU instalado y activo**, y la opción *Agente QEMU* habilitada en la máquina. Sin él, Teamit no puede ejecutar comandos ni conocer la IP (el creador espera a que responda y falla con un mensaje claro).
- **Linux**: cloud-init (opcional) o un usuario preparado; `qemu-guest-agent` (`apt install qemu-guest-agent && systemctl enable --now qemu-guest-agent`).
- **Windows**: instala los controladores VirtIO y el *QEMU Guest Agent* (del ISO de virtio-win), deja el servicio en automático y la red con DHCP. Con **Sysprep** si vas a clonar muchas.
- Sin credenciales, claves ni datos tuyos dentro: se clona tal cual.
- Pon discos **delgados** y tamaño razonable: cada clon es una copia completa.

Una receta habitual para una plantilla Debian 12 desde la imagen oficial para nube, en la consola de Proxmox. Es **orientativa: este proyecto no la ha ejecutado**; ajusta el almacenamiento (`local-lvm`) y la red (`vmbr9`) a los tuyos:

```sh
apt-get install -y libguestfs-tools
wget https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2
virt-customize -a debian-12-genericcloud-amd64.qcow2 --install qemu-guest-agent --truncate /etc/machine-id
qm create 9000 --name debian-12 --ostype l26 --memory 2048 --cores 2 --agent enabled=1 \
  --scsihw virtio-scsi-single --net0 virtio,bridge=vmbr9 --serial0 socket --vga serial0
qm set 9000 --scsi0 local-lvm:0,import-from=$PWD/debian-12-genericcloud-amd64.qcow2,discard=on
qm set 9000 --ide2 local-lvm:cloudinit --boot order=scsi0 --ipconfig0 ip=dhcp
qm template 9000
```

## 3. La política completa (avanzado)

El asistente escribe la política por ti. Para afinar cuotas, caducidad o límites por plantilla, edítala en *Laboratorio → Avanzado* (o `PUT /api/projects/:id/vm-policy`):

```json
{
  "enabled": true,
  "connection": "proxmox",
  "node": "pve1",
  "pool": "teamit",
  "bridge": "vmbr9",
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

- `connection`: nombre de la credencial del vault de tipo `proxmox`. Sus parámetros son `url`, `token_id`, `fingerprint` (huella SHA-256 con `:`) y `node`; su campo secreto, `secret`. El asistente la crea; también se puede crear a mano en *Credenciales*. `insecure_tls` (solo a mano y solo para pruebas) desactiva la comprobación del certificado.
- `approval`: `auto` (por defecto en Linux) o `required` (por defecto en Windows): la máquina queda *pendiente* y se crea al aprobarla en el panel. Al aprobar se vuelve a validar contra la política vigente y las cuotas.
- `allow_in_plan_mode`: si `false`, los agentes solo pueden crear máquinas cuando una persona ha aprobado su plan (modo acción).
- Con la política desactivada (`enabled: false`, por defecto) los agentes no ven nada.

Con los agentes en contenedor (Linux), la orden `tvm` va en la imagen: `npm run sandbox:build` la copia desde `bin/tvm.mjs`.

## 4. Validar hipótesis

En **Laboratorio → Validar una hipótesis** escribes lo que crees que pasa, opcionalmente qué esperas ver si es cierto, y eliges quién lo prueba (por defecto, el administrador de sistemas). Teamit crea un ticket «Validar: …» con el método, y el agente se pone a trabajar.

El agente tiene que responder con cuatro líneas, y sin ellas el informe no cuenta:

```
HIPÓTESIS: nginx 1.24 arranca con nuestra configuración actual
PRUEBA: debian-12 limpia, apt install nginx, copiar la configuración y nginx -t
EVIDENCIA: `nginx -t` devuelve código 1: unknown directive "spdy" en web.conf:12
CONCLUSIÓN: REFUTADA — la directiva spdy ya no existe en 1.24
```

- La conclusión es **CONFIRMADA**, **REFUTADA** o **NO CONCLUYENTE**, y aparece junto a la hipótesis con el motivo y la evidencia. Si el agente repite la prueba, vale la última.
- El método obliga a: decir **antes de probar** qué resultado la confirmaría y cuál la refutaría, usar la máquina mínima necesaria con instantáneas para poder repetir, guardar la evidencia literal (la orden, su código de salida y la salida relevante), destruir lo creado y no dar por probado lo que no se ha ejecutado. Si no se pudo probar (falta una plantilla, la política lo deniega, la máquina no arranca), la conclusión es «no concluyente» con el motivo.
- Desde el chat, el IT Manager sabe que el proyecto tiene laboratorio y propone tickets de validación cuando le preguntas si algo funcionará.
- Todo lo que hizo el agente (máquinas, órdenes, salidas) queda en el ticket y en el historial de cada máquina.

Teamit lee la conclusión que escribe el agente; **no comprueba por su cuenta que la evidencia sea cierta**. El historial de órdenes de la máquina (botón *Historial*) sí es lo que de verdad se ejecutó: es donde mirar si una conclusión te sorprende.

## 5. Lo que ve el agente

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

## 6. Límites y riesgos conocidos (leer)

- **Probado contra un Proxmox simulado, no contra uno real.** El simulador sigue la API de Proxmox 8, pero Proxmox 8 y 9 difieren en algunos privilegios y mensajes. **La prueba completa del paso 4 es la que cuenta en tu instalación**; el guion de preparación del paso 1 tampoco se ha ejecutado en un servidor real.
- **El aislamiento de red de las máquinas lo da Proxmox, no Teamit.** Configura el bridge/VLAN y el cortafuegos como si la máquina fuese hostil.
- **Un agente con `tvm exec` ejecuta código arbitrario dentro de la máquina**, que es justo su función. No metas en la plantilla nada que no quieras exponer y no pases credenciales por la línea de comandos (se registran, aunque tapadas si el vault las conoce).
- **En Windows los agentes corren sin contenedor.** El canal con el intermediario (la tubería con nombre) está protegido por el token de la ejecución, no por permisos del sistema: otro programa del mismo equipo que conociera ese token podría usarlo mientras dura la ejecución.
- **`tvm put` admite hasta 40 KB por fichero**: la API de Proxmox limita `file-write` (60 KiB en el esquema, unos 40-45 KB en la práctica según la comunidad). Para algo mayor, el agente lo trocea y lo une con `tvm exec`.
- **Modo plan y herramientas**: para que un agente en modo «solo lectura» pueda usar `tvm` se arranca Claude Code con `--permission-mode default` y `--allowedTools "Bash(tvm:*),Read,Grep,Glob"` (en `-p`, lo no permitido se deniega); en contenedor, el proyecto sigue montado de solo lectura. Es el punto que más conviene **verificar con tu versión de Claude Code**; si no funciona, usa `allow_in_plan_mode: false` y deja las máquinas para los planes aprobados.
- Las máquinas **caducan** y se destruyen; las **instantáneas** se borran con la máquina. Un fallo del barrendero (Proxmox caído) se reintenta cada minuto; si algo quedara huérfano, está en el pool `teamit` y etiquetado.
