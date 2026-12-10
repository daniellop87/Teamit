import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { browserMode, browserRoot, findBrowser, projectAllowList, traceDir } from './browser/policy.js';
import { autonomyOf } from './autonomy.js';

/**
 * /api/browser: lo que hicieron los agentes con el navegador (para Actividad y Auditoría) y su estado por proyecto.
 *   GET /api/browser?project_id=X          estado del navegador en el proyecto y sus últimas sesiones
 *   GET /api/browser/steps?trace=K         pasos de una sesión (una ejecución o una acción aprobada)
 *   GET /api/browser/shot/<trace>/<NNN.jpg> una captura
 * Se enciende y se apaga con PATCH /api/projects/:id { browser_enabled }.
 */

const TRACE_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SHOT_RE = /^\d{3}\.jpg$/;

const parse = (t, d) => { try { return JSON.parse(t); } catch { return d; } };
const publicStep = (s) => ({ ...s, is_write: !!s.is_write, blocked: parse(s.blocked, []), screenshot_url: s.screenshot ? `/api/browser/shot/${s.trace}/${s.screenshot}` : null });

export async function browserApi({ db, req, res, url, parts, env = process.env, h, access }) {
  const [resource, id, sub, file] = parts;
  if (resource !== 'browser') return false;
  if (req.method !== 'GET') return false;

  if (!id) {
    const pid = url.searchParams.get('project_id');
    const scope = access.sql('s.project_id');
    const sessions = db.prepare(
      `SELECT s.trace, MIN(s.run_id) AS run_id, MIN(s.action_id) AS action_id, MIN(s.project_id) AS project_id, MIN(s.agent_id) AS agent_id,
              MIN(s.created_at) AS started_at, MAX(s.created_at) AS last_at, COUNT(*) AS steps,
              SUM(CASE WHEN s.is_write = 1 AND s.status = 'ok' THEN 1 ELSE 0 END) AS writes,
              SUM(CASE WHEN s.status = 'blocked' THEN 1 ELSE 0 END) AS refused,
              SUM(CASE WHEN s.screenshot IS NOT NULL THEN 1 ELSE 0 END) AS screenshots
       FROM browser_steps s WHERE ${scope.clause} AND (? IS NULL OR s.project_id = ?)
       GROUP BY s.trace ORDER BY last_at DESC LIMIT 50`,
    ).all(...scope.args, pid, pid);
    const ticketOf = db.prepare('SELECT t.id, t.title FROM runs r JOIN tickets t ON t.id = r.ticket_id WHERE r.id = ?');
    const actionOf = db.prepare('SELECT a.title, a.source_id, a.status FROM connector_actions a WHERE a.id = ?');
    const first = db.prepare("SELECT url, title, screenshot FROM browser_steps WHERE trace = ? AND status = 'ok' AND url != '' ORDER BY seq LIMIT 1");
    const out = sessions.map((s) => {
      const t = s.run_id ? ticketOf.get(s.run_id) : null;
      const a = s.action_id ? actionOf.get(s.action_id) : null;
      const f = first.get(s.trace);
      return {
        ...s, kind: s.action_id ? 'action' : 'run',
        ticket_id: t?.id ?? a?.source_id ?? null, ticket_title: t?.title ?? null, action_title: a?.title ?? null, action_status: a?.status ?? null,
        first_url: f?.url ?? null, first_title: f?.title ?? null, cover_url: f?.screenshot ? `/api/browser/shot/${s.trace}/${f.screenshot}` : null,
      };
    });
    let project = null;
    if (pid) {
      const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
      if (!p || !access.can(pid)) throw new h.HttpError(404, 'Proyecto no encontrado');
      project = { id: p.id, enabled: !!p.browser_enabled, mode: browserMode(p), autonomy: autonomyOf(p), allow: projectAllowList(p) };
    }
    h.send(res, 200, { project, browser_found: !!findBrowser(env), sessions: out });
    return true;
  }

  if (id === 'steps') {
    const trace = url.searchParams.get('trace') ?? '';
    if (!TRACE_RE.test(trace)) throw new h.HttpError(400, 'trace no válido');
    const rows = db.prepare('SELECT * FROM browser_steps WHERE trace = ? ORDER BY seq LIMIT 300').all(trace);
    if (!rows.length || !rows.every((r) => (r.project_id ? access.can(r.project_id) : access.admin))) throw new h.HttpError(404, 'No encontrado');
    h.send(res, 200, rows.map(publicStep));
    return true;
  }

  if (id === 'shot') {
    if (!TRACE_RE.test(sub ?? '') || !SHOT_RE.test(file ?? '')) throw new h.HttpError(404, 'No encontrado');
    const row = db.prepare('SELECT project_id FROM browser_steps WHERE trace = ? AND screenshot = ? LIMIT 1').get(sub, file);
    if (!row || !(row.project_id ? access.can(row.project_id) : access.admin)) throw new h.HttpError(404, 'No encontrado');
    const path = join(traceDir(browserRoot(env), sub), file);
    if (!existsSync(path)) throw new h.HttpError(404, 'La captura ya no está en el disco');
    const data = readFileSync(path);
    // El programa de escritorio habla con Teamit en JSON: le llega la captura como data: URL.
    if (url.searchParams.get('as') === 'json') { h.send(res, 200, { data: `data:image/jpeg;base64,${data.toString('base64')}` }); return true; }
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': data.length, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
    res.end(data);
    return true;
  }
  return false;
}
