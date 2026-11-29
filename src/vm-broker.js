import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { createServer } from 'node:http';
import { VmError } from './vms.js';

/**
 * Intermediario de maquinas para UNA ejecucion de un agente. Escucha en un socket Unix que solo existe dentro de esa ejecucion
 * (en el contenedor se monta en /run/teamit/broker.sock) y exige el token de esa ejecucion. El contexto (proyecto, ejecucion,
 * agente, modo) lo fija Teamit, NUNCA lo elige el agente: por eso un agente solo puede tocar las maquinas de su propio proyecto.
 */
export function createBroker({ vms, ctx, token = randomBytes(24).toString('base64url'), maxBody = 6 * 1024 * 1024 }) {
  const want = Buffer.from(token);
  const authOk = (h) => {
    const m = /^Bearer (.+)$/.exec(h ?? '');
    if (!m) return false;
    const got = Buffer.from(m[1]);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  async function route(method, path, query, body) {
    const seg = path.split('/').filter(Boolean); // v1 vms <ref> <accion>
    if (seg[0] !== 'v1') throw new VmError('No encontrado', 404);
    if (seg[1] === 'templates' && method === 'GET') return vms.catalog(ctx.projectId);
    if (seg[1] !== 'vms') throw new VmError('No encontrado', 404);
    const ref = seg[2] ? decodeURIComponent(seg[2]) : null;
    const action = seg[3] ?? null;
    if (!ref) {
      if (method === 'GET') return { vms: vms.list(ctx.projectId), catalog: vms.catalog(ctx.projectId) };
      if (method === 'POST') return vms.request(ctx, body);
    } else if (!action) {
      if (method === 'GET') return vms.get(ctx.projectId, ref);
      if (method === 'DELETE') return vms.destroy(ctx, ref, { reason: 'peticion del agente' });
    } else if (method === 'POST') {
      switch (action) {
        case 'exec': return vms.exec(ctx, ref, body.command, { timeoutSec: body.timeout, input: body.input });
        case 'snapshot': return vms.snapshot(ctx, ref, body.name, body.description);
        case 'rollback': return vms.rollback(ctx, ref, body.name);
        case 'start': return vms.start(ctx, ref);
        case 'stop': return vms.stop(ctx, ref);
        case 'extend': return vms.extend(ctx, ref, body.hours);
        default: break;
      }
    } else if (action === 'file') {
      if (method === 'PUT') return vms.writeFile(ctx, ref, body.path, body.content);
      if (method === 'GET') return vms.readFile(ctx, ref, query.get('path'));
    }
    throw new VmError('No encontrado', 404);
  }

  const server = createServer(async (req, res) => {
    const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      if (!authOk(req.headers.authorization)) return send(401, { error: 'Token no valido' });
      const url = new URL(req.url, 'http://broker');
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > maxBody) return send(413, { error: 'Cuerpo demasiado grande' }); chunks.push(c); }
      let body = {};
      if (chunks.length) { try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { error: 'JSON no valido' }); } }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return send(400, { error: 'El cuerpo debe ser un objeto JSON' });
      return send(200, await route(req.method, url.pathname, url.searchParams, body));
    } catch (err) {
      const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
      // El mensaje de un error de Proxmox ya viene limpio (nunca lleva el token); un fallo interno inesperado no se detalla.
      return send(status, { error: status === 500 ? 'Error interno del intermediario' : String(err.message).slice(0, 500), code: err.code ?? null });
    }
  });
  // Una peticion puede esperar a que arranque una maquina o termine un comando: sin limite de tiempo del servidor.
  server.requestTimeout = 0; server.headersTimeout = 30_000; server.timeout = 0;

  return {
    token,
    listen: (path) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => { try { chmodSync(path, 0o600); } catch { /* el directorio ya es 0700 */ } resolve(); });
    }),
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
