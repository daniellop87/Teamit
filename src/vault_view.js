import { describe, shortReason, statusOf, suggest, wantedLabel } from './vault/catalog.js';
import { answerActions, describeSecretRow } from './permission_requests.js';

/**
 * El vault visto desde Teamit: le pone nombre de persona a las credenciales (con el conector al que están ligadas),
 * su estado y quién las usa, y prepara las peticiones de los agentes y los inicios de sesión caducados para la Bandeja.
 * El vault no conoce la base principal; esto sí. Nada de aquí lleva valores.
 */

/** Sugerencia suficientemente clara como para ofrecer «Conceder» directamente (mismo servicio o muchas palabras en común). */
export const STRONG = 6;

export const connectorsOf = (db) => db.prepare('SELECT id, name, scope, project_id FROM connectors').all();

/** Credenciales con nombre de persona, estado de un vistazo y quién las usa. */
export function describedSecrets(db, vault, { project_id } = {}) {
  const connectors = connectorsOf(db);
  const usage = vault.usage();
  const grants = vault.grants();
  return vault.list({ project_id }).map((s) => {
    const u = usage[s.id] ?? null;
    const conn = s.connector_id ? connectors.find((c) => c.id === s.connector_id) : null;
    return {
      ...s,
      display: describe(s, { connectors }),
      status: statusOf(s, u),
      connector_name: conn?.name ?? null,
      used_by: {
        agents: [...new Set([...(u?.agents ?? []), ...grants.filter((g) => g.secret_id === s.id && g.agent_id).map((g) => g.agent_id)])],
        last_use: u?.last_use ?? null,
        last_test: u?.last_test ?? null,
      },
    };
  });
}

/** Peticiones pendientes, con todo lo que una persona necesita para decidir: quién, qué, por qué, para qué tarea y qué encaja. */
export function describedRequests(db, vault, { status = 'pending' } = {}) {
  const connectors = connectorsOf(db);
  const secrets = vault.list();
  const agent = (id) => db.prepare('SELECT id, name, title FROM agents WHERE id = ?').get(id) ?? null;
  const project = (id) => (id ? db.prepare('SELECT id, name FROM projects WHERE id = ?').get(id) ?? null : null);
  const ticket = (id) => (id ? db.prepare('SELECT id, title FROM tickets WHERE id = ?').get(id) ?? null : null);
  return vault.requests({ status }).map((q) => {
    const sugg = suggest(q, secrets, { connectors }).map((x) => {
      const s = secrets.find((y) => y.id === x.id);
      return { ...x, name: s.name, label: describe(s, { connectors }).label, type: s.type };
    });
    const label = wantedLabel(q, secrets, { connectors });
    const secret = q.secret_id ? secrets.find((x) => x.id === q.secret_id) ?? null : null;
    return {
      ...q,
      // Qué se pide exactamente y qué se puede recordar (solo lo que aún espera respuesta; el vault es de administradores).
      ...(q.status === 'pending' ? { perm: describeSecretRow(db, q, secret, { admin: true }, label) } : {}),
      agent: agent(q.agent_id),
      project: project(q.project_id),
      ticket: ticket(q.ticket_id),
      wanted_label: wantedLabel(q, secrets, { connectors }),
      reason_short: shortReason(q.reason),
      exists: !!q.secret_id,
      suggestions: sugg,
    };
  });
}

const act = (id, label, method, path, extra = {}) => ({ id, label, method, path, ...extra });
export const DURATION_CHOICES = [
  { id: '1h', label: '1 hora' }, { id: 'today', label: 'Hoy' }, { id: '7d', label: '7 días' }, { id: 'always', label: 'Siempre' },
];

/**
 * Tarjetas de la Bandeja del vault (solo para quien puede decidir sobre el vault: los administradores).
 *  - access:<id>  un agente pide una credencial: Conceder (1 h, hoy, 7 días, siempre), Crear credencial si no existe, Rechazar.
 *  - reauth:<id>  un inicio de sesión que el proveedor ya no acepta: hay que volver a entrar.
 */
export function vaultInboxItems(db, vault, { who }) {
  const items = [];
  for (const q of describedRequests(db, vault)) {
    const target = q.exists ? { id: q.secret_id, label: q.wanted_label } : q.suggestions[0] && q.suggestions[0].score >= STRONG ? { id: q.suggestions[0].id, label: q.suggestions[0].label, suggested: true } : null;
    const path = `/api/vault/requests/${q.id}`;
    const grantBody = (d) => ({ duration: d, ...(target && !q.exists ? { secret_id: target.id } : {}) });
    const facts = [
      { kind: 'status', label: q.exists ? 'Credencial' : target ? 'Encaja con' : 'No existe', value: target ? target.label : q.wanted_label },
      q.ticket ? { kind: 'status', label: 'Tarea', value: q.ticket.title } : null,
      q.project ? { kind: 'status', label: 'Proyecto', value: q.project.name } : null,
      q.perm?.critical ? { kind: 'status', label: 'No se puede recordar', value: q.perm.critical.why } : null,
    ].filter(Boolean);
    items.push({
      key: `access:${q.id}`, kind: 'access', id: q.id, severity: 'normal', who: who(q.agent_id),
      title: `${who(q.agent_id)?.name ?? q.agent_id} pide acceso a ${q.wanted_label}`,
      ask: q.exists ? 'Pide una credencial que ya existe' : 'Pide una credencial que todavía no existe',
      tldr: q.reason_short || 'No dice para qué la necesita', body: q.reason ?? '',
      decide: target ? (target.suggested ? `¿Le das «${target.label}»?` : '¿Le das acceso?') : 'Créala o elige una que sirva',
      facts, wanted: q.wanted, wanted_label: q.wanted_label, suggestion: target && target.suggested ? target : null,
      project_id: q.project_id, ticket_id: q.ticket_id, created_at: q.created_at, link: `#/credenciales/peticion/${q.id}`,
      perm: q.perm,
      actions: [...(q.exists
        // Una credencial que ya existe: las tres respuestas de siempre (lo crítico no se puede recordar).
        ? answerActions(q.perm)
        : [
          ...(target ? [act('grant', 'Conceder', 'POST', `${path}/approve`, { primary: true, body: grantBody('today'), choices: DURATION_CHOICES.map((c) => ({ id: c.id, label: c.label, body: grantBody(c.id) })) })] : []),
          act('create', 'Crear credencial', 'GO', `#/credenciales/peticion/${q.id}/crear`, { primary: !target }),
          ...(!target ? [act('pick', 'Elegir una', 'GO', `#/credenciales/peticion/${q.id}`)] : []),
          act('reject', 'Rechazar', 'POST', `${path}/reject`, { body: { note: 'Rechazada desde la Bandeja' } }),
        ]),
        // «Así no, hazlo así»: no se concede nada; vuelve al agente con la indicación (y, si se quiere, se recuerda).
        act('howto', 'Indicar cómo hacerlo', 'GO', `#/indicar/secret/${q.id}`, { howto: { kind: 'secret', id: q.id } })],
    });
  }
  for (const s of vault.oauthAttention()) {
    const label = s.provider === 'microsoft' ? 'Microsoft 365' : describe({ ...s, type: 'oauth2', env: [] }).service_label;
    const account = s.account?.username || s.account?.name || '';
    items.push({
      key: `reauth:${s.id}`, kind: 'reauth', id: s.id, severity: 'normal', who: { id: 'teamit', name: 'Teamit', title: '' },
      title: `Hay que volver a iniciar sesión en ${label}`,
      ask: 'El inicio de sesión ha caducado o se ha retirado',
      tldr: `Los agentes no pueden usar «${s.name}» hasta que vuelvas a entrar${account ? ` con ${account}` : ''}.`,
      body: '', decide: 'Vuelve a iniciar sesión',
      facts: [account ? { kind: 'person', label: 'Cuenta', value: account } : null, { kind: 'status', label: 'Credencial', value: s.name }].filter(Boolean),
      project_id: s.project_id, created_at: s.since, link: `#/credenciales/entrar/${s.id}`,
      actions: [act('login', 'Iniciar sesión', 'GO', `#/credenciales/entrar/${s.id}`, { primary: true })],
    });
  }
  return items;
}
