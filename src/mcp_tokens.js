// Códigos de los MCP de Teamit por grupos («habilidades»…). Igual que el de Cerebro: lo crea un administrador, se guarda
// solo su huella, crear uno nuevo revoca el anterior y deja de valer si quien lo creó deja de ser administrador.
// El código en claro solo se devuelve a quien lo crea (para escribirlo en el fichero que lee el puente); nunca se registra.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { logEvent } from './events.js';

export const GROUPS = ['habilidades'];
const hash = (t) => createHash('sha256').update(String(t)).digest('hex');
const checkGroup = (g) => { if (!GROUPS.includes(g)) throw Object.assign(new Error(`Grupo desconocido: ${String(g).slice(0, 40)}`), { status: 400 }); };

/** Estado del código de un grupo (sin el código). */
export function groupTokenStatus(db, grupo) {
  checkGroup(grupo);
  const t = db.prepare('SELECT created_by, created_at, last_used_at FROM mcp_group_tokens WHERE grupo = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1').get(grupo);
  return t ? { active: true, created_by: t.created_by, created_at: t.created_at, last_used_at: t.last_used_at } : { active: false };
}

/** Crea un código nuevo para el grupo (el anterior deja de valer). Devuelve el código en claro: no lo registres. */
export function createGroupToken(db, grupo, who, { now = Date.now() } = {}) {
  checkGroup(grupo);
  const user = db.prepare('SELECT username, role, disabled FROM users WHERE username = ?').get(String(who?.user ?? ''));
  if (!user || user.role !== 'admin' || Number(user.disabled)) throw Object.assign(new Error('Solo un administrador activo puede crear el código'), { status: 403 });
  const token = `tmh_${randomBytes(32).toString('base64url')}`;
  db.prepare('UPDATE mcp_group_tokens SET revoked_at = ? WHERE grupo = ? AND revoked_at IS NULL').run(now, grupo);
  db.prepare('INSERT INTO mcp_group_tokens (id, grupo, token_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), grupo, hash(token), user.username, now);
  logEvent(db, { actor: `user:${user.username}`, type: 'mcp_token_created', entity_type: 'mcp', entity_id: grupo, detail: { via: who?.via ?? 'ui' } });
  return token;
}

export function revokeGroupToken(db, grupo, who) {
  checkGroup(grupo);
  const r = db.prepare('UPDATE mcp_group_tokens SET revoked_at = ? WHERE grupo = ? AND revoked_at IS NULL').run(Date.now(), grupo);
  if (Number(r.changes)) logEvent(db, { actor: `user:${who?.user ?? 'desconocido'}`, type: 'mcp_token_revoked', entity_type: 'mcp', entity_id: grupo, detail: {} });
  return Number(r.changes) > 0;
}

/** Comprueba un código: el administrador dueño (si sigue siéndolo y está activo) o null. */
export function checkGroupToken(db, grupo, token) {
  if (!GROUPS.includes(grupo) || typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const h = hash(token);
  const t = db.prepare('SELECT id, token_hash, created_by FROM mcp_group_tokens WHERE grupo = ? AND revoked_at IS NULL').all(grupo).find((r) => r.token_hash === h);
  if (!t) return null;
  const user = db.prepare('SELECT id, username, role, disabled FROM users WHERE username = ?').get(t.created_by);
  if (!user || user.role !== 'admin' || Number(user.disabled)) return null;
  db.prepare('UPDATE mcp_group_tokens SET last_used_at = ? WHERE id = ?').run(Date.now(), t.id);
  return user;
}

/** Huella corta de un código (para contar peticiones sin guardar el código). */
export const tokenKey = (token) => hash(token).slice(0, 16);
