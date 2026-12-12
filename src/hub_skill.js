// La habilidad «Diseñar con el hub de diseño» (Cerebro › Habilidades): se crea una vez al arrancar y se asigna en modo
// «siempre» a los agentes que diseñan (design_hub.js, DESIGN_AGENTS). Es editable y versionada como cualquier otra; si
// una persona la quita de un agente o la borra, no se vuelve a poner (se apunta que ya se sembró).
//
// Solo llega a los agentes con el hub de diseño conectado: sin él, skill_docs.js no la incluye (ver hubSkillHidden).
import { HUB_SKILL_ID } from './skill_docs.js';
import { recordVersion } from './prompt_store.js';
import { logEvent } from './events.js';
import { CHANNEL_INFO, DESIGN_AGENTS, HUB_CHANNELS, HUB_NAME } from './design_hub.js';

const SEEDED_KEY = 'hub_skill_seeded';

export const HUB_SKILL_TITLE = 'Diseñar con el hub de diseño';
export const HUB_SKILL_WHEN = 'Cualquier diseño, plan o propuesta: migración, infraestructura, correo, Intune, backup, cloud, servidores de ficheros, redes, mapas, tenants o grupos de Entra ID; y cualquier petición con «diseña», «plan de migración», «propuesta técnica», «estudio técnico», «arquitectura» o «diagrama de red».';

export function hubSkillBody() {
  const channels = HUB_CHANNELS.map((c) => `- **${c}** (${CHANNEL_INFO[c].label}): ${CHANNEL_INFO[c].what}. Ejemplo: «${CHANNEL_INFO[c].example}».`);
  return [
    `Las herramientas de diseño del equipo están en el hub de diseño, el conector MCP «${HUB_NAME}». Es un hub de herramientas: con él se diseña todo lo que haga falta. Sus herramientas se llaman <canal>_<acción> (por ejemplo redes_leer_proyecto) y Teamit te dice en cada encargo cómo empiezan sus nombres.`,
    '',
    '## Cuándo usarlo',
    '',
    'Siempre que haya que diseñar, planificar o proponer algo de migración, infraestructura, correo, Intune, backup, cloud, servidores de ficheros, redes, mapas, tenants o grupos de Entra ID. También cuando el encargo diga «diseña», «plan de migración», «propuesta técnica», «estudio técnico», «arquitectura» o «diagrama de red».',
    '',
    'Nunca diseñes en texto libre ni te inventes otro sitio para guardarlo si el hub lo cubre. Si el hub no está conectado, dilo y explica cómo conectarlo (Integraciones › importar o buscar el conector › revisar sus herramientas › activarlo).',
    '',
    '## Qué canal usar',
    '',
    ...channels,
    '',
    'Si el diseño toca varios canales (por ejemplo una migración de tenant con su correo y sus grupos), haz cada parte en su canal y enlázalas con un mapa (mapas_enlazar_diseno, mapas_traer_disenos_cliente).',
    '',
    '## Cómo trabajar',
    '',
    '1. `estado_canales`: qué canales están disponibles.',
    '2. El cliente: `listar_clientes`; si no está enlazado, `vincular_cliente` (o `proponer_vinculos`), o tráelo de Gestión con `cargar_organizaciones_gestion`.',
    '3. Antes de crear nada, busca un proyecto que ya exista: `<canal>_listar_proyectos`. Crea uno (`<canal>_crear_proyecto`, donde exista) solo si no hay.',
    '4. Lee el diseño y lo que le falta: `<canal>_leer_proyecto`, `<canal>_resumen_diseno` y `<canal>_huecos`.',
    '5. Rellénalo con los `<canal>_set_*`. Los valores válidos de cada lista están en `<canal>_enums`: no inventes valores. Los `_analizar_*` ayudan a decidir.',
    '6. Si el cambio es grande, guarda una versión nueva (`<canal>_nueva_version`) antes o después, para poder comparar.',
    '7. Vuelve a mirar los huecos (`<canal>_huecos`). Termina con un resumen corto de lo que has diseñado, lo que queda abierto y el proyecto del hub donde está.',
    '',
    'Herramientas propias de algunos canales: redes_generar_diagrama y redes_exportar_drawio (diagramas), grupos_generar_script y grupos_simular_reglas (grupos dinámicos).',
    '',
    '## Lo que no es diseño',
    '',
    'IntuneHub, SP Migrator y SP Permisos son otros conectores y actúan sobre tenants reales de los clientes. No son herramientas de diseño: nunca los uses para diseñar.',
    '',
    '## Escribir en el hub',
    '',
    'El hub solo guarda diseños, no toca tenants reales. Aun así, Teamit trata lo que escribe en él (`_set_*`, `_nueva_version`, `_crear_proyecto`, `_asignar_cliente`, `_eliminar_items`, `vincular_cliente`…) como cualquier cambio en un conector: si no lo tienes como herramienta directa, propónlo como cambio y una persona lo aprueba. No te saltes esa aprobación.',
    '',
    '## Si al hub le falta algo',
    '',
    'Si para hacer mejor el diseño te falta una herramienta, un campo, un valor de una lista o un análisis, te topas con un límite o una respuesta no se entiende, dilo con un bloque ```mejora_herramienta al final de tu respuesta (el formato va en tus instrucciones). Di el canal, qué falta, qué diseño bloqueó o empeoró, la herramienta o el campo que propones (nombre, entrada y salida) y un ejemplo. Teamit junta las peticiones parecidas y se las enseña a la persona que mantiene el hub. Mientras tanto, sigue el diseño con lo que haya.',
  ].join('\n');
}

/**
 * Crea la habilidad y la asigna («siempre») a los agentes que diseñan. Solo la primera vez: después lo que haga una
 * persona en Cerebro manda. Devuelve los agentes a los que se asignó (vacío si ya estaba sembrada).
 */
export function ensureHubSkill(db, { actor = 'system:arranque', now = Date.now() } = {}) {
  try {
    if (db.prepare('SELECT 1 AS x FROM app_settings WHERE key = ?').get(SEEDED_KEY)) return [];
  } catch { return []; }
  const body = hubSkillBody();
  if (!db.prepare('SELECT 1 AS x FROM skill_docs WHERE id = ?').get(HUB_SKILL_ID)) {
    db.prepare('INSERT INTO skill_docs (id, title, when_to_use, body, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(HUB_SKILL_ID, HUB_SKILL_TITLE, HUB_SKILL_WHEN, body, 'teamit', now, now);
    recordVersion(db, `skill.${HUB_SKILL_ID}`, JSON.stringify({ title: HUB_SKILL_TITLE, when_to_use: HUB_SKILL_WHEN, body }), { note: 'Creada por Teamit', author: 'teamit', now });
  }
  const attached = [];
  for (const id of DESIGN_AGENTS) {
    const a = db.prepare('SELECT id FROM agents WHERE id = ? AND retired_at IS NULL').get(id);
    if (!a) continue;
    if (db.prepare('SELECT 1 AS x FROM agent_skill_docs WHERE agent_id = ? AND skill_id = ?').get(id, HUB_SKILL_ID)) continue;
    db.prepare("INSERT INTO agent_skill_docs (agent_id, skill_id, attached_by, attached_at, mode) VALUES (?, ?, 'teamit', ?, 'siempre')").run(id, HUB_SKILL_ID, now);
    attached.push(id);
  }
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING').run(SEEDED_KEY, '1', now, actor);
  logEvent(db, { actor, type: 'cerebro_skill_attached', entity_type: 'skill', entity_id: HUB_SKILL_ID, detail: { agents: attached, mode: 'siempre' } });
  return attached;
}
