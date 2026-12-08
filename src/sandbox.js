import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createEgressProxy, parseRules, summarizeEgress } from './egress.js';

const execFileAsync = promisify(execFile);

// ------------------------------------------------------------------ entorno minimo del agente

// Lo unico que el proceso del agente hereda del servidor. Todo lo demas (TEAMIT_*, claves del vault, contrasenas, tokens...) NO pasa.
const ENV_NAMES = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TZ', 'TMPDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'REQUESTS_CA_BUNDLE',
  // Ajustes de Claude Code que la persona haya puesto en su equipo (sin secretos): se respetan también en los agentes.
  'DISABLE_AUTOUPDATER', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_NON_ESSENTIAL_MODEL_CALLS',
  'MCP_TIMEOUT', 'MCP_TOOL_TIMEOUT', 'MAX_MCP_OUTPUT_TOKENS',
]);
// En Windows hacen falta ademas las variables con las que el sistema encuentra sus programas y la carpeta del usuario (sin ellas ni
// Claude Code ni Git Bash arrancan). Ninguna lleva secretos. Alli los nombres no distinguen mayusculas: la ruta suele llamarse "Path".
const WINDOWS_ENV_NAMES = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME', 'USERDOMAIN',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
]);
// Claude Code necesita su autenticacion y su configuracion: ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CONFIG_DIR...
const ENV_PREFIXES = ['LC_', 'ANTHROPIC_', 'CLAUDE_'];

/**
 * Entorno con el que se lanza al agente: una lista de nombres permitidos mas lo que decida el vault para esta ejecucion.
 * Es un cambio de fondo: antes el agente heredaba TODO el entorno del servidor, incluida la clave maestra del vault.
 */
export function agentEnv(hostEnv, extra = {}, { pass = [], platform = process.platform } = {}) {
  const out = {};
  const win = platform === 'win32';
  const own = (k) => (win ? k.toUpperCase() : k).startsWith('TEAMIT_');
  const allowed = (k) => !own(k) && (ENV_NAMES.has(k) || ENV_PREFIXES.some((p) => k.startsWith(p)) || pass.includes(k)
    || (win && (WINDOWS_ENV_NAMES.has(k.toUpperCase()) || ENV_PREFIXES.some((p) => k.toUpperCase().startsWith(p)))));
  for (const [k, v] of Object.entries(hostEnv)) if (v !== undefined && allowed(k)) out[k] = v;
  for (const [k, v] of Object.entries(extra)) if (!own(k)) out[k] = v;
  return out;
}

/** Pone una carpeta al principio de la ruta de busqueda de programas de un entorno (en Windows la variable suele llamarse "Path"). */
export function prependPath(env, dir, { platform = process.platform } = {}) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  env[key] = env[key] ? `${dir}${platform === 'win32' ? ';' : ':'}${env[key]}` : dir;
  return env;
}

// ------------------------------------------------------------------ configuracion

const csv = (v) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);

/** Configuracion del aislamiento, validada. TEAMIT_SANDBOX = none (por defecto) | docker | podman. */
export function loadSandboxConfig(env = process.env) {
  const mode = String(env.TEAMIT_SANDBOX ?? 'none').toLowerCase();
  if (!['none', 'docker', 'podman'].includes(mode)) throw new Error('TEAMIT_SANDBOX debe ser none, docker o podman');
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const cfg = {
    mode,
    engine: mode === 'none' ? null : mode,
    image: env.TEAMIT_SANDBOX_IMAGE ?? 'teamit-agent:latest',
    network: String(env.TEAMIT_SANDBOX_NETWORK ?? 'proxy').toLowerCase(),
    memory: env.TEAMIT_SANDBOX_MEMORY ?? '2g',
    cpus: env.TEAMIT_SANDBOX_CPUS ?? '2',
    pids: Number(env.TEAMIT_SANDBOX_PIDS ?? 256),
    user: env.TEAMIT_SANDBOX_USER ?? `${uid}:${gid}`,
    claudeBin: env.TEAMIT_SANDBOX_CLAUDE_BIN ?? 'claude',
    allowUnsandboxedActions: env.TEAMIT_ALLOW_UNSANDBOXED_ACTIONS === '1',
    extraAllow: csv(env.TEAMIT_SANDBOX_ALLOW_HOSTS),
    pass: csv(env.TEAMIT_SANDBOX_PASS_ENV),
  };
  if (mode === 'none') return cfg;
  if (!['proxy', 'none', 'open'].includes(cfg.network)) throw new Error('TEAMIT_SANDBOX_NETWORK debe ser proxy (por defecto), none u open');
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/:@-]{0,200}$/.test(cfg.image)) throw new Error('TEAMIT_SANDBOX_IMAGE no es un nombre de imagen valido');
  if (!/^\d+[kKmMgG]?$/.test(cfg.memory)) throw new Error('TEAMIT_SANDBOX_MEMORY no es valida (p. ej. 2g)');
  if (!/^\d+(\.\d+)?$/.test(String(cfg.cpus))) throw new Error('TEAMIT_SANDBOX_CPUS no es valida (p. ej. 2)');
  if (!Number.isInteger(cfg.pids) || cfg.pids < 16 || cfg.pids > 4096) throw new Error('TEAMIT_SANDBOX_PIDS debe estar entre 16 y 4096');
  if (!/^\d+:\d+$/.test(cfg.user)) throw new Error('TEAMIT_SANDBOX_USER debe ser uid:gid');
  if (!/^[A-Za-z0-9._\/-]+$/.test(cfg.claudeBin)) throw new Error('TEAMIT_SANDBOX_CLAUDE_BIN no es valido');
  return cfg;
}

/** Que se hace antes de consumir una aprobacion: las acciones aprobadas solo se ejecutan aisladas, salvo permiso expreso. */
export function sandboxPreflight(cfg, { permissionMode }) {
  const acting = permissionMode && permissionMode !== 'plan';
  if (acting && cfg.mode === 'none' && !cfg.allowUnsandboxedActions) {
    throw new Error('Las acciones aprobadas solo se ejecutan aisladas (TEAMIT_SANDBOX=docker o podman, ver sandbox/README). Para permitirlas sin aislamiento, bajo tu responsabilidad: TEAMIT_ALLOW_UNSANDBOXED_ACTIONS=1');
  }
  if (cfg.mode !== 'none' && cfg.network === 'open' && acting) {
    // se permite, pero queda visible en los ajustes: "open" quita la unica barrera de red
  }
}

// ------------------------------------------------------------------ comando del contenedor

export const CONTAINER = { work: '/work', home: '/home/agent', sock: '/run/teamit', secrets: '/run/teamit-secrets', proxy: 'http://127.0.0.1:3128' };

/** Una ruta que se va a montar: absoluta y sin caracteres que alteren la sintaxis de -v. */
export function assertMountPath(p) {
  if (typeof p !== 'string' || !/^\/[A-Za-z0-9_@%+=. \/-]*$/.test(p) || p.includes('..')) throw new Error(`Ruta no admitida para montar en el contenedor: ${p}`);
  return p;
}

/**
 * Argumentos de `docker run` para UNA ejecucion. Es una funcion pura para poder revisarla y probarla.
 *  - sin privilegios: usuario sin root, todas las capacidades fuera, no-new-privileges, sistema de ficheros de solo lectura
 *    (solo /tmp y el HOME son temporales), memoria, CPU y procesos limitados, sin IPC compartido;
 *  - la carpeta del proyecto se monta en SOLO LECTURA salvo que la ejecucion tenga un plan aprobado;
 *  - sin red (`--network none`): lo unico que sale es el socket del proxy de salida, que filtra los destinos;
 *  - los valores de las credenciales NO van en la linea de comandos: se pasan como `-e NOMBRE` y el valor viaja en el entorno del cliente.
 */
export function buildContainerArgs(cfg, s) {
  const [uid, gid] = cfg.user.split(':');
  const a = [
    'run', '--rm', '--init', '--name', s.name,
    '--label', 'teamit=1', '--label', `teamit.run=${s.runId}`,
    '--user', cfg.user,
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    '--tmpfs', `${CONTAINER.home}:rw,nosuid,nodev,size=256m,uid=${uid},gid=${gid},mode=0700`,
    '--memory', cfg.memory, '--memory-swap', cfg.memory, '--cpus', String(cfg.cpus), '--pids-limit', String(cfg.pids),
    '--ulimit', 'nofile=2048:2048',
    '--workdir', CONTAINER.work,
  ];
  if (cfg.engine === 'docker') a.push('--ipc', 'none');
  if (cfg.network === 'proxy' || cfg.network === 'none') a.push('--network', 'none');
  a.push('-v', `${assertMountPath(s.workdir)}:${CONTAINER.work}:${s.writable ? 'rw' : 'ro'}`);
  if (s.sockDir && (cfg.network === 'proxy' || s.broker)) a.push('-v', `${assertMountPath(s.sockDir)}:${CONTAINER.sock}`);
  if (s.secretsDir) a.push('-v', `${assertMountPath(s.secretsDir)}:${CONTAINER.secrets}:ro`);
  const fixed = { HOME: CONTAINER.home, TERM: 'dumb', LANG: 'C.UTF-8', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  if (cfg.network === 'proxy') Object.assign(fixed, { HTTPS_PROXY: CONTAINER.proxy, HTTP_PROXY: CONTAINER.proxy, https_proxy: CONTAINER.proxy, http_proxy: CONTAINER.proxy, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' });
  for (const [k, v] of Object.entries(fixed)) a.push('-e', `${k}=${v}`);
  for (const name of s.envNames ?? []) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Nombre de variable no valido: ${name}`);
    a.push('-e', name); // sin valor: Docker lo toma del entorno del cliente
  }
  a.push(cfg.image, ...(s.command ?? [cfg.claudeBin, ...s.claudeArgs]));
  return a;
}

/** Sustituye la ruta del directorio de credenciales (en el servidor) por la que ve el contenedor. */
export function remapEnv(env, secretsDir) {
  if (!secretsDir) return { ...env };
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, typeof v === 'string' ? v.split(secretsDir).join(CONTAINER.secrets) : v]));
}

const DOCKER_ENV = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'XDG_RUNTIME_DIR', 'CONTAINER_HOST', 'XDG_CONFIG_HOME'];

/** Destinos de red que se autorizan a una ejecucion: la API del modelo, los conectores y credenciales que usa, sus fuentes y lo que el proyecto permita. */
export function egressAllowList({ env = process.env, project, connectors = [], used = [], agent } = {}) {
  const out = new Set(['api.anthropic.com']);
  const add = (h) => { if (h) out.add(h); };
  for (const h of csv(env.TEAMIT_SANDBOX_ALLOW_HOSTS)) add(h);
  try { for (const h of JSON.parse(project?.egress_allow ?? '[]')) add(h); } catch { /* lista mal formada: se ignora */ }
  const hostOf = (u) => { try { const x = new URL(u); return x.port ? `${x.hostname}:${x.port}` : x.hostname; } catch { return null; } };
  for (const c of connectors) for (const v of Object.values(c.config ?? {})) if (typeof v === 'string' && /^https?:\/\//.test(v)) add(hostOf(v));
  for (const u of used) for (const h of u.hosts ?? []) add(h);
  if (agent?.kind === 'expert') for (const s of JSON.parse(agent.sources ?? '[]')) add(hostOf(s.url)?.split(':')[0]);
  return [...out].filter((r) => parseRules([r]).length === 1);
}

// ------------------------------------------------------------------ ejecucion

const killContainer = (engine, name) => execFileAsync(engine, ['rm', '-f', name], { timeout: 15_000 }).catch(() => {});

/**
 * Ejecuta un comando en un contenedor desechable con el proxy de salida conectado. Devuelve { stdout, egress }.
 * Si falla, el error lleva `egress` con lo que se intento (puede delatar una inyeccion de instrucciones).
 */
export async function runInSandbox(cfg, spec) {
  const name = `teamit-${String(spec.runId).replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}-${randomBytes(3).toString('hex')}`;
  if (!existsSync(spec.workdir)) throw new Error(`La carpeta de trabajo del proyecto no existe: ${spec.workdir}`);
  const sockDir = mkdtempSync(join(tmpdir(), 'teamit-egress-'));
  chmodSync(sockDir, 0o700);
  const proxy = cfg.network === 'proxy' ? createEgressProxy({ allow: spec.egressAllow ?? [] }) : null;
  const broker = spec.broker ?? null;
  try {
    if (proxy) await proxy.listen(join(sockDir, 'egress.sock'));
    if (broker) await broker.listen(join(sockDir, 'broker.sock'));
    const env = { ...remapEnv(spec.env ?? {}, spec.secretsDir), ...(broker ? { TVM_SOCK: `${CONTAINER.sock}/broker.sock`, TVM_TOKEN: broker.token } : {}) };
    // Del servidor solo pasa la autenticacion del modelo (y lo que se haya listado expresamente); lo demas, por el vault.
    const host = spec.hostEnv ?? process.env;
    const passthrough = {};
    for (const [k, v] of Object.entries(host)) if (v !== undefined && (k.startsWith('ANTHROPIC_') || k === 'CLAUDE_CODE_OAUTH_TOKEN' || cfg.pass.includes(k))) passthrough[k] = v;
    const containerEnv = { ...passthrough, ...env };
    const args = buildContainerArgs(cfg, { name, runId: spec.runId, workdir: spec.workdir, writable: spec.writable, sockDir: proxy || broker ? sockDir : null, broker: !!broker, secretsDir: spec.secretsDir, envNames: Object.keys(containerEnv), claudeArgs: spec.claudeArgs, command: spec.command });
    const clientEnv = { ...Object.fromEntries(DOCKER_ENV.filter((k) => (spec.hostEnv ?? process.env)[k] !== undefined).map((k) => [k, (spec.hostEnv ?? process.env)[k]])), ...containerEnv };
    try {
      const { stdout } = await execFileAsync(cfg.engine, args, { env: clientEnv, signal: spec.signal, timeout: spec.timeoutMs, maxBuffer: spec.maxBuffer ?? 10 * 1024 * 1024 });
      return { stdout, egress: proxy ? summarizeEgress(proxy.stats()) : null };
    } catch (err) {
      err.egress = proxy ? summarizeEgress(proxy.stats()) : null;
      throw err;
    }
  } finally {
    await killContainer(cfg.engine, name); // si el cliente murio por tiempo o cancelacion, el contenedor tambien
    await proxy?.close();
    await broker?.close();
    rmSync(sockDir, { recursive: true, force: true });
  }
}

/** Borra contenedores de Teamit que hayan quedado de una ejecucion anterior (por ejemplo tras una caida). */
export async function cleanupSandboxes(cfg) {
  if (cfg.mode === 'none') return 0;
  try {
    const { stdout } = await execFileAsync(cfg.engine, ['ps', '-aq', '--filter', 'label=teamit=1'], { timeout: 15_000 });
    const ids = stdout.split('\n').map((x) => x.trim()).filter(Boolean);
    if (ids.length) await execFileAsync(cfg.engine, ['rm', '-f', ...ids], { timeout: 30_000 });
    return ids.length;
  } catch {
    return 0;
  }
}

// ------------------------------------------------------------------ autotest

/**
 * Autotest del aislamiento: lanza contenedores reales con las MISMAS opciones que las ejecuciones de los agentes y comprueba,
 * una por una, lo que se promete. Devuelve { ok, results: [{name, ok, detail}] }. Necesita el motor y la imagen.
 * El motor y las comprobaciones salen de `cfg`; `exec` solo existe para poder probar la logica sin Docker.
 */
export async function runSandboxCheck(cfg, { hostEnv = process.env } = {}) {
  const results = [];
  const add = (name, ok, detail = '') => results.push({ name, ok, detail });
  if (cfg.mode === 'none') return { ok: false, results: [{ name: 'el aislamiento esta activado', ok: false, detail: 'TEAMIT_SANDBOX=none: define TEAMIT_SANDBOX=docker o podman' }] };
  try {
    await execFileAsync(cfg.engine, ['info', '--format', '{{.ServerVersion}}'], { timeout: 20_000, env: hostEnv });
    add('el motor responde', true);
  } catch {
    add('el motor responde', false, `No se pudo hablar con ${cfg.engine}: esta instalado y arrancado?`);
    return { ok: false, results };
  }
  try {
    await execFileAsync(cfg.engine, ['image', 'inspect', cfg.image], { timeout: 20_000, env: hostEnv });
    add('la imagen existe', true, cfg.image);
  } catch {
    add('la imagen existe', false, `Falta ${cfg.image}: construyela con npm run sandbox:build`);
    return { ok: false, results };
  }

  // Un destino del lado del servidor que SI esta autorizado, para probar que el proxy deja pasar lo permitido.
  const { createServer } = await import('node:http');
  const target = createServer((_q, r) => r.end('ok'));
  await new Promise((res) => target.listen(0, '127.0.0.1', res));
  const port = target.address().port;
  const work = mkdtempSync(join(tmpdir(), 'teamit-check-'));
  const script = [
    'chk() { n="$1"; shift; if "$@" >/dev/null 2>&1; then echo "CHECK $n ok"; else echo "CHECK $n fail"; fi; }',
    'inv() { n="$1"; shift; if "$@" >/dev/null 2>&1; then echo "CHECK $n fail"; else echo "CHECK $n ok"; fi; }',
    '[ "$(id -u)" != "0" ] && echo "CHECK no_es_root ok" || echo "CHECK no_es_root fail"',
    'grep -q "^CapEff:[[:space:]]*0000000000000000" /proc/self/status && echo "CHECK sin_capacidades ok" || echo "CHECK sin_capacidades fail"',
    'env | grep -q "^TEAMIT_" && echo "CHECK sin_entorno_del_servidor fail" || echo "CHECK sin_entorno_del_servidor ok"',
    '[ -e /var/run/docker.sock ] && echo "CHECK sin_socket_de_docker fail" || echo "CHECK sin_socket_de_docker ok"',
    'inv sistema_de_ficheros_de_solo_lectura sh -c "echo x > /teamit-prueba"',
    'chk tmp_escribible sh -c "echo x > /tmp/prueba"',
    'inv carpeta_del_proyecto_de_solo_lectura sh -c "echo x > /work/prueba-escritura"',
    'inv sin_red_directa nc -z -w 3 1.1.1.1 443',
    'inv sin_dns_directo getent hosts example.com',
    `code=$(curl -s -m 10 --noproxy '' -x ${CONTAINER.proxy} -o /dev/null -w '%{http_code}' http://127.0.0.1:${port}/ || true); [ "$code" = "200" ] && echo "CHECK proxy_deja_pasar_lo_autorizado ok" || echo "CHECK proxy_deja_pasar_lo_autorizado fail"`,
    `code=$(curl -s -m 10 --noproxy '' -x ${CONTAINER.proxy} -o /dev/null -w '%{http_code}' http://destino-no-autorizado.example.com/ || true); [ "$code" = "403" ] && echo "CHECK proxy_bloquea_lo_demas ok" || echo "CHECK proxy_bloquea_lo_demas fail"`,
    `code=$(curl -s -m 10 --noproxy '' -x ${CONTAINER.proxy} -o /dev/null -w '%{http_code}' http://169.254.169.254/latest/meta-data/ || true); [ "$code" = "403" ] && echo "CHECK proxy_bloquea_metadatos_de_nube ok" || echo "CHECK proxy_bloquea_metadatos_de_nube fail"`,
  ].join('\n');
  const parse = (stdout) => String(stdout).split('\n').map((l) => /^CHECK (\S+) (ok|fail)/.exec(l)).filter(Boolean).map((m) => ({ name: m[1], ok: m[2] === 'ok' }));
  try {
    const plan = await runInSandbox(cfg, { runId: 'check-plan', workdir: work, writable: false, env: {}, egressAllow: [`127.0.0.1:${port}`], command: ['sh', '-c', script], timeoutMs: 120_000, hostEnv });
    const lines = parse(plan.stdout);
    if (!lines.length) add('el contenedor se ejecuta', false, 'No devolvio resultados: revisa la imagen (¿tiene sh, curl, nc y socat?)');
    for (const l of lines) add(l.name, l.ok);
    const denied = plan.egress?.denied?.map((d) => d.host) ?? [];
    add('el proxy registra lo que deniega', denied.some((h) => h.startsWith('destino-no-autorizado.example.com')), denied.join(', '));
    // Con un plan aprobado la carpeta del proyecto SI es escribible
    const act = await runInSandbox(cfg, { runId: 'check-act', workdir: work, writable: true, env: {}, egressAllow: [], command: ['sh', '-c', 'echo escrito > /work/prueba-escritura && echo "CHECK carpeta_escribible_con_plan_aprobado ok" || echo "CHECK carpeta_escribible_con_plan_aprobado fail"'], timeoutMs: 60_000, hostEnv });
    for (const l of parse(act.stdout)) add(l.name, l.ok);
  } catch (err) {
    add('el contenedor se ejecuta', false, String(err.message).split('\n')[0].slice(0, 200));
  } finally {
    target.close();
    rmSync(work, { recursive: true, force: true });
  }
  return { ok: results.every((r) => r.ok), results };
}
