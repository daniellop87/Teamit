// La habilidad «Observar la infraestructura del cliente» (Cerebro › Habilidades): se crea una vez al arrancar y se asigna
// en modo «siempre» a los agentes que observan la infraestructura (infra_sources.js, INFRA_AGENTS). Es editable y
// versionada como cualquier otra; si una persona la quita de un agente o la borra, no se vuelve a poner.
//
// Solo llega a los agentes con alguna fuente de infraestructura conectada: sin ninguna, skill_docs.js no la incluye.
import { INFRA_SKILL_ID } from './skill_docs.js';
import { recordVersion } from './prompt_store.js';
import { logEvent } from './events.js';
import { INFRA_AGENTS, INFRA_SOURCES, SOURCE_IDS } from './infra_sources.js';

const SEEDED_KEY = 'infra_skill_seeded';

export const INFRA_SKILL_TITLE = 'Observar la infraestructura del cliente';
export const INFRA_SKILL_WHEN = 'Cualquier incidencia o diagnóstico; «qué tiene el cliente», «qué afecta si cae X»; IPs, puertos, backups, licencias o contratos; y antes de diseñar algo que dependa de cómo está hoy la infraestructura.';

const M365_KEY = 'infra_skill_m365_v1';
const M365_SECTION = [
  '## Microsoft 365, Entra ID e Intune en la CMDB',
  '',
  'La CMDB también guarda los datos de Microsoft 365 del cliente: tenant, usuarios, licencias, dispositivos, Intune y Entra. Antes de pedir acceso a un portal o a una persona:',
  '',
  '1. `cloud_services` del cliente: el resumen (suite, identidad, gestión de dispositivos).',
  '2. Su API web: `cmdb_api_endpoints` buscando «tenant», «m365», «licenses», «users», «devices», «intune» o «entra», y después `cmdb_api_request` con GET a ese endpoint. Leer con GET no cambia nada.',
  '3. Después, el hub de diseño (canales intune, tenants y grupos).',
  '',
  'Que `cloud_services` salga vacío o «Sin indicar» no significa que la CMDB no lo tenga: mira su API antes de decir que falta.',
].join('\n');

export function infraSkillBody() {
  const sources = SOURCE_IDS.map((id) => `- **${INFRA_SOURCES[id].label}**${id === 'cmdb' ? ' (la principal)' : ''}: ${INFRA_SOURCES[id].role}. Consultas clave: ${INFRA_SOURCES[id].reads.slice(0, 10).map((t) => `\`${t}\``).join(', ')}.`);
  return [
    'La infraestructura de los clientes se observa con conectores MCP de consulta. Teamit te dice en cada encargo cuáles están conectados y cómo empiezan los nombres de sus herramientas. Esprinet y Holded no son infraestructura (distribuidor y ERP): no los uses para esto.',
    '',
    '## Las fuentes',
    '',
    ...sources,
    '',
    '## Cuándo usarlas',
    '',
    'En cualquier incidencia o diagnóstico; cuando pregunten «qué tiene el cliente» o «qué afecta si cae X»; por IPs, subredes, puertos o bocas; por backups; por licencias, software o contratos y renovaciones; y en un diseño que tenga que partir de cómo está hoy el cliente.',
    '',
    '## Cómo trabajar',
    '',
    '1. **El cliente.** Búscalo en la CMDB con `list_customers` y comprueba que es la misma organización que en Gestión (mismo nombre o razón social). Si hay dudas, pregúntalo antes de seguir.',
    '2. **La foto de la CMDB.** `customer_overview` para el conjunto; `search_cis` y `get_ci` para el elemento concreto; `ci_dependencies` e `impact_analysis` para saber de qué depende y qué se cae con él. Para lo que no tenga herramienta propia, `cmdb_api_endpoints` y `cmdb_api_request`.',
    '3. **El estado en vivo.** Problemas y eventos abiertos en Zabbix; detalle, parches y software del equipo en NinjaOne; salud, equipos y clientes de la red en UniFi; las IPs en phpIPAM; lo alojado (servidores, backups, puertos abiertos, consumo) en Plenit.',
    '4. **Cruza y cita.** Compara lo que dice cada fuente (por ejemplo, un servidor que la CMDB da por activo y Zabbix por caído) y di siempre qué fuente dijo cada cosa. Si dos fuentes no cuadran, dilo: puede ser un dato de la CMDB que hay que corregir.',
    '',
    '## Disciplina',
    '',
    'Nunca supongas un dato de infraestructura que la CMDB o la monitorización pueden responder: consúltalo. Si una fuente no lo tiene o no responde, dilo así en vez de rellenar el hueco.',
    '',
    'Los datos de cada cliente son confidenciales: trabaja con un solo cliente a la vez y nunca mezcles ni compares datos de clientes distintos (es también la regla de la CMDB).',
    '',
    M365_SECTION,
    '',
    '## Con el hub de diseño',
    '',
    'Si vas a diseñar en el hub de diseño, lee primero cómo está hoy el cliente en la CMDB (`customer_overview`, `search_cis`, `ci_dependencies` y, según el canal, `backup_overview`, `list_subnets` o `software_catalogue`) y parte de ahí. En el diseño, di qué datos del estado actual salen de la CMDB.',
    '',
    '## Escribir en la CMDB',
    '',
    'Al terminar un trabajo, deja constancia con `log_intervention`; para un cambio planificado, `create_change`. Lo que escribe en la CMDB (`create_ci`, `update_ci`, `add_relation`, `log_intervention`, `create_change`) sigue el flujo de aprobación de Teamit como cualquier cambio en un conector: si no lo tienes como herramienta directa, propónlo y una persona lo aprueba. No te saltes esa aprobación.',
    '',
    '## Si a una fuente le falta algo',
    '',
    'Si a una fuente le falta una consulta, un campo, un filtro o un análisis que habría hecho mejor el trabajo, te topas con un límite o una respuesta no se entiende, dilo con un bloque ```mejora_herramienta al final de tu respuesta con el campo `conector` (cmdb, zabbix, ninjaone, unifi, phpipam o plenit). El formato va en tus instrucciones. Sin datos confidenciales del cliente en el ejemplo. Mientras tanto, sigue con lo que haya.',
  ].join('\n');
}

/**
 * Crea la habilidad y la asigna («siempre») a los agentes que observan la infraestructura. Solo la primera vez: después
 * lo que haga una persona en Cerebro manda. Devuelve los agentes a los que se asignó (vacío si ya estaba sembrada).
 */
export function ensureInfraSkill(db, { actor = 'system:arranque', now = Date.now() } = {}) {
  try {
    if (db.prepare('SELECT 1 AS x FROM app_settings WHERE key = ?').get(SEEDED_KEY)) return upgradeInfraSkill(db, { actor, now });
  } catch { return []; }
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING').run(M365_KEY, '1', now, actor);
  const body = infraSkillBody();
  if (!db.prepare('SELECT 1 AS x FROM skill_docs WHERE id = ?').get(INFRA_SKILL_ID)) {
    db.prepare('INSERT INTO skill_docs (id, title, when_to_use, body, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(INFRA_SKILL_ID, INFRA_SKILL_TITLE, INFRA_SKILL_WHEN, body, 'teamit', now, now);
    recordVersion(db, `skill.${INFRA_SKILL_ID}`, JSON.stringify({ title: INFRA_SKILL_TITLE, when_to_use: INFRA_SKILL_WHEN, body }), { note: 'Creada por Teamit', author: 'teamit', now });
  }
  const attached = [];
  for (const id of INFRA_AGENTS) {
    const a = db.prepare('SELECT id FROM agents WHERE id = ? AND retired_at IS NULL').get(id);
    if (!a) continue;
    if (db.prepare('SELECT 1 AS x FROM agent_skill_docs WHERE agent_id = ? AND skill_id = ?').get(id, INFRA_SKILL_ID)) continue;
    db.prepare("INSERT INTO agent_skill_docs (agent_id, skill_id, attached_by, attached_at, mode) VALUES (?, ?, 'teamit', ?, 'siempre')").run(id, INFRA_SKILL_ID, now);
    attached.push(id);
  }
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING').run(SEEDED_KEY, '1', now, actor);
  logEvent(db, { actor, type: 'cerebro_skill_attached', entity_type: 'skill', entity_id: INFRA_SKILL_ID, detail: { agents: attached, mode: 'siempre' } });
  return attached;
}

/**
 * Una sola vez, en las instalaciones que ya tenían la habilidad: añade la sección de Microsoft 365 en la CMDB (si la persona
 * no la ha quitado ni escrito ya) con su versión en el historial, y la asigna a seguridad, que también observa la
 * infraestructura. Lo que la persona cambie después manda.
 */
function upgradeInfraSkill(db, { actor, now }) {
  if (db.prepare('SELECT 1 AS x FROM app_settings WHERE key = ?').get(M365_KEY)) return [];
  const doc = db.prepare('SELECT * FROM skill_docs WHERE id = ?').get(INFRA_SKILL_ID);
  if (doc && !String(doc.body).includes('Microsoft 365, Entra ID e Intune en la CMDB')) {
    const mark = '## Con el hub de diseño';
    const body = String(doc.body).includes(mark) ? String(doc.body).replace(mark, `${M365_SECTION}\n\n${mark}`) : `${doc.body}\n\n${M365_SECTION}`;
    db.prepare('UPDATE skill_docs SET body = ?, updated_at = ? WHERE id = ?').run(body, now, INFRA_SKILL_ID);
    recordVersion(db, `skill.${INFRA_SKILL_ID}`, JSON.stringify({ title: doc.title, when_to_use: doc.when_to_use, body }), { note: 'Teamit: datos de Microsoft 365 en la CMDB', author: 'teamit', now });
  }
  const attached = [];
  if (doc && db.prepare('SELECT 1 AS x FROM agents WHERE id = ? AND retired_at IS NULL').get('seguridad') && !db.prepare('SELECT 1 AS x FROM agent_skill_docs WHERE agent_id = ? AND skill_id = ?').get('seguridad', INFRA_SKILL_ID)) {
    db.prepare("INSERT INTO agent_skill_docs (agent_id, skill_id, attached_by, attached_at, mode) VALUES ('seguridad', ?, 'teamit', ?, 'siempre')").run(INFRA_SKILL_ID, now);
    attached.push('seguridad');
  }
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING').run(M365_KEY, '1', now, actor);
  return attached;
}
