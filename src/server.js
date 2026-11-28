import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunError, runTicket } from './runner.js';
import { ConnectorError, availableConnectors, publicConnector, validateConnector } from './connectors.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATUSES = ['backlog', 'todo', 'in_progress', 'review', 'done', 'blocked'];
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(data);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, 'Cuerpo demasiado grande');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'JSON no valido');
  }
}

function requireText(value, field, max) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${field} es obligatorio`);
  if (value.length > max) throw new HttpError(400, `${field} supera ${max} caracteres`);
  return value.trim();
}

/** Crea el servidor HTTP (API + panel). No lo arranca: lo hace quien lo llama. */
export function createApp({ db, runtime }) {
  const agentExists = (id) => !!db.prepare('SELECT 1 AS x FROM agents WHERE id = ?').get(id);

  function ticketWithDetail(id) {
    const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
    if (!ticket) throw new HttpError(404, 'Ticket no encontrado');
    const comments = db
      .prepare('SELECT * FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at')
      .all(id);
    const runs = db.prepare('SELECT * FROM runs WHERE ticket_id = ? ORDER BY started_at DESC').all(id);
    const subtickets = db
      .prepare('SELECT id, title, status, priority, assignee_id FROM tickets WHERE parent_id = ? ORDER BY created_at')
      .all(id);
    return { ...ticket, comments, runs, subtickets };
  }

  async function api(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // sin "api"
    const [resource, id, sub] = parts;

    if (req.method === 'GET' && resource === 'agents' && !id) {
      return send(res, 200, db.prepare('SELECT * FROM agents ORDER BY created_at, id').all());
    }

    if (resource === 'projects') {
      const project = (pid) => {
        const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
        if (!p) throw new HttpError(404, 'Proyecto no encontrado');
        return p;
      };
      const fields = (body, current) => {
        const out = {};
        if (!current || 'name' in body) out.name = requireText(body.name, 'name', 100);
        if ('description' in body) out.description = String(body.description ?? '').slice(0, 5000);
        if ('workdir' in body) {
          const w = body.workdir;
          if (w !== null && (typeof w !== 'string' || !/^[\w.-]+(\/[\w.-]+)*$/.test(w) || w.split('/').includes('..'))) {
            throw new HttpError(400, 'workdir debe ser una ruta relativa sin ".."');
          }
          out.workdir = w;
        }
        return out;
      };
      if (!id && req.method === 'GET') {
        return send(res, 200, db.prepare('SELECT * FROM projects ORDER BY created_at, id').all());
      }
      if (!id && req.method === 'POST') {
        const f = fields(await readJson(req), null);
        const pid = randomUUID();
        db.prepare('INSERT INTO projects (id, name, description, workdir, created_at) VALUES (?, ?, ?, ?, ?)').run(
          pid, f.name, f.description ?? '', f.workdir ?? null, Date.now(),
        );
        return send(res, 201, project(pid));
      }
      if (id && !sub && req.method === 'GET') return send(res, 200, project(id));
      if (id && !sub && req.method === 'PATCH') {
        const cur = project(id);
        const f = fields(await readJson(req), cur);
        const keys = Object.keys(f);
        if (!keys.length) throw new HttpError(400, 'Nada que actualizar');
        db.prepare(`UPDATE projects SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(
          ...keys.map((k) => f[k]), id,
        );
        return send(res, 200, project(id));
      }
      // Conectores efectivos del proyecto: compartidos + propios.
      if (id && sub === 'connectors' && req.method === 'GET') {
        project(id);
        return send(res, 200, availableConnectors(db, id));
      }
    }

    if (resource === 'connectors') {
      const connector = (cid) => {
        const c = db.prepare('SELECT * FROM connectors WHERE id = ?').get(cid);
        if (!c) throw new HttpError(404, 'Conector no encontrado');
        return c;
      };
      if (!id && req.method === 'GET') {
        const pid = url.searchParams.get('project_id');
        const rows = db.prepare('SELECT * FROM connectors ORDER BY scope DESC, name').all();
        return send(res, 200, rows.filter((c) => !pid || c.scope === 'shared' || c.project_id === pid).map(publicConnector));
      }
      if (!id && req.method === 'POST') {
        const f = validateConnector(db, await readJson(req));
        const cid = randomUUID();
        db.prepare(
          `INSERT INTO connectors (id, name, type, scope, project_id, config, secret_env, enabled, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(cid, f.name, f.type, f.scope, f.project_id, f.config ?? '{}', f.secret_env ?? null, f.enabled ?? 1, Date.now());
        return send(res, 201, publicConnector(connector(cid)));
      }
      if (id && req.method === 'GET') return send(res, 200, publicConnector(connector(id)));
      if (id && req.method === 'PATCH') {
        const cur = connector(id);
        const f = validateConnector(db, await readJson(req), cur);
        const keys = Object.keys(f);
        if (!keys.length) throw new HttpError(400, 'Nada que actualizar');
        db.prepare(`UPDATE connectors SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(
          ...keys.map((k) => f[k]), id,
        );
        return send(res, 200, publicConnector(connector(id)));
      }
      if (id && req.method === 'DELETE') {
        connector(id);
        db.prepare('DELETE FROM connectors WHERE id = ?').run(id);
        return send(res, 200, { deleted: id });
      }
    }

    if (resource === 'tickets') {
      if (!id && req.method === 'GET') {
        const pid = url.searchParams.get('project_id');
        return send(
          res,
          200,
          pid
            ? db.prepare('SELECT * FROM tickets WHERE project_id = ? ORDER BY created_at DESC').all(pid)
            : db.prepare('SELECT * FROM tickets ORDER BY created_at DESC').all(),
        );
      }
      if (!id && req.method === 'POST') {
        const body = await readJson(req);
        const title = requireText(body.title, 'title', 200);
        const description = body.description == null ? '' : String(body.description).slice(0, 20000);
        const priority = body.priority ?? 'medium';
        if (!PRIORITIES.includes(priority)) throw new HttpError(400, 'priority no valida');
        const assignee = body.assignee_id ?? null;
        if (assignee !== null && !agentExists(assignee)) throw new HttpError(400, 'assignee_id no existe');
        const projectId = body.project_id ?? 'general';
        if (!db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(projectId)) {
          throw new HttpError(400, 'project_id no existe');
        }
        const now = Date.now();
        const tid = randomUUID();
        db.prepare(
          `INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(tid, title, description, assignee ? 'todo' : 'backlog', priority, assignee, projectId, now, now);
        return send(res, 201, ticketWithDetail(tid));
      }
      if (id && !sub && req.method === 'GET') return send(res, 200, ticketWithDetail(id));
      if (id && !sub && req.method === 'PATCH') {
        ticketWithDetail(id);
        const body = await readJson(req);
        const sets = [];
        const values = [];
        if ('title' in body) {
          sets.push('title = ?');
          values.push(requireText(body.title, 'title', 200));
        }
        if ('description' in body) {
          sets.push('description = ?');
          values.push(String(body.description ?? '').slice(0, 20000));
        }
        if ('status' in body) {
          if (!STATUSES.includes(body.status)) throw new HttpError(400, 'status no valido');
          sets.push('status = ?');
          values.push(body.status);
        }
        if ('priority' in body) {
          if (!PRIORITIES.includes(body.priority)) throw new HttpError(400, 'priority no valida');
          sets.push('priority = ?');
          values.push(body.priority);
        }
        if ('assignee_id' in body) {
          if (body.assignee_id !== null && !agentExists(body.assignee_id)) {
            throw new HttpError(400, 'assignee_id no existe');
          }
          sets.push('assignee_id = ?');
          values.push(body.assignee_id);
        }
        if ('project_id' in body) {
          if (!db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(body.project_id)) {
            throw new HttpError(400, 'project_id no existe');
          }
          sets.push('project_id = ?');
          values.push(body.project_id);
        }
        if (!sets.length) throw new HttpError(400, 'Nada que actualizar');
        sets.push('updated_at = ?');
        values.push(Date.now(), id);
        db.prepare(`UPDATE tickets SET ${sets.join(', ')} WHERE id = ?`).run(...values);
        return send(res, 200, ticketWithDetail(id));
      }
      if (id && sub === 'comments' && req.method === 'POST') {
        ticketWithDetail(id);
        const body = await readJson(req);
        const text = requireText(body.body, 'body', 20000);
        const author = body.author && agentExists(body.author) ? body.author : 'humano';
        db.prepare(
          'INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(randomUUID(), id, author, text, Date.now());
        return send(res, 201, ticketWithDetail(id));
      }
      if (id && sub === 'run' && req.method === 'POST') {
        const result = await runTicket(db, runtime, id);
        return send(res, 200, { ...result, ticket: ticketWithDetail(id) });
      }
    }

    throw new HttpError(404, 'Ruta no encontrada');
  }

  async function staticFile(req, res, url) {
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = normalize(join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR)) throw new HttpError(403, 'Prohibido');
    try {
      const data = await readFile(file);
      const ext = file.slice(file.lastIndexOf('.'));
      res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
      res.end(data);
    } catch {
      throw new HttpError(404, 'No encontrado');
    }
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (req.method !== 'GET') throw new HttpError(405, 'Metodo no permitido');
      return await staticFile(req, res, url);
    } catch (err) {
      const status = err instanceof HttpError || err instanceof RunError || err instanceof ConnectorError ? err.status : 500;
      if (status === 500) console.error(err);
      send(res, status, { error: status === 500 ? 'Error interno' : err.message });
    }
  });
}
