import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Cliente mínimo del protocolo de DevTools (Chrome DevTools Protocol) sin dependencias: arranca Edge o Chrome sin
 * ventana y habla con él por una tubería (--remote-debugging-pipe), así que no abre ningún puerto en el equipo.
 * Mensajes JSON terminados en \0: los escribimos en el descriptor 3 del navegador y los leemos del 4.
 */

export class CdpError extends Error {}

// Lo mínimo para que el navegador no salga a Internet por su cuenta (actualizaciones, sincronización, telemetría...).
const QUIET = [
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
  '--disable-sync', '--disable-default-apps', '--disable-extensions', '--disable-domain-reliability', '--disable-client-side-phishing-detection',
  '--disable-breakpad', '--metrics-recording-only', '--no-pings', '--disable-quic', '--mute-audio', '--disable-notifications',
  '--disable-features=Translate,OptimizationHints,MediaRouter,AutofillServerCommunication,CertificateTransparencyComponentUpdater,InterestFeedContentSuggestions,msEdgeShopping,EdgeCollections,msUndersideButton',
  '--password-store=basic', '--use-mock-keychain', '--window-size=1280,900',
];

/**
 * Arranca el navegador. `proxy` = 'http://127.0.0.1:PUERTO': todo (también la propia máquina) sale por ese proxy,
 * y el navegador no resuelve nombres por su cuenta (nada de DNS directo).
 */
export async function launchBrowser({ executable, profile, proxy = null, headless = true, timeoutMs = 30_000, env = process.env }) {
  mkdirSync(profile, { recursive: true });
  // Un cierre brusco anterior deja el perfil «en uso»: con el bloqueo puesto, el navegador nuevo se iría al viejo.
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) rmSync(join(profile, f), { force: true });
  const args = [
    ...(headless ? ['--headless=new'] : []), '--remote-debugging-pipe', `--user-data-dir=${profile}`, ...QUIET,
    ...(proxy ? [`--proxy-server=${proxy}`, '--proxy-bypass-list=<-loopback>', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'] : []),
    'about:blank',
  ];
  const child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true, env });
  const conn = new CdpConnection(child);
  try {
    await conn.ready(timeoutMs);
  } catch (err) {
    conn.kill();
    throw err;
  }
  return conn;
}

export class CdpConnection {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.buffer = Buffer.alloc(0);
    this.stderr = '';
    this.dead = null;
    this.writer = child.stdio[3];
    this.reader = child.stdio[4];
    this.writer.on('error', () => {});
    this.reader.on('data', (d) => this.onData(d));
    child.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-3000); });
    child.on('error', (err) => this.fail(new CdpError(`No se pudo arrancar el navegador: ${err.message}`)));
    child.on('exit', (code) => this.fail(new CdpError(`El navegador se cerró (${code ?? 'señal'})`)));
  }

  async ready(timeoutMs) {
    // La primera respuesta dice que la tubería funciona.
    await this.send('Browser.getVersion', {}, null, timeoutMs).catch((err) => {
      throw new CdpError(`El navegador no respondió: ${err.message}${this.stderr ? ` (${this.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300)})` : ''}`);
    });
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    let i;
    while ((i = this.buffer.indexOf(0)) >= 0) {
      const raw = this.buffer.subarray(0, i).toString('utf8');
      this.buffer = this.buffer.subarray(i + 1);
      let msg;
      try { msg = JSON.parse(raw); } catch { continue; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new CdpError(`${p.method}: ${msg.error.message ?? 'error'}`));
        else p.resolve(msg.result ?? {});
      } else if (msg.method) {
        for (const fn of [...this.listeners]) { try { fn(msg); } catch { /* un oyente roto no para a los demás */ } }
      }
    }
    if (this.buffer.length > 64 * 1024 * 1024) this.fail(new CdpError('El navegador devolvió un mensaje demasiado grande'));
  }

  send(method, params = {}, sessionId = null, timeoutMs = 30_000) {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new CdpError(`${method}: el navegador no respondió a tiempo`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.writer.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  /** Escucha eventos. Devuelve la función para dejar de escuchar. */
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Espera un evento que cumpla `match`; resuelve con él o con null si pasa el tiempo. */
  waitFor(match, timeoutMs) {
    return new Promise((resolve) => {
      const off = this.on((m) => { if (match(m)) { off(); clearTimeout(t); resolve(m); } });
      const t = setTimeout(() => { off(); resolve(null); }, timeoutMs);
    });
  }

  fail(err) {
    if (this.dead) return;
    this.dead = err;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }

  kill() {
    const c = this.child;
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    // En Windows el navegador lanza varios procesos: se cierra el árbol entero.
    if (process.platform === 'win32' && c.pid) spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true });
    else c.kill('SIGKILL');
  }

  async close() {
    if (!this.dead) await this.send('Browser.close', {}, null, 5000).catch(() => {});
    await new Promise((r) => { if (this.child.exitCode !== null || this.child.signalCode !== null) r(); else { this.child.once('exit', r); setTimeout(r, 4000); } });
    this.kill();
    this.fail(new CdpError('Navegador cerrado'));
  }
}
