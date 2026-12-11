import { SettingsError, answerOffer, avisoSettings, noiseOffer, publicSettings, saveAvisoSettings } from './avisos_scope.js';
import { pendingDigest, seeDigest } from './team_digest.js';
import { listWatches } from './watch.js';
import { buildInbox } from './inbox.js';

/**
 * «Solo lo mío» (/api/avisos). Todo es de quien pregunta: nadie ve ni cambia lo de otra persona.
 *   GET  /api/avisos/settings            { settings: { level, digest_time }, levels, watches: [{ id, name, kind, interrupts, interrupts_set }] }
 *   PUT  /api/avisos/settings            { level?: mine|approval|all, digest_time?: 'HH:MM' }
 *   GET  /api/avisos/team                lo del equipo agrupado por persona (lo mismo que team en /api/inbox) y el resumen pendiente
 *   POST /api/avisos/digest/:id/seen     «Visto» del «Resumen del equipo»
 *   POST /api/avisos/offer/:watchId      { accept: true|false }: la oferta «¿Que deje de interrumpirte?»
 */
export const LEVEL_LABELS = [
  { id: 'mine', label: 'Solo lo mío', hint: 'Lo asignado a ti, lo que te escriben a ti y lo que solo tú puedes decidir. Lo del equipo, en segundo plano.' },
  { id: 'approval', label: 'Lo mío y lo que necesita mi aprobación', hint: 'Además, lo del equipo que espera tu visto bueno (p. ej. una solicitud de cierre).' },
  { id: 'all', label: 'Todo', hint: 'Como antes: también lo del equipo de las vigilancias que te interrumpen.' },
];

export async function avisosApi({ db, req, res, user, parts, h, access, vault = null }) {
  const [resource, what, id, sub] = parts;
  if (resource !== 'avisos') return false;
  const send = (status, body) => h.send(res, status, body);
  const me = user.id ? user : { ...user, id: db.prepare('SELECT id FROM users WHERE username = ?').get(user.username)?.id };
  try {
    if (what === 'settings' && !id && req.method === 'GET') {
      send(200, {
        settings: publicSettings(avisoSettings(db, me)), levels: LEVEL_LABELS,
        watches: listWatches(db, me).map((w) => ({ id: w.id, name: w.name, kind: w.kind, interrupts: w.interrupts, interrupts_set: w.interrupts_set })),
        offer: noiseOffer(db, me),
      });
      return true;
    }
    if (what === 'settings' && !id && req.method === 'PUT') {
      const b = await h.readJson(req);
      send(200, { settings: publicSettings(saveAvisoSettings(db, me, { level: b.level, digest_time: b.digest_time })) });
      return true;
    }
    if (what === 'team' && !id && req.method === 'GET') {
      send(200, { team: buildInbox(db, me, access, Date.now(), { vault }).team, digest: pendingDigest(db, me) });
      return true;
    }
    if (what === 'digest' && id && sub === 'seen' && req.method === 'POST') {
      send(200, seeDigest(db, me, id));
      return true;
    }
    if (what === 'offer' && id && !sub && req.method === 'POST') {
      const b = await h.readJson(req);
      send(200, answerOffer(db, me, id, b.accept === true));
      return true;
    }
  } catch (err) {
    if (err instanceof SettingsError || err.status) throw new h.HttpError(err.status ?? 400, err.message);
    throw err;
  }
  return false;
}
