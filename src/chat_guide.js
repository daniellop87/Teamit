import { isNative, listMcp, mcpOf } from './mcp/registry.js';
import { webLinkLines } from './mcp/weblinks.js';

/**
 * Lo que el IT Manager sabe de la propia aplicación: qué hay en cada pantalla y cómo enlazarla. La interfaz convierte
 * los enlaces [texto](#/vista/...) en botones que llevan directamente allí, así la persona no tiene que buscar nada.
 */
const SECTIONS = [
  ['inicio', 'Hablar con el IT Manager', 'este chat.'],
  ['avisos', 'Avisos', 'lo que el equipo vigila por su cuenta (caducidades, alertas, cosas que se rompen) y lo que requiere atención.'],
  ['tickets', 'Tablero', 'tablero por columnas (Por revisar, Por hacer, En curso, Esperándote, Hecho) con los avisos y el trabajo de los agentes; se arrastran tarjetas y se aprueba desde ellas. Un ticket concreto: #/tickets/<id>.'],
  ['disenos', 'Evaluar diseños', 'diseños revisados por cinco especialistas (seguridad, coste, arquitectura, fiabilidad, infraestructura).'],
  ['aprobaciones', 'Aprobaciones', 'cambios en sistemas reales que esperan a que una persona los apruebe.'],
  ['resumen', 'Resumen', 'el estado general del proyecto.'],
  ['auditoria', 'Auditoría', 'auditorías de seguridad y sus hallazgos.'],
  ['maquinas', 'Laboratorio', 'máquinas virtuales desechables para probar cosas de verdad.'],
  ['memoria', 'Memoria del equipo', 'lo que el equipo ha aprendido y recuerda entre conversaciones.'],
  ['actividad', 'Actividad y gasto', 'qué ha hecho cada agente y cuánto ha costado.'],
  ['equipo', 'Agentes', 'los especialistas del equipo, su modelo de IA y su configuración.'],
  ['personas', 'Personas', 'el equipo humano: qué sabe cada técnico, su nivel, su carga en Gestión y si está hoy. Una ficha: #/personas/<id>; sugerir a quién dar algo y lo pendiente de asignar: #/personas/sugerencias.'],
  ['integraciones', 'Integraciones', 'conexiones con los sistemas de la empresa (Microsoft 365, Gestión, CMDB, BookStack…): activarlas, pegar sus credenciales y elegir qué herramientas puede usar el equipo. Una concreta: #/integraciones/<nombre-corto>, y su pestaña: /credenciales, /herramientas o /detalles.'],
];
const ADMIN_SECTIONS = [
  ['usuarios', 'Usuarios', 'quién puede entrar en Teamit y con qué papel.'],
  ['credenciales', 'Credenciales', 'el Vault: las claves que usan los agentes y las integraciones.'],
  ['entorno', 'Entorno', 'la cuenta de Claude, los modelos por defecto y la comprobación de que todo funciona.'],
];

/** Integraciones que la persona podría necesitar arreglar o consultar, con su enlace. */
function integrationLines(db, projectId) {
  const out = [];
  for (const c of listMcp(db).filter((x) => x.scope === 'shared' || x.project_id === projectId)) {
    const m = mcpOf(c);
    const link = `#/integraciones/${m.slug}`;
    if (m.auth_error) out.push(`- ${c.name} (${link}): SU SISTEMA RECHAZÓ LA CREDENCIAL al usar «${m.auth_error.tool}». Hay que pegar una nueva en ${link}/credenciales.`);
    else if (c.enabled) out.push(`- ${c.name} (${link}): activa${isNative(c) ? ', de la cuenta de Claude' : ''}.`);
  }
  return out.slice(0, 40);
}

export function teamitGuideLines(db, { admin = false, projectId = 'general' } = {}) {
  const sections = admin ? [...SECTIONS, ...ADMIN_SECTIONS] : SECTIONS;
  const integrations = integrationLines(db, projectId);
  return [
    'Teamit (la aplicación en la que habláis). Conoces sus pantallas y llevas a la persona a la que toca:',
    ...sections.map(([id, name, what]) => `- ${name} (#/${id}): ${what}`),
    '',
    'Enlaces directos: cuando hables de algo que la persona puede ver o hacer en Teamit (revisar un ticket, aprobar un cambio, pegar una credencial, activar una integración…), pon un enlace Markdown con la ruta: [Pegar la credencial de Gestión](#/integraciones/gestion-bandit/credenciales). La pantalla lo convierte en un botón que lleva allí. Usa solo rutas de esta lista; no inventes otras ni pongas direcciones http de Teamit.',
    'Si una herramienta de un sistema responde 401/403 o «credencial no válida», di claramente que ese sistema rechaza la credencial y enlaza a su pestaña de credenciales; no lo confundas con un fallo tuyo ni con falta de permisos en Teamit.',
    ...(integrations.length ? ['Integraciones ahora mismo:', ...integrations] : ['No hay integraciones activas: si hace falta un sistema, enlaza a #/integraciones.']),
    '',
    'Ponlo fácil: cuando hables de una incidencia, un proyecto, un correo o cualquier elemento concreto de otro sistema, pon también su enlace web [Abrir la incidencia 18600](https://…) para que la persona lo abra con un clic.',
    ...webLinkLines(db),
  ];
}
