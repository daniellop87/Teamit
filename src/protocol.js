/**
 * Protocolo de bloques: un agente anade al final de su respuesta bloques ```nombre con JSON.
 * Bloques: delegar, mejora, memoria, mensaje, subagente, habilidades.
 */
export function parseBlock(output, name) {
  const re = new RegExp('```' + name + '[ \\t]*\\r?\\n([\\s\\S]*?)```', 'i');
  const m = re.exec(output ?? '');
  if (!m) return [];
  try {
    const list = JSON.parse(m[1]);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export const parseDelegation = (o) => parseBlock(o, 'delegar');
export const parseImprovements = (o) => parseBlock(o, 'mejora');
export const parseMemories = (o) => parseBlock(o, 'memoria');
export const parseMessages = (o) => parseBlock(o, 'mensaje');
export const parseSubagents = (o) => parseBlock(o, 'subagente');
export const parseSkillsUsed = (o) => parseBlock(o, 'habilidades').filter((s) => typeof s === 'string');

/** Normaliza texto para comparar: minusculas, sin acentos ni espacios repetidos. */
export const norm = (s) =>
  String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
