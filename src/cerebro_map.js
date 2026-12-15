#!/usr/bin/env node
// El mapa de «Cerebro»: qué le afecta a cada agente (bloques, instrucciones, habilidades, herramientas, ajustes y flujos)
// y, al revés, a qué agentes afecta cada bloque («Lo usan»).
//
// No es una lista hecha a mano: se montan los prompts de verdad (los mismos constructores que usa Teamit) con datos de
// ejemplo, dentro de un ámbito de prompts (promptScope) que apunta qué bloques se usaron. Para no tocar nada real, se
// hace en un proceso aparte, con una base de datos en memoria que lleva una copia de lo que importa (las versiones de
// los bloques, los agentes y sus habilidades) y sin llamar a ningún modelo (un runtime que solo mira lo que recibe).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROMPTS, defaultText, promptEntry, promptScope } from './prompts.js';
import { findDesignHub } from './design_hub.js';
import { connectedSources } from './infra_sources.js';
import { toolsOf } from './mcp/registry.js';

const WORKER = fileURLToPath(import.meta.url);

/**
 * Bloques que ningún agente usa con los datos de ejemplo, y por qué (los comprueba un test: un bloque nuevo tiene que
 * aparecer en el mapa o estar aquí con su motivo).
 */
export const CONDITIONAL_BLOCKS = {
  'entrega.contexto': 'Solo en las tareas de un proyecto con flujo de entrega (estudios y diseños que terminan en el hub y en un plan en Gestión).',
  'entrega.alcance': 'Solo en la etapa 1 (alcance) del flujo de entrega, para el IT Manager.',
  'entrega.cliente': 'Solo en la etapa 2 (cliente en el hub) del flujo de entrega.',
  'entrega.proyecto': 'Solo en la etapa 3 (proyecto de diseño por miniaplicación) del flujo de entrega.',
  'entrega.rellenar': 'Solo en la etapa 4 (rellenar el diseño con datos reales) del flujo de entrega.',
  'entrega.revision': 'Solo en la etapa 5 (revisión de huecos y resumen) del flujo de entrega.',
  'entrega.plan': 'Solo en la etapa 6 (plan en Gestión, una sola propuesta) del flujo de entrega.',
  'entrega.consulta_sin_dato': 'Solo cuando un agente intenta consultar desde una consulta o la respuesta fue «no puedo»: se pide el dato como mejora.',
  'tickets.cambios.marcadores': 'Solo cuando un agente propone un cambio o un plan en Gestión con marcadores sin resolver («<id>», «{{organizacion}}»): se le devuelve para que los resuelva.',
  'tickets.modo_plan': 'Solo en proyectos cuya autonomía pide aprobar el plan antes de actuar.',
  'manager.ensenado.intro': 'Solo cuando la persona le ha enseñado al IT Manager cómo actuar («Así no», «Hazlo siempre así»): encabeza esas reglas en las revisiones y en los encargos.',
  'manager.encargo.intro': 'Solo en las tareas que el IT Manager encarga a un agente desde un aviso.',
  'manager.tarjeta.linea': 'Solo en las tarjetas de aviso que llegan a la Bandeja (lo crítico): qué revisó y qué propone.',
  'manager.parte.titulo': 'Solo en el «Parte del día» de la Bandeja, sin modo aprendizaje.',
  'manager.parte.titulo_aprendizaje': 'Solo en el «Parte del día» de la Bandeja, en modo aprendizaje.',
  'manager.parte.intro': 'Solo en el «Parte del día» de la Bandeja: la frase de arriba.',
  'expertos.reglas': 'Solo cuando hay expertos en el equipo (cada experto aparece en el mapa).',
  'agentes.consulta': 'Solo cuando un agente le pregunta algo a otro desde un ticket.',
  'agentes.consulta.cadena': 'Solo cuando el ticket cuelga de otro (una consulta o una delegación): a quién de la cadena ya no puede preguntar.',
  'agentes.consulta.frenada': 'Solo cuando Teamit frena una consulta entre agentes (bucle, profundidad o cupo): nota en el ticket.',
  'agentes.consulta.reutilizada': 'Solo cuando un agente repite una consulta parecida a otra reciente: nota con la respuesta que ya había.',
  'agentes.consulta.escalado': 'Solo cuando se frena una consulta: aviso al coordinador del encargo, una vez por tarea.',
  'tickets.accion_sin_aislamiento': 'Solo cuando un plan aprobado no se puede ejecutar porque falta el aislamiento (Docker o Podman).',
  'tickets.modo_conectores': 'Solo en proyectos que pueden actuar, en un equipo sin aislamiento (Windows): el trabajo se hace con los conectores.',
  'tickets.plan_por_conectores': 'Solo cuando un plan aprobado sigue por los conectores porque este equipo no ejecuta órdenes locales.',
  'tickets.shell_local': 'Solo cuando una tarea necesita la consola de una máquina y este equipo no puede (sin aislamiento): nota con alternativas.',
  'proyecto.formato': 'Solo en las tareas de un proyecto de trabajo (encargo): el bloque proyecto con hallazgos, lo que falta y decisiones.',
  'proyecto.contexto': 'Solo en las tareas de un proyecto de trabajo: lo que la persona ha aportado, decidido o dicho que no sabe.',
  'proyecto.chat.responder': 'Solo en la conversación del proyecto: cuando se pregunta a un agente o al equipo.',
  'proyecto.chat.complemento': 'Solo en la conversación del proyecto, sin @: un segundo agente añade algo distinto e importante (si no, no escribe).',
  'proyecto.chat.relevo': 'Solo en la conversación del proyecto: cuando quien contesta se lo pasa por su nombre a un compañero.',
  'proyecto.chat.riesgo': 'Solo en la conversación del proyecto, con @ a otro: quien tiene un riesgo abierto relacionado avisa si bloquea.',
  'equipo.actitud': 'Solo en la conversación del proyecto (equipo y privado): actitud, tono y español natural.',
  'agentes.reconocimientos': 'Solo en los agentes a los que alguien ha dado las gracias, un «sigue así» o un ajuste (Proyecto o su ficha en Equipo).',
  'laboratorio.metodo.formato': 'Solo con máquinas virtuales (método de hipótesis).',
  'paneles.hazme.intro': '«Hazme un panel»: se monta con el texto de un ticket, un aviso o una conversación.',
  'vista.compose.intro': 'Vistas: lo usa el compositor (POST /api/vistas/compose) cuando una pantalla pide una vista.',
  'vista.compose.formato': 'Vistas: lo usa el compositor (POST /api/vistas/compose).',
  'vista.compose.datos': 'Vistas: lo usa el compositor (POST /api/vistas/compose).',
  'vista.compose.hoy': 'Hoy, «Lo importante ahora»: lo usa el compositor cuando la situación cambia (GET /api/vistas/adaptive/hoy).',
  'vista.compose.bandeja': 'Bandeja, «Por dónde empezar»: lo usa el compositor cuando cambian los avisos (GET /api/vistas/adaptive/bandeja).',
  'vista.chat': 'Solo cuando la pregunta del chat pide algo visual (comparar, evolución, reparto, un esquema, un informe…).',
  'chat.datos': 'Solo cuando el chat consulta conectores por el protocolo de consultas (sin conectores nativos).',
  'tickets.modo_accion': 'Solo cuando una persona aprueba el plan de un ticket (modo acción).',
  'tickets.credenciales': 'Solo cuando el Vault le da credenciales a la ejecución.',
  'tickets.credenciales.pedir': 'Solo con el Vault encendido.',
  'tickets.maquinas.normas': 'Solo en proyectos con máquinas virtuales.',
  'tickets.redirect': 'Solo cuando una persona redirige un cambio propuesto.',
  'chat.laboratorio': 'Solo con el laboratorio de máquinas virtuales encendido.',
  'chat.solo_propones': 'Solo cuando el chat trabaja en modo «solo proponer» (respuesta redirigida).',
  'chat.acceso_integraciones': 'Solo cuando faltan permisos en Integraciones para la persona.',
  'conectores.cambios_autorizados': 'Solo con el interruptor de escritura encendido.',
  'recordatorios.correos': 'Revisión de correos y Teams de Recordatorios: necesita un buzón conectado.',
  'recordatorios.correos.formato': 'Revisión de correos y Teams de Recordatorios: necesita un buzón conectado.',
  'tiempo.clasificar': '«Mi tiempo»: clasificar lo no reconocido; necesita actividad del día.',
  'tiempo.clasificar.formato': '«Mi tiempo»: clasificar lo no reconocido; necesita actividad del día.',
  'tiempo.llamada': '«Mi tiempo»: consultar a un conector; necesita conectores.',
  'laboratorio.metodo.intro': 'Solo con máquinas virtuales (método de hipótesis).',
  'laboratorio.metodo.pasos': 'Solo con máquinas virtuales (método de hipótesis).',
  'cerebro.ensayo.datos': 'Solo en los ensayos de «Cerebro» con datos de herramientas.',
  'cerebro.juez': 'Solo en los ensayos de «Cerebro» con juez.',
  'cerebro.juez.formato': 'Solo en los ensayos de «Cerebro» con juez.',
  'habilidades.indice': 'Solo cuando el agente tiene habilidades «bajo demanda» y puede usar herramientas.',
  'habilidades.siempre': 'Solo cuando el agente tiene habilidades marcadas «siempre».',
  'tickets.cambios.cabecera': 'Solo cuando hay conectores con herramientas que se pueden proponer.',
  'tickets.cambios.formato': 'Solo cuando hay conectores con herramientas que se pueden proponer.',
  'conectores.uso': 'Solo cuando el agente tiene conectores nativos.',
  'conectores.solo_consulta': 'Solo cuando el agente tiene conectores nativos sin escritura.',
  'watch.actions.catalogo': 'Solo con conectores que admiten acciones propuestas desde un aviso.',
  'watch.actions.preferencias': 'Solo con conectores que admiten acciones propuestas desde un aviso.',
  'chat.guia.enlaces_web': 'Solo con enlaces web de integraciones configurados.',
  'personas.asignar.chat': 'Solo cuando el chat habla de personas del equipo.',
  'personas.asignar.tickets': 'Solo cuando un ticket menciona a personas del equipo.',
  'recordatorios.chat': 'Solo si la persona tiene recordatorios abiertos.',
  'recordatorios.chat.formato': 'Solo si la persona tiene recordatorios abiertos.',
  'aprendizaje.chat': 'Solo si la persona tiene preferencias guardadas.',
  'aprendizaje.chat.limites': 'Solo si la persona tiene preferencias guardadas.',
  'aprendizaje.diario.intro': 'Diario de aprendizaje: una vez al día por persona, a su hora y solo si hubo actividad.',
  'aprendizaje.diario.reglas': 'Diario de aprendizaje: una vez al día por persona, a su hora y solo si hubo actividad.',
  'aprendizaje.diario.limites': 'Diario de aprendizaje: una vez al día por persona, a su hora y solo si hubo actividad.',
  'aprendizaje.diario.formato': 'Diario de aprendizaje: una vez al día por persona, a su hora y solo si hubo actividad.',
  'aprendizaje.semana.intro': 'Consolidación semanal del aprendizaje: los viernes, después del diario.',
  'aprendizaje.semana.formato': 'Consolidación semanal del aprendizaje: los viernes, después del diario.',
  'aprendizaje.duda.chat': 'Solo al empezar una conversación con una duda pendiente que tenga que ver con lo que pregunta.',
  'aprendizaje.duda.chat.formato': 'Solo al empezar una conversación con una duda pendiente que tenga que ver con lo que pregunta.',
  'chat.voz': 'Solo cuando la persona habla con el IT Manager en «Modo conversación».',
  'chat.voz.seguridad': 'Solo cuando la persona habla con el IT Manager en «Modo conversación».',
  'pendientes.intro': '«Te esperan en Gestión»: al preparar la propuesta de cada cosa que espera a un administrador en Gestión.',
  'pendientes.datos': '«Te esperan en Gestión»: al preparar la propuesta de cada cosa que espera a un administrador en Gestión.',
  'pendientes.formato': '«Te esperan en Gestión»: al preparar la propuesta de cada cosa que espera a un administrador en Gestión.',
  'pendientes.chat': 'Solo si a la persona le espera algo en Gestión y pregunta por ello.',
  'hub.enrutar.chat': 'Solo con el hub de diseño conectado en Integraciones.',
  'hub.enrutar.tickets': 'Solo con el hub de diseño conectado: los agentes que diseñan, y cualquiera con un encargo de diseño.',
  'hub.excluidos': 'Solo con el hub de diseño conectado.',
  'hub.escrituras': 'Solo con el hub de diseño conectado.',
  'hub.mejoras.formato': 'Solo con el hub de diseño conectado.',
  'hub.no_conectado': 'Solo cuando se pide un diseño y el hub de diseño no se puede usar.',
  'infra.m365': 'Solo con la CMDB conectada y un encargo de diseño o sobre Microsoft 365, Entra ID o Intune.',
  'infra.auditoria_m365': 'Solo con «Auditorías M365 (Bandit)» conectado, en el chat, en los agentes que observan la infraestructura y en cualquier encargo sobre Microsoft 365 o infraestructura.',
  'herramientas.auditoria_m365': 'Solo cuando el agente tiene «Auditorías M365 (Bandit)» entre sus conectores.',
  'herramientas.primero': 'Solo cuando el agente tiene conectores MCP con los que conseguir la información.',
  'acceso.rebotado': 'Solo cuando un agente pide acceso o credenciales sin haber usado las herramientas que podían dárselo.',
  'rutas.regla': 'Al guardar una ruta con «Indicar cómo hacerlo» (su frase).',
  'agentes.rutas': 'Solo si una persona ha dicho a ese agente (o a todos) por dónde conseguir ciertos datos.',
  'rutas.si_falta': 'Solo si alguna de esas rutas pide avisar cuando a la herramienta le falte algo.',
  'acceso.ruta_recordada': 'Solo cuando un agente pide acceso para algo que ya tiene ruta recordada sin haber usado esa herramienta.',
  'acceso.ruta_falta': 'Solo cuando un agente usó la herramienta de la ruta y aun así vuelve a pedir acceso.',
  'indicar.comentario': 'Solo cuando una persona contesta una petición con «Indicar cómo hacerlo».',
  'falta.anadido': 'Solo cuando una persona marca «Ya está añadido» en algo que le faltaba a una herramienta.',
  'hub.entregable': 'Solo en un encargo de diseño o estudio con el hub de diseño conectado.',
  'flujo.contexto': 'Solo en las tareas de un proyecto con flujo de trabajo.',
  'flujo.mejoras.formato': 'Solo en las tareas de un proyecto con flujo de trabajo (el arquitecto, el IT Manager y quien tenga un paso).',
  'flujo.propuesta.chat': 'Solo en la conversación con el IT Manager cuando se va a montar un equipo.',
  'proyecto.chat.privado': 'Solo en una conversación privada con un agente dentro de un proyecto de trabajo.',
  'hub.mejoras.chat': 'Solo cuando la conversación va de diseño y el equipo ha pedido mejoras nuevas para el hub.',
  'infra.enrutar.chat': 'Solo con alguna fuente de infraestructura conectada (CMDB, Zabbix, NinjaOne, UniFi, phpIPAM o Plenit).',
  'infra.enrutar.tickets': 'Solo con alguna fuente de infraestructura conectada: los agentes que la observan, y cualquiera con un encargo que la toque.',
  'infra.disciplina': 'Solo con alguna fuente de infraestructura conectada.',
  'infra.escrituras': 'Solo con alguna fuente de infraestructura conectada.',
  'infra.mejoras.formato': 'Solo con alguna fuente de infraestructura conectada.',
  'infra.diseno': 'Solo en un encargo de diseño con la CMDB y el hub de diseño conectados.',
  'infra.cmdb_no_conectada': 'Solo cuando hay que observar la infraestructura de un cliente y la CMDB no se puede usar.',
};

/* ================================================================ en el proceso aparte */

const USER = { id: 'u-root', username: 'root', role: 'admin', display_name: 'Administración' };

function capture() {
  const seen = [];
  const rt = async (prompt, agent) => { seen.push({ prompt: String(prompt), system: String(agent?.system_prompt ?? '') }); return '```avisos\n[]\n```'; };
  return { rt, seen };
}

/** Ejecuta `fn` (síncrona o asíncrona) con rastro. Devuelve { calls, prompt, system, error }. */
async function traced(fn) {
  const scope = promptScope();
  const cap = capture();
  let result;
  let error = null;
  try { result = await scope.run(() => fn(cap.rt)); } catch (err) { error = String(err?.message ?? err).slice(0, 200); }
  const last = cap.seen.at(-1);
  const prompt = last?.prompt ?? (typeof result === 'string' ? result : Array.isArray(result) ? result.join('\n') : '');
  return { calls: scope.calls.map((c) => ({ id: c.id, text: c.text })), prompt, system: last?.system ?? '', error: prompt ? null : error };
}

async function build(snapshot) {
  const { openDb, migrate } = await import('./db.js');
  const { seedDefaultTeam } = await import('./seed.js');
  const { ensureAuditTeam } = await import('./audit.js');
  const { ensureReviewTeam, buildDimensionPrompt, buildSummaryPrompt } = await import('./review/engine.js');
  const { runTicket, redirectPromptLines } = await import('./runner.js');
  const { buildWatchPrompt, backfillBriefs } = await import('./watch.js');
  const { buildChatPrompt } = await import('./chat.js');
  const { compactPrompt } = await import('./chat_context.js');
  const { panelPromptLines } = await import('./panel.js');
  const { createSubagents } = await import('./subagents.js');
  const { nativePromptLines } = await import('./mcp/native.js');
  const { proposalPromptLines } = await import('./connector_actions.js');
  const { parseQuick } = await import('./api_reminders.js');
  const { parseText } = await import('./timeassist.js');
  const { improveText } = await import('./cerebro.js');

  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  ensureReviewTeam(db);
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-root', 'root', 'x', 'admin', 1)").run();
  // Lo que importa de la base real.
  const copy = (table, rows) => {
    for (const r of rows ?? []) {
      const cols = Object.keys(r);
      try { db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => r[c])); } catch { /* columna o fila que no encaja: se ignora */ }
    }
  };
  copy('agents', snapshot.agents);
  copy('prompt_versions', snapshot.prompt_versions);
  copy('skill_docs', snapshot.skill_docs);
  copy('agent_skill_docs', snapshot.agent_skill_docs);
  // Las fuentes de infraestructura conectadas de verdad: conectores de ejemplo con sus mismas herramientas (no se arranca nada).
  for (const [i, src] of (snapshot.infra ?? []).entries()) {
    const cid = `map-infra-${i}`;
    db.prepare("INSERT INTO connectors (id, name, type, scope, project_id, config, secret_env, enabled, created_at) VALUES (?, ?, 'mcp', 'shared', NULL, ?, NULL, 1, 1)")
      .run(cid, src.name, JSON.stringify({ mcp: { native: true, server: src.slug, slug: src.slug } }));
    const insT = db.prepare("INSERT INTO mcp_tools (connector_id, name, description, read_only, destructive, input_schema, policy, decided, discovered_at) VALUES (?, ?, '', 1, 0, '{}', 'allow', 1, 1)");
    for (const t of src.tools) { try { insT.run(cid, t); } catch { /* repetida */ } }
  }
  // El hub de diseño, si está conectado de verdad: un conector de ejemplo con sus mismas herramientas (no se arranca nada).
  if (snapshot.design_hub) {
    const h = snapshot.design_hub;
    db.prepare("INSERT INTO connectors (id, name, type, scope, project_id, config, secret_env, enabled, created_at) VALUES ('map-hub', ?, 'mcp', 'shared', NULL, ?, NULL, 1, 1)")
      .run(h.name, JSON.stringify({ mcp: { native: true, server: h.slug, slug: h.slug } }));
    const ins = db.prepare("INSERT INTO mcp_tools (connector_id, name, description, read_only, destructive, input_schema, policy, decided, discovered_at) VALUES ('map-hub', ?, '', 1, 0, '{}', 'allow', 1, 1)");
    for (const t of h.tools) { try { ins.run(t); } catch { /* repetida */ } }
  }

  const out = [];
  const add = async (entry, fn) => out.push({ ...entry, ...(await traced(fn)) });
  const sampleNative = (writes) => ({ writes, index: new Map(), allowedTools: [], servers: [{ id: 'c1', name: 'Gestión', description: 'Tickets', tools: [{ name: 'ver', full: 'mcp__g__ver', write: false, description: 'Ver' }] }] });

  // Agentes de tickets (cada uno con su encargo de verdad).
  const agents = db.prepare("SELECT * FROM agents WHERE retired_at IS NULL AND kind != 'sub' ORDER BY department, name").all();
  let n = 0;
  for (const a of agents) {
    const tid = `map-t-${n++}`;
    db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, 'Revisar el backup', 'El backup de anoche falló.', 'todo', 'medium', ?, 'general', 1, 1)").run(tid, a.id);
    await add({ id: `agente:${a.id}`, name: a.name, group: a.kind === 'expert' ? 'Expertos' : a.department === 'Auditoría' || a.kind === 'auditor' ? 'Auditoría y revisión' : 'Agentes de tickets', agent_id: a.id, settings_key: a.id, kind: 'ticket', flows: ['Trabajar un ticket', 'Consultas de otros agentes'] }, async (rt) => {
      await runTicket(db, rt, tid);
      // Lo que se añade según el caso (con datos que activan cada rama).
      nativePromptLines(sampleNative(false));
      proposalPromptLines([{ slug: 'gestion', name: 'Gestión', tools: [{ name: 'crear_ticket', description: 'Crea', schema: 'titulo*' }] }]);
    });
  }

  // Chat del IT Manager.
  await add({ id: 'chat', name: 'Chat del IT Manager', group: 'IT Manager', agent_id: 'it-manager', settings_key: 'chat', kind: 'chat', flows: ['Conversaciones del chat'] }, async () => {
    const conv = { id: 'map-c', project_id: 'general', created_by: 'root' };
    nativePromptLines(sampleNative(false));
    return buildChatPrompt({ db, conv, history: [], message: 'hola, ¿qué tengo pendiente?', native: sampleNative(false), canQuery: true, catalog: [] });
  });
  await add({ id: 'chat.resumen', name: 'Resumen de la conversación (/compact)', group: 'IT Manager', agent_id: null, kind: 'call', flows: ['Chat: resumir lo antiguo'] }, () => compactPrompt({ previous: 'Resumen viejo', messages: [{ role: 'user', author: 'root', body: 'hola', created_at: 1 }], focus: '', db }));

  // Vigilancias: la revisión que comparten todas y el resumen corto de los avisos.
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('map-w', 'Mi correo', 'Revisa mi correo', 30, 1, 'root', 1, 1)").run();
  const watch = db.prepare("SELECT * FROM watches WHERE id = 'map-w'").get();
  await add({ id: 'vigilancias', name: 'Vigilancias del IT Manager (revisión)', group: 'IT Manager', agent_id: 'it-manager', settings_key: 'vigilancias', kind: 'watch', flows: (snapshot.watches ?? []).map((w) => `Vigilancia «${w.name}»`) }, () => buildWatchPrompt({ db, watch, known: ['k1'] }));
  db.prepare("INSERT INTO watch_items (id, watch_id, source_key, severity, title, summary, research, proposal, tickets, brief, created_at) VALUES ('map-i', 'map-w', 'k1', 'normal', 'Aviso', 'Algo pasa', '', 'Hacer algo', '[]', '{}', 1)").run();
  await add({ id: 'avisos.resumen', name: 'Resumen corto de los avisos', group: 'IT Manager', agent_id: null, kind: 'call', flows: ['Avisos: titular y qué hacer'] }, (rt) => backfillBriefs(db, rt, { username: 'root' }, {}));

  // Paneles.
  await add({ id: 'paneles', name: 'Paneles', group: 'Paneles', agent_id: null, kind: 'call', flows: ['Paneles en tickets, chat y avisos', '«Hazme un panel»'] }, () => ['ticket', 'chat', 'watch', 'make'].flatMap((w) => panelPromptLines(w, db)));

  // Recordatorios, Mi tiempo y Aprendizaje (con su llamada de verdad cuando se puede montar con datos de ejemplo).
  await add({ id: 'recordatorios', name: 'Recordatorios', group: 'Recordatorios', agent_id: null, kind: 'call', flows: ['Apuntar un recordatorio con una frase', 'Recordatorios en el chat'] }, (rt) => parseQuick(db, rt, USER, 'después de la quincena llamar a Marta por la migración', { env: {} }));
  await add({ id: 'mi-tiempo', name: 'Mi tiempo', group: 'Mi tiempo', agent_id: null, kind: 'call', flows: ['Imputar con una frase'] }, (rt) => parseText(db, USER, 'ayer 2 h con Vytrus revisando el backup', { runtime: rt, env: {} }));
  await add({ id: 'aprendizaje', name: 'Aprendizaje', group: 'Aprendizaje', agent_id: null, kind: 'call', flows: ['«Lo que sé de ti» en el chat'] }, async () => {
    const { prefChatLines } = await import('./userlearn.js');
    return prefChatLines(db, 'root', {});
  });

  // Revisión de diseños, subagentes y la propia pantalla.
  await add({ id: 'revision', name: 'Revisión de diseños', group: 'Auditoría y revisión', agent_id: null, kind: 'call', flows: ['Evaluar un diseño (cada dimensión y el resumen)'] }, () => {
    const review = { title: 'Diseño X', content: 'Un servidor web.', currency: 'EUR', budget_monthly: 500, context_notes: '' };
    return [buildDimensionPrompt('cost', review, [], db), buildDimensionPrompt('security', review, [], db),
      buildSummaryPrompt(review, { dimensions: { security: { status: 'done', score: 70 }, cost: { status: 'done', score: 80 }, architecture: { status: 'done', score: 90 }, reliability: { status: 'done', score: 60 }, infrastructure: { status: 'failed' } }, verdict: 'changes', overall: 75, incomplete: true }, [], null, db)].join('\n\n');
  });
  await add({ id: 'subagentes', name: 'Subagentes', group: 'Agentes de tickets', agent_id: null, kind: 'call', flows: ['Un agente crea un ayudante temporal'] }, () => {
    createSubagents(db, { ticket: db.prepare("SELECT * FROM tickets WHERE id = 'map-t-0'").get(), agent: db.prepare("SELECT * FROM agents WHERE id = 'it-manager'").get(), plan: [{ name: 'Ayudante', role: 'Ayuda con backups' }], env: {} });
    return db.prepare("SELECT system_prompt FROM agents WHERE kind = 'sub' AND name = 'Ayudante'").get()?.system_prompt ?? '';
  });
  await add({ id: 'redirigir', name: 'Redirigir un cambio propuesto', group: 'Agentes de tickets', agent_id: null, kind: 'call', flows: ['Una persona corrige un cambio propuesto'] }, () => redirectPromptLines({ decided_by: 'root', title: 'Cerrar', connector_name: 'Gestión', tool: 'editar', arguments: '{}', reason: 'r', note: 'n' }));
  await add({ id: 'mejorar', name: '«Mejorar con Claude»', group: 'Otros', agent_id: null, kind: 'call', flows: ['Cerebro: proponer una versión mejorada'] }, (rt) => improveText(db, rt, { kind: 'prompt', id: 'chat.estilo', text: defaultText('chat.estilo'), goal: 'más claro' }, { env: {} }));
  db.close();
  return out;
}

async function workerMain() {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const tmp = mkdtempSync(join(tmpdir(), 'teamit-mapa-'));
  process.env.TEAMIT_REQUIRE_AUDIT = '0';
  process.env.TEAMIT_WORKDIR = tmp;
  delete process.env.TEAMIT_DB;
  try {
    const entries = await build(JSON.parse(input || '{}'));
    process.stdout.write(JSON.stringify({ entries }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/* ================================================================ en Teamit */

/** El hub de diseño conectado (nombre y nombres de sus herramientas), para que el mapa lo enseñe como lo recibe cada agente. */
function hubSnapshot(db) {
  try {
    const h = findDesignHub(db);
    if (!h?.usable) return null;
    return { name: h.name, slug: h.slug || 'hub-diseno', tools: toolsOf(db, h.id).filter((t) => t.policy !== 'off').map((t) => t.name).slice(0, 600) };
  } catch { return null; }
}

/** Las fuentes de infraestructura conectadas (nombre y nombres de sus herramientas), para que el mapa las enseñe como las reciben. */
function infraSnapshot(db) {
  try {
    return connectedSources(db).map((s) => ({ name: s.name, slug: `infra-${s.source}`, tools: toolsOf(db, s.id).filter((t) => t.policy !== 'off').map((t) => t.name).slice(0, 300) }));
  } catch { return []; }
}

/** Lo que el proceso aparte necesita de la base real (sin credenciales ni datos de clientes). */
export function snapshotFor(db) {
  const all = (sql) => { try { return db.prepare(sql).all(); } catch { return []; } };
  return {
    agents: all("SELECT * FROM agents WHERE retired_at IS NULL AND kind != 'sub'"),
    prompt_versions: all('SELECT id, prompt_id, text, note, author, created_at, active FROM prompt_versions WHERE active = 1'),
    skill_docs: all('SELECT * FROM skill_docs'),
    agent_skill_docs: all('SELECT * FROM agent_skill_docs'),
    watches: all('SELECT id, name FROM watches ORDER BY name LIMIT 100'),
    design_hub: hubSnapshot(db),
    infra: infraSnapshot(db),
  };
}

export function runWorker(snapshot, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolveP, reject) => {
    const child = spawn(process.execPath, [WORKER], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TEAMIT_RUNTIME: 'mock' } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('El mapa tardó demasiado')); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`No se pudo montar el mapa: ${err.slice(-300)}`));
      try { resolveP(JSON.parse(out).entries); } catch { reject(new Error('El mapa no se pudo leer')); }
    });
    child.stdin.end(JSON.stringify(snapshot));
  });
}

/** Partes de las instrucciones del agente que no salen de getPrompt (van guardadas en el agente). */
function systemSegments(system, entry, skillsText) {
  const segs = [];
  const pre = defaultText('agentes.preambulo');
  let pos = 0;
  if (system.startsWith(pre)) { segs.push({ id: 'agentes.preambulo', start: 0, end: pre.length }); pos = pre.length; }
  for (const id of ['auditoria.reglas', 'revision.reglas']) {
    const t = defaultText(id);
    const i = system.indexOf(t);
    if (i >= 0) segs.push({ id, start: i, end: i + t.length });
  }
  const sk = skillsText ? system.lastIndexOf(skillsText) : -1;
  const ownEnd = sk > 0 ? sk : system.length;
  if (entry.agent_id && ownEnd > pos + 2) segs.push({ id: 'instrucciones', start: pos + 2, end: ownEnd, kind: 'instrucciones' });
  if (sk > 0) segs.push({ id: 'habilidades', start: sk, end: system.length, kind: 'habilidades' });
  return segs.sort((a, b) => a.start - b.start);
}

/** Dónde cae cada bloque en el texto (para pintar «Prompt completo»): busca en orden y sin solapes. */
export function segmentsOf(text, calls) {
  const segs = [];
  for (const c of calls) {
    if (!c.text || c.text.length < 8) continue;
    let from = 0;
    for (;;) {
      const i = text.indexOf(c.text, from);
      if (i < 0) break;
      if (!segs.some((s) => i < s.end && i + c.text.length > s.start)) { segs.push({ id: c.id, start: i, end: i + c.text.length }); break; }
      from = i + 1;
    }
  }
  return segs.sort((a, b) => a.start - b.start);
}

let cache = null;
const fingerprint = (db) => {
  const one = (sql) => { try { return JSON.stringify(db.prepare(sql).get()); } catch { return ''; } };
  return [one('SELECT COUNT(*) AS n, MAX(created_at) AS t, MAX(activated_at) AS a FROM prompt_versions'), one('SELECT COUNT(*) AS n, MAX(attached_at) AS t FROM agent_skill_docs'),
    one('SELECT COUNT(*) AS n, MAX(updated_at) AS t FROM skill_docs'), one("SELECT COUNT(*) AS n FROM agents WHERE retired_at IS NULL AND kind != 'sub'"), one('SELECT COUNT(*) AS n FROM watches'), JSON.stringify(hubSnapshot(db)), JSON.stringify(infraSnapshot(db))].join('|');
};

/** Las entradas del mapa tal como salen del proceso aparte (con caché mientras no cambie nada de lo que las forma). */
export async function rawMap(db, { fresh = false } = {}) {
  const fp = fingerprint(db);
  if (!fresh && cache?.fp === fp) return cache.entries;
  const entries = await runWorker(snapshotFor(db));
  cache = { fp, entries };
  return entries;
}

export function clearMapCache() { cache = null; }

const blockInfo = (id) => { try { const e = promptEntry(id); return { id, title: e.title, area: e.area, locked: e.locked, lock_reason: e.lock_reason }; } catch { return { id, title: id, area: 'Otros', locked: true, lock_reason: '' }; } };

/** El mapa listo para la pantalla: cada entrada con lo que le afecta, y el índice inverso («Lo usan»). */
export async function agentMap(db, extras = () => ({}), opts = {}) {
  const raw = await rawMap(db, opts);
  const entries = raw.map((e) => {
    const ids = [...new Set(e.calls.map((c) => c.id))];
    const sysSegs = e.system ? systemSegments(e.system, e, null) : [];
    for (const s of sysSegs) if (PROMPTS.has(s.id) && !ids.includes(s.id)) ids.unshift(s.id);
    return { id: e.id, name: e.name, group: e.group, kind: e.kind, agent_id: e.agent_id ?? null, settings_key: e.settings_key ?? null, flows: e.flows ?? [], error: e.error ?? null, blocks: ids.map(blockInfo), ...extras(e) };
  });
  const usedBy = {};
  for (const e of entries) for (const b of e.blocks) (usedBy[b.id] ??= []).push({ id: e.id, name: e.name });
  const unused = [...PROMPTS.keys()].filter((id) => !usedBy[id]).map((id) => ({ ...blockInfo(id), why: CONDITIONAL_BLOCKS[id] ?? null }));
  return { entries, used_by: usedBy, unused };
}

/** «Prompt completo» de una entrada: el encargo y las instrucciones montados con datos de ejemplo, con sus tramos. */
export async function fullPrompt(db, entryId, opts = {}) {
  const raw = await rawMap(db, opts);
  const e = raw.find((x) => x.id === entryId);
  if (!e) return null;
  return {
    id: e.id, name: e.name, prompt: e.prompt, system: e.system,
    prompt_segments: segmentsOf(e.prompt, e.calls).map((s) => ({ ...s, ...blockInfo(s.id) })),
    system_segments: systemSegments(e.system ?? '', e, null).map((s) => (PROMPTS.has(s.id) ? { ...s, ...blockInfo(s.id) } : s)),
  };
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === WORKER.toLowerCase()) {
  workerMain().catch((err) => { process.stderr.write(String(err?.stack ?? err)); process.exit(1); });
}
