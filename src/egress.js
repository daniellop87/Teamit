import { createServer, request as httpRequest } from 'node:http';
import { connect as netConnect, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { chmodSync, rmSync } from 'node:fs';
import { isBlockedHost } from './netsafe.js';

/**
 * Proxy de salida para los agentes aislados. El contenedor no tiene red (`--network none`): lo unico que puede hacer es hablar
 * con este proxy a traves de un socket de Unix, y el proxy solo deja pasar los destinos autorizados para esa ejecucion.
 * Cada conexion, permitida o denegada, queda contada para auditarla.
 *
 * Reglas de la lista: `host` (puertos 443 y 80), `host:puerto` (solo ese), `*.dominio.com` (subdominios, no el propio dominio).
 * Defensas: se resuelve el nombre UNA vez y se conecta a esa direccion (sin reresolver: nada de DNS rebinding); nunca se llega a
 * metadatos de nube ni direcciones link-local; la direccion de loopback solo si esta escrita tal cual en la lista.
 */

const DEFAULT_PORTS = [443, 80];
const norm = (h) => String(h).toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');

export function parseRules(list) {
  const rules = [];
  for (const raw of list) {
    const text = String(raw).trim().toLowerCase();
    if (!text) continue;
    let host = text;
    let port = null;
    let m;
    if ((m = /^\[([0-9a-f:.]+)\]:(\d{1,5})$/.exec(text))) { host = m[1]; port = Number(m[2]); } // [::1]:8443
    else if ((text.match(/:/g) ?? []).length === 1 && (m = /^(.+):(\d{1,5})$/.exec(text))) { host = m[1]; port = Number(m[2]); } // host:puerto
    host = norm(host); // una direccion IPv6 sin corchetes se toma entera, sin puerto
    if (!host || /[\s/]/.test(host) || (port !== null && (port < 1 || port > 65535))) continue;
    if (host.includes('*') && !/^\*\.[a-z0-9.-]+$/.test(host)) continue;
    rules.push({ host, port });
  }
  return rules;
}

export function matchRule(rules, host, port) {
  const h = norm(host);
  for (const r of rules) {
    const okPort = r.port === null ? DEFAULT_PORTS.includes(port) : r.port === port;
    if (!okPort) continue;
    if (r.host === h) return r;
    if (r.host.startsWith('*.') && h.endsWith(r.host.slice(1)) && h.length > r.host.length - 1) return r;
  }
  return null;
}

const isLoopbackAddr = (a) => a === '::1' || a === '::' || a === '0.0.0.0' || /^127\./.test(a);

export function createEgressProxy({ allow = [], maxConnections = 64, idleMs = 120_000, maxBytes = 200 * 1024 * 1024, lookupFn = lookup } = {}) {
  const rules = parseRules(allow);
  const stats = { allowed: {}, denied: {}, total_bytes: 0 };
  const sockets = new Set();
  let open = 0;
  let sockPath = null;

  const bump = (key, f) => { stats.allowed[key] ??= { conns: 0, bytes_up: 0, bytes_down: 0 }; f(stats.allowed[key]); };
  const deny = (host, port, why) => {
    const key = `${norm(host)}:${port}`;
    if (Object.keys(stats.denied).length < 50 || key in stats.denied) stats.denied[key] = (stats.denied[key] ?? 0) + 1;
    return why;
  };

  /** Decide si se puede conectar y a que direccion. Devuelve { addr } o { why }. */
  async function authorize(host, port) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { why: 'puerto no valido' };
    const rule = matchRule(rules, host, port);
    if (!rule) return { why: 'destino no autorizado' };
    let addr = norm(host);
    if (!isIP(addr)) {
      try { addr = (await lookupFn(addr)).address; } catch { return { why: 'no se pudo resolver' }; }
    }
    if (isBlockedHost(addr)) return { why: 'direccion no permitida' };
    // el loopback solo si la regla es esa misma direccion escrita tal cual (p. ej. un servicio local autorizado a proposito)
    if (isLoopbackAddr(addr) && !(isIP(norm(host)) && rule.host === norm(host))) return { why: 'direccion de loopback no permitida' };
    return { addr };
  }

  const server = createServer(async (req, res) => {
    // Peticion HTTP normal a traves del proxy (http://host/ruta)
    let target;
    try { target = new URL(req.url); } catch { res.writeHead(400).end('proxy: peticion no valida'); return; }
    const port = Number(target.port || 80);
    if (target.protocol !== 'http:') { res.writeHead(400).end('proxy: solo http (para https usa CONNECT)'); return; }
    if (open >= maxConnections) { res.writeHead(429).end('proxy: demasiadas conexiones'); return; }
    const a = await authorize(target.hostname, port);
    if (!a.addr) { deny(target.hostname, port); res.writeHead(403, { 'content-type': 'text/plain' }).end(`proxy: ${a.why}`); return; }
    const key = `${norm(target.hostname)}:${port}`;
    bump(key, (s) => { s.conns += 1; });
    open += 1;
    const headers = { ...req.headers, host: target.host };
    for (const h of ['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive']) delete headers[h];
    const up = httpRequest({ host: a.addr, port, method: req.method, path: target.pathname + target.search, headers, timeout: idleMs }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.on('data', (c) => { bump(key, (s) => { s.bytes_down += c.length; }); stats.total_bytes += c.length; if (stats.total_bytes > maxBytes) up.destroy(); });
      r.pipe(res);
    });
    req.on('data', (c) => { bump(key, (s) => { s.bytes_up += c.length; }); stats.total_bytes += c.length; });
    up.on('timeout', () => up.destroy());
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    res.on('close', () => { open -= 1; });
    req.pipe(up);
  });

  // HTTPS y cualquier protocolo sobre TCP (p. ej. SSH con ProxyCommand): CONNECT host:puerto
  server.on('connect', async (req, client, head) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    const m = /^(.+):(\d{1,5})$/.exec(req.url ?? '');
    if (!m) { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    const host = m[1];
    const port = Number(m[2]);
    if (open >= maxConnections) { client.end('HTTP/1.1 429 Too Many Requests\r\n\r\n'); return; }
    const a = await authorize(host, port);
    if (!a.addr) { deny(host, port); client.end(`HTTP/1.1 403 Forbidden\r\nx-teamit-egress: ${a.why}\r\n\r\n`); return; }
    const key = `${norm(host)}:${port}`;
    bump(key, (s) => { s.conns += 1; });
    open += 1;
    const up = netConnect({ host: a.addr, port });
    sockets.add(up);
    let closed = false;
    const done = () => { if (!closed) { closed = true; open -= 1; sockets.delete(up); up.destroy(); client.destroy(); } };
    up.setTimeout(idleMs, done);
    client.setTimeout(idleMs, done);
    up.on('error', () => { if (!closed && !client.writableEnded) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); done(); });
    up.on('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      client.on('data', (c) => { bump(key, (s) => { s.bytes_up += c.length; }); stats.total_bytes += c.length; if (stats.total_bytes > maxBytes) done(); });
      up.on('data', (c) => { bump(key, (s) => { s.bytes_down += c.length; }); stats.total_bytes += c.length; if (stats.total_bytes > maxBytes) done(); });
      client.pipe(up);
      up.pipe(client);
    });
    up.on('close', done);
    client.on('close', done);
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  server.on('clientError', (_e, s) => { try { s.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ya cerrado */ } });

  return {
    /** Escucha en un socket de Unix (ruta) o, para pruebas, en { port, host }. */
    listen(target, { mode = 0o600 } = {}) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        if (typeof target === 'string') {
          sockPath = target;
          server.listen(target, () => { try { chmodSync(target, mode); } catch { /* sin permisos */ } resolve(target); });
        } else server.listen(target.port ?? 0, target.host ?? '127.0.0.1', () => resolve(server.address()));
      });
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
      if (sockPath) rmSync(sockPath, { force: true });
    },
    stats: () => ({ allowed: { ...stats.allowed }, denied: { ...stats.denied }, total_bytes: stats.total_bytes }),
    rules: () => rules,
  };
}

/** Resumen corto para guardar con la ejecucion. */
export function summarizeEgress(s) {
  const allowed = Object.entries(s.allowed).map(([host, v]) => ({ host, ...v }));
  const denied = Object.entries(s.denied).map(([host, n]) => ({ host, attempts: n }));
  return { allowed: allowed.slice(0, 30), denied: denied.slice(0, 30), total_bytes: s.total_bytes };
}
