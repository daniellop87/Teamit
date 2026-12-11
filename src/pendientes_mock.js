/**
 * Respuesta de demostración (runtime «mock») para la preparación de «Te esperan en Gestión»: elige la primera opción de la
 * lista del prompt y, si pide un valor, el primero de su lista. Sin modelo de verdad no se piensa nada: se dice.
 * Vive aparte (sin importar nada) para que runner.js la use sin ciclos.
 */
export function mockPendienteReply(prompt) {
  const text = String(prompt);
  const opt = /^- «([a-z_]+)»: ([^\n]*)$/m.exec(text);
  if (!opt) return 'Demostración: no hay opciones que elegir.';
  const [, key, rest] = opt;
  const valores = {};
  const val = /"(\w+)": uno de «([^»]+)»/.exec(rest);
  if (val) valores[val[1]] = val[2];
  const needsText = /Escribe en "texto"/.test(rest);
  const out = {
    opcion: key, valores,
    texto: needsText ? 'Texto de demostración: con un modelo de verdad aquí iría el motivo o la respuesta redactados.' : '',
    recomendacion: `Demostración: ${rest.replace(/\.?\s*(En "valores"|Escribe en "texto").*$/, '').trim().replace(/\.$/, '')}.`,
    porque: 'Propuesta de demostración (sin modelo de verdad): elige la primera opción válida. Con agentes reales, el especialista leería la incidencia y explicaría aquí por qué.',
    leido: ['Demostración: lo leído de Gestión está a la derecha, en «Lo que ha leído».'],
  };
  return 'Propuesta de demostración.\n\n```propuesta\n' + JSON.stringify(out) + '\n```';
}
