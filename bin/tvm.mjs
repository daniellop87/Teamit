#!/usr/bin/env node
// tvm: cliente de las maquinas virtuales de Teamit para agentes. Habla con el intermediario por un socket local; no tiene (ni necesita)
// credenciales de Proxmox. Variables: TVM_SOCK (socket), TVM_TOKEN (token de esta ejecucion).
import { readFileSync } from 'node:fs';
import { request } from 'node:http';

const [, , cmd, ...rest] = process.argv;
const sock = process.env.TVM_SOCK;
const token = process.env.TVM_TOKEN;

const HELP = `tvm — maquinas virtuales para este proyecto (Linux/Windows) a traves de Teamit

  tvm templates                              plantillas y limites disponibles
  tvm list                                   maquinas del proyecto
  tvm create <plantilla> [--name N] [--cores C] [--memory MB] [--ttl HORAS] [--purpose "texto"]
  tvm show <maquina>                         estado y ultimos comandos
  tvm exec <maquina> [--timeout S] -- <comando>     (Linux: sh -c; Windows: PowerShell)
  tvm exec <maquina> [--timeout S] --script FICHERO ejecuta el contenido de un fichero local
  tvm put <maquina> <ruta-en-la-maquina> <fichero-local>     (texto)
  tvm get <maquina> <ruta-en-la-maquina> [fichero-local]
  tvm snapshot <maquina> <nombre> | tvm rollback <maquina> <nombre>
  tvm start|stop <maquina> | tvm extend <maquina> <horas> | tvm destroy <maquina>

La salida es JSON (exec muestra stdout/stderr tal cual y devuelve el codigo de salida del comando).`;

function die(msg, code = 1) { process.stderr.write(`tvm: ${msg}\n`); process.exit(code); }

function call(method, path, body) {
  if (!sock || !token) die('no hay maquinas disponibles en esta ejecucion (el proyecto no las tiene activadas)');
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = request({ socketPath: sock, method, path, headers: { authorization: `Bearer ${token}`, ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* no JSON */ }
        if (res.statusCode >= 400) reject(Object.assign(new Error(json?.error ?? `error ${res.statusCode}`), { status: res.statusCode, code: json?.code }));
        else resolve(json);
      });
    });
    req.on('error', (e) => reject(new Error(`No se pudo hablar con el intermediario (${e.code ?? e.message})`)));
    if (payload) req.write(payload);
    req.end();
  });
}

function parse(args, valued = []) {
  const flags = {}; const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { pos.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (!valued.includes(k)) die(`opcion desconocida: ${a}`);
      if (i + 1 >= args.length) die(`falta el valor de ${a}`);
      flags[k] = args[++i];
    } else pos.push(a);
  }
  return { flags, pos };
}
const num = (v, n) => { if (v === undefined) return undefined; const x = Number(v); if (!Number.isFinite(x)) die(`${n} debe ser un numero`); return x; };
const out = (o) => process.stdout.write(`${JSON.stringify(o, null, 2)}\n`);
const enc = encodeURIComponent;

try {
  switch (cmd) {
    case 'templates': out(await call('GET', '/v1/templates')); break;
    case 'list': out(await call('GET', '/v1/vms')); break;
    case 'create': {
      const { flags, pos } = parse(rest, ['name', 'cores', 'memory', 'ttl', 'purpose']);
      if (!pos[0]) die('uso: tvm create <plantilla> [opciones]');
      out(await call('POST', '/v1/vms', { template: pos[0], name: flags.name, cores: num(flags.cores, 'cores'), memory_mb: num(flags.memory, 'memory'), ttl_hours: num(flags.ttl, 'ttl'), purpose: flags.purpose }));
      break;
    }
    case 'show': { const { pos } = parse(rest); if (!pos[0]) die('uso: tvm show <maquina>'); out(await call('GET', `/v1/vms/${enc(pos[0])}`)); break; }
    case 'exec': {
      const { flags, pos } = parse(rest, ['timeout', 'script']);
      const [vm, ...cmdParts] = pos;
      if (!vm) die('uso: tvm exec <maquina> -- <comando>');
      const command = flags.script ? readFileSync(flags.script, 'utf8') : cmdParts.join(' ');
      if (!command.trim()) die('falta el comando (despues de --)');
      const r = await call('POST', `/v1/vms/${enc(vm)}/exec`, { command, timeout: num(flags.timeout, 'timeout') });
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      if (r.truncated) process.stderr.write('tvm: salida recortada\n');
      process.exit(Number.isInteger(r.exit_code) ? Math.min(r.exit_code, 255) : 1);
      break;
    }
    case 'put': {
      const { pos } = parse(rest);
      if (pos.length < 3) die('uso: tvm put <maquina> <ruta-en-la-maquina> <fichero-local>');
      out(await call('PUT', `/v1/vms/${enc(pos[0])}/file`, { path: pos[1], content: readFileSync(pos[2], 'utf8') }));
      break;
    }
    case 'get': {
      const { pos } = parse(rest);
      if (pos.length < 2) die('uso: tvm get <maquina> <ruta-en-la-maquina> [fichero-local]');
      const r = await call('GET', `/v1/vms/${enc(pos[0])}/file?path=${enc(pos[1])}`);
      if (pos[2]) { (await import('node:fs')).writeFileSync(pos[2], r.content); out({ path: pos[1], saved_to: pos[2], truncated: r.truncated }); } else process.stdout.write(r.content);
      break;
    }
    case 'snapshot': case 'rollback': { const { pos } = parse(rest); if (pos.length < 2) die(`uso: tvm ${cmd} <maquina> <nombre>`); out(await call('POST', `/v1/vms/${enc(pos[0])}/${cmd}`, { name: pos[1] })); break; }
    case 'start': case 'stop': { const { pos } = parse(rest); if (!pos[0]) die(`uso: tvm ${cmd} <maquina>`); out(await call('POST', `/v1/vms/${enc(pos[0])}/${cmd}`, {})); break; }
    case 'extend': { const { pos } = parse(rest); if (pos.length < 2) die('uso: tvm extend <maquina> <horas>'); out(await call('POST', `/v1/vms/${enc(pos[0])}/extend`, { hours: num(pos[1], 'horas') })); break; }
    case 'destroy': { const { pos } = parse(rest); if (!pos[0]) die('uso: tvm destroy <maquina>'); out(await call('DELETE', `/v1/vms/${enc(pos[0])}`)); break; }
    case 'help': case '--help': case undefined: process.stdout.write(`${HELP}\n`); break;
    default: die(`orden desconocida: ${cmd}\n${HELP}`);
  }
} catch (err) {
  die(`${err.message}${err.code ? ` [${err.code}]` : ''}`, err.status === 429 ? 3 : err.status === 403 ? 4 : 1);
}
