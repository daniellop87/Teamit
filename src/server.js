import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunError, runTicket } from './runner.js';
import { createReview, getReview, listReviews, reportMarkdown, runReview } from './review/engine.js';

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

function sendText(res, status, body, type) {
  res.writeHead(status, { 'content-type': type });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2_000_000) throw new HttpError(413, 'Cuerpo demasiado grande');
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
    return { ...ticket, comments, runs };
  }

  async function api(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // sin "api"
    const [resource, id, sub] = parts;

    if (req.method === 'GET' && resource === 'agents' && !id) {
      return send(res, 200, db.prepare('SELECT * FROM agents ORDER BY created_at, id').all());
    }

    if (resource === 'tickets') {
      if (!id && req.method === 'GET') {
        return send(
          res,
          200,
          db.prepare('SELECT * FROM tickets ORDER BY created_at DESC').all(),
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
        const now = Date.now();
        const tid = randomUUID();
        db.prepare(
          `INSERT INTO tickets (id, title, description, status, priority, assignee_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(tid, title, description, assignee ? 'todo' : 'backlog', priority, assignee, now, now);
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

    if (resource === 'reviews') {
      if (!id && req.method === 'GET') return send(res, 200, listReviews(db));
      if (!id && req.method === 'POST') {
        const reviewId = createReview(db, await readJson(req));
        runReview(db, runtime, reviewId).catch((err) => console.error(err));
        return send(res, 202, getReview(db, reviewId));
      }
      if (id && !sub && req.method === 'GET') {
        const review = getReview(db, id);
        if (!review) throw new HttpError(404, 'Evaluacion no encontrada');
        return send(res, 200, review);
      }
      if (id && sub === 'report.md' && req.method === 'GET') {
        const review = getReview(db, id);
        if (!review) throw new HttpError(404, 'Evaluacion no encontrada');
        return sendText(res, 200, reportMarkdown(review), 'text/markdown; charset=utf-8');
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
      const status = err instanceof HttpError || err instanceof RunError ? err.status : 500;
      if (status === 500) console.error(err);
      send(res, status, { error: status === 500 ? 'Error interno' : err.message });
    }
  });
}
