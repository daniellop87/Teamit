import { onEvent } from './events.js';
import { assertSafeUrl } from './netsafe.js';

export const DEFAULT_NOTIFY_EVENTS = [
  'approval_requested', 'run_orphaned', 'budget_blocked', 'audit_completed', 'finding_created', 'sla_breached', 'run_failed', 'job_failed', 'login_failed',
  'secret_requested', 'secret_expired', 'secret_expiring', 'secret_stale', 'egress_denied', 'vm_requested', 'vm_failed',
  'watch_item_urgent', 'watch_item_reminder',
];

// Texto que acaba en un chat compartido: sin saltos de linea, sin menciones masivas ni marcado de enlaces.
const clean = (t, max = 160) => String(t ?? '').replace(/\s+/g, ' ').replace(/[<>]/g, '').replace(/@/g, '@​').trim().slice(0, max);

/**
 * Avisos por webhook (el JSON lleva `text` y `content`, asi que sirve para Slack, Teams, Mattermost y Discord).
 * Solo se envian los eventos elegidos y nunca planes, comentarios, secretos ni contrasenas: titulos, proyectos y motivos breves.
 * Limite de ritmo (30 por 10 min, el exceso se resume), sin repetir el mismo aviso en 5 min, sin seguir redirecciones.
 */
export function createNotifier(db, { url, events = DEFAULT_NOTIFY_EVENTS, publicUrl = '', fetchImpl = globalThis.fetch, max = 30, windowMs = 600_000 }) {
  const target = assertSafeUrl(url);
  const wanted = new Set(events);
  const state = { sent: 0, dropped: 0, last_error: null, last_sent_at: null };
  const recent = new Map(); // texto -> instante (dedupe)
  let stamps = [];
  const failures = new Map(); // intentos de acceso fallidos por usuario

  const row = (sql, ...a) => { try { return db.prepare(sql).get(...a) ?? null; } catch { return null; } };
  const ticketInfo = (id) => row('SELECT t.title, p.name AS project FROM tickets t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?', id);
  const projectName = (id) => row('SELECT name FROM projects WHERE id = ?', id)?.name ?? id;

  /** Convierte un evento en un mensaje (o null si no hay que avisar). */
  function format(e) {
    switch (e.type) {
      case 'approval_requested': {
        const a = row('SELECT ticket_id FROM approvals WHERE id = ?', e.entity_id);
        const t = a && ticketInfo(a.ticket_id);
        return t && `Aprobacion pendiente en "${clean(t.project)}": "${clean(t.title)}". Un agente propone acciones y espera tu decision.`;
      }
      case 'run_orphaned': {
        const t = ticketInfo(e.detail?.ticket);
        return `Ejecucion interrumpida por un reinicio${t ? `: "${clean(t.title)}" (${clean(t.project)}) queda Bloqueado` : ''}.`;
      }
      case 'budget_blocked': {
        const t = ticketInfo(e.entity_id);
        return `Presupuesto agotado: no se ejecuta${t ? ` "${clean(t.title)}" (${clean(t.project)})` : ''}. ${clean(e.detail?.reason, 100)}`;
      }
      case 'audit_completed':
        return `Auditoria completada en "${clean(projectName(e.project_id))}" (version ${Number(e.detail?.version) || 1}). El proyecto ya puede trabajar.`;
      case 'finding_created': {
        const f = row('SELECT title, severity, area FROM audit_findings WHERE id = ?', e.entity_id);
        return f && ['critical', 'high'].includes(f.severity) ? `Hallazgo ${f.severity} en "${clean(projectName(e.project_id))}" (${clean(f.area, 30)}): ${clean(f.title)}` : null;
      }
      case 'sla_breached': {
        const t = ticketInfo(e.entity_id);
        return t && `SLA vencido: "${clean(t.title)}" (${clean(t.project)}).`;
      }
      case 'run_failed': {
        const t = ticketInfo(e.entity_id);
        return t && `Fallo la ejecucion de "${clean(t.title)}" (${clean(t.project)}).`;
      }
      case 'job_failed': {
        const t = ticketInfo(e.entity_id);
        return t && `No se pudo ejecutar "${clean(t.title)}" (${clean(t.project)}): ${clean(e.detail?.error, 120)}`;
      }
      case 'login_failed': {
        // Solo cuando parece un ataque: 5 fallos seguidos para el mismo usuario en 10 minutos.
        const key = clean(e.detail?.username, 40);
        const list = [...(failures.get(key) ?? []), e.at].filter((x) => x > e.at - 600_000);
        failures.set(key, list);
        if (failures.size > 500) for (const [k, v] of failures) if (!v.some((x) => x > e.at - 600_000)) failures.delete(k);
        return list.length === 5 ? `Seguridad: 5 intentos de acceso fallidos para el usuario "${key}" en 10 minutos.` : null;
      }
      case 'egress_denied':
        return `Un agente intento conectarse a destinos NO autorizados en "${clean(projectName(e.project_id))}": ${(e.detail?.hosts ?? []).slice(0, 5).map((h) => clean(h, 60)).join(', ')}. El proxy los bloqueo; revisa el ticket por si hay instrucciones inyectadas.`;
      case 'vm_requested':
        return e.detail?.approval ? `Un agente pide una maquina ${e.detail.os === 'windows' ? 'Windows' : 'Linux'} en "${clean(projectName(e.project_id))}" (${clean(e.detail?.template, 40)}, ${Number(e.detail?.cores) || '?'} CPU, ${Number(e.detail?.memory_mb) || '?'} MB): ${clean(e.detail?.purpose, 100)}. Espera tu aprobacion.` : null;
      case 'vm_failed':
        return `No se pudo crear una maquina en "${clean(projectName(e.project_id))}": ${clean(e.detail?.error, 140)}`;
      case 'secret_requested':
        return `Un agente pide acceso a una credencial en "${clean(projectName(e.project_id))}": ${clean(e.detail?.secret, 80)}. Decide en el vault.`;
      case 'secret_expired':
        return `Credencial CADUCADA: ${clean(e.detail?.secret, 80)}. Los agentes ya no la reciben.`;
      case 'secret_expiring':
        return `Credencial a punto de caducar (menos de 7 dias): ${clean(e.detail?.secret, 80)}.`;
      case 'watch_item_urgent':
        // Los avisos son privados y salen de correos y tickets: al canal compartido solo va que hay uno, nunca su contenido.
        return `Aviso URGENTE del IT Manager (vigilancia "${clean(e.detail?.watch, 60)}"). Abre Avisos en Teamit para verlo.`;
      case 'watch_item_reminder':
        // Igual que los urgentes: al canal compartido solo va que hay un recordatorio, nunca el contenido del aviso.
        return `Recordatorio: vuelve un aviso que pospusiste (vigilancia "${clean(e.detail?.watch, 60)}"). Abre Avisos en Teamit.`;
      case 'secret_reauth':
        return `Hay que volver a iniciar sesion en la credencial ${clean(e.detail?.secret, 80)}: los agentes no la reciben hasta entonces. Hazlo en Teamit, Credenciales.`;
      case 'secret_stale':
        return `Credencial sin rotar mas de lo previsto: ${clean(e.detail?.secret, 80)}.`;
      default:
        return null;
    }
  }

  async function post(text, type) {
    try {
      const res = await fetchImpl(target.href, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, content: text, event: type }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.sent += 1;
      state.last_sent_at = Date.now();
      state.last_error = null;
      return { ok: true };
    } catch (err) {
      state.last_error = String(err.message).slice(0, 200);
      return { ok: false, error: state.last_error };
    }
  }

  function handle(e) {
    if (!wanted.has(e.type)) return;
    const body = format(e);
    if (!body) return;
    const text = `${body}${publicUrl ? ` ${publicUrl}` : ''}`;
    const now = Date.now();
    if ((recent.get(text) ?? 0) > now - 300_000) return;
    recent.set(text, now);
    if (recent.size > 200) for (const [k, t] of recent) if (t < now - 300_000) recent.delete(k);
    stamps = stamps.filter((t) => t > now - windowMs);
    if (stamps.length >= max) { state.dropped += 1; return; }
    stamps.push(now);
    const extra = state.dropped ? ` (+${state.dropped} avisos omitidos por exceso)` : '';
    state.dropped = 0;
    void post(text + extra, e.type);
  }

  const off = onEvent(handle);
  return {
    stop: off,
    test: () => post(`Prueba de notificaciones de Teamit: si lees esto, el canal funciona.${publicUrl ? ` ${publicUrl}` : ''}`, 'test'),
    status: () => ({ enabled: true, host: target.host, events: [...wanted], ...state }),
    handle, // expuesto para los tests
  };
}
