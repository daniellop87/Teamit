/**
 * Niveles de autonomía de un proyecto: cuánto deja hacer la persona al equipo sin preguntar.
 *  - consultar: solo leen y proponen. No actúan nunca.
 *  - proponer: pueden actuar, pero cada plan y cada cambio en un sistema esperan tu aprobación.
 *  - confiar: los planes de prioridad baja y media se aprueban solos; lo alto y lo urgente te lo preguntan.
 *  - autonomo: los planes se aprueban solos y los cambios propuestos en sistemas externos se hacen solos.
 * Todo lo que se aprueba solo queda en el registro con quién lo decidió («autonomía»), igual que si lo hubieras aprobado tú.
 */
export const LEVELS = ['consultar', 'proponer', 'confiar', 'autonomo'];

export const LEVEL_TEXT = {
  consultar: 'Solo consultan: nunca actúan',
  proponer: 'Te piden permiso para todo',
  confiar: 'Lo de prioridad baja y media lo hacen solos; lo importante te lo preguntan',
  autonomo: 'Actúan solos, también en tus sistemas',
};

/** El nivel que de verdad rige: sin acciones permitidas, solo consultan. */
export function autonomyOf(project) {
  if (!project?.allow_actions) return 'consultar';
  return LEVELS.includes(project.autonomy) && project.autonomy !== 'consultar' ? project.autonomy : 'proponer';
}

export const autoApproves = (level, ticket) => level === 'autonomo' || (level === 'confiar' && ['low', 'medium'].includes(ticket?.priority));
export const autoAppliesChanges = (level) => level === 'autonomo';

/** Para guardar un nivel: también fija allow_actions, que es lo que miran las aprobaciones. */
export function autonomyFields(level) {
  if (!LEVELS.includes(level)) return null;
  return { autonomy: level, allow_actions: level === 'consultar' ? 0 : 1 };
}

/** Quien decide cuando decide la autonomía: puede hacer lo que haría el responsable del proyecto. */
export const AUTONOMY_USER = { id: 'autonomia', username: 'autonomía', role: 'admin' };
export const AUTONOMY_ACCESS = { admin: true, ids: null, can: () => true, role: () => 'manager', isManager: () => true, sql: () => ({ clause: '1 = 1', args: [] }) };
