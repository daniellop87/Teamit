/**
 * «Modo conversación»: qué se dice en voz alta de una respuesta del IT Manager.
 *
 * La respuesta escrita suele llevar tablas, listas, enlaces y propuestas. En voz solo se dice una versión hablada:
 *   1. si el IT Manager escribió un bloque ```voz, ese texto (limpio y recortado);
 *   2. si no, un resumen determinista: las 1 a 3 primeras frases, sin markdown, tablas, enlaces ni código, y
 *      «Te lo dejo en pantalla» cuando hay más.
 * Si la respuesta propone algo que necesita aprobación, se añade «Necesito que lo confirmes en pantalla»: la voz
 * nunca confirma un cambio.
 * Puro: no lee la base de datos ni llama a nadie.
 */

export const ON_SCREEN = 'Te lo dejo en pantalla.';
export const CONFIRM_ON_SCREEN = 'Necesito que lo confirmes en pantalla.';
export const SPOKEN_MAX_DEFAULT = 600;
const VOZ_BLOCK = /```voz[ \t]*\r?\n([\s\S]*?)```/i;
const VOZ_BLOCKS = /```voz[ \t]*\r?\n[\s\S]*?```/gi;

/** El texto del bloque ```voz, o null si no lo hay. */
export function extractVoz(output) {
  const m = VOZ_BLOCK.exec(String(output ?? ''));
  const t = m ? m[1].trim() : '';
  return t || null;
}

/** La respuesta sin los bloques ```voz. */
export const stripVoz = (text) => String(text ?? '').replace(VOZ_BLOCKS, '').trim();

/**
 * Texto para decir en voz alta: sin bloques de código, tablas, encabezados, viñetas, enlaces, URL sueltas, HTML, emojis
 * de marcado ni símbolos de markdown. Las líneas se unen en prosa.
 */
export function plainForSpeech(text) {
  const lines = String(text ?? '')
    .replace(/```[\s\S]*?(```|$)/g, '\n') // código (también un bloque sin cerrar)
    .split(/\r?\n/)
    .filter((l) => !/^\s*\|/.test(l)) // tablas
    .filter((l) => !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) // separadores
    .filter((l) => !/^\s{0,3}#{1,6}\s+/.test(l)) // encabezados: en voz sobran
    .map((l) => l
      .replace(/^\s*>\s?/, '') // citas
      .replace(/^\s*(?:[-*+•]|\d{1,2}[.)])\s+/, '') // viñetas y listas numeradas
      .trim())
    .filter(Boolean)
    // Cada línea es una idea: si no termina en signo de puntuación, se le pone punto para que la voz haga la pausa.
    .map((l) => (/[.!?…:;]$/.test(l) ? l : `${l}.`));
  return lines.join(' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // imágenes
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // enlaces: solo el texto
    .replace(/<[^>]{1,80}>/g, ' ') // etiquetas HTML
    .replace(/\bhttps?:\/\/\S+/gi, '') // URL sueltas
    .replace(/#\/[\w/%-]+/g, '') // enlaces internos de Teamit (#/tickets/…)
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|\s)[*_](\S[^*_]*?)[*_](?=\s|[.,;:!?]|$)/g, '$1$2') // cursiva
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/([.!?])\.+/g, '$1')
    .replace(/\(\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Parte un texto en frases (sin romper «p. ej.», números con punto ni abreviaturas de una letra). */
export function sentences(text) {
  const t = String(text ?? '').trim();
  if (!t) return [];
  const out = [];
  let start = 0;
  const re = /[.!?…]+(?=\s+|$)/g;
  let m;
  while ((m = re.exec(t))) {
    const end = m.index + m[0].length;
    const before = t.slice(Math.max(start, m.index - 4), m.index);
    // «p. ej.», «Sr.», «etc.» en medio de la frase: no cortan si lo siguiente va en minúscula.
    const next = t.slice(end).trimStart()[0] ?? '';
    if (/(\b[A-Za-zÁÉÍÓÚáéíóúñ]{1,3})$/.test(before) && m[0] === '.' && next && next === next.toLowerCase() && /[a-záéíóúñ]/.test(next)) continue;
    out.push(t.slice(start, end).trim());
    start = end;
  }
  if (start < t.length) out.push(t.slice(start).trim());
  return out.filter(Boolean);
}

/** Recorta a frases enteras sin pasar de `max` caracteres (si la primera ya es más larga, se corta en una palabra). */
export function clipSentences(text, max, maxSentences = Infinity) {
  const list = sentences(text);
  const out = [];
  let len = 0;
  for (const s of list) {
    if (out.length >= maxSentences) break;
    const add = (out.length ? 1 : 0) + s.length;
    if (len + add > max) break;
    out.push(s); len += add;
  }
  if (!out.length && list.length) {
    const cut = list[0].slice(0, Math.max(0, max - 1));
    const sp = cut.lastIndexOf(' ');
    return `${(sp > max * 0.5 ? cut.slice(0, sp) : cut).replace(/[,;:\s]+$/, '')}…`;
  }
  return out.join(' ');
}

/**
 * Lo que se dice en voz alta de una respuesta.
 *   output: la respuesta tal cual la escribió el modelo (puede traer el bloque ```voz).
 *   visible: lo que queda en pantalla (sin bloques). Si falta, se usa output sin bloques.
 *   needsConfirm: la respuesta propone algo que hay que aprobar (acciones): se pide confirmarlo en pantalla.
 *   maxChars: tope de lo que se dice (600 por defecto).
 * Devuelve { text, source: 'voz' | 'resumen', more } ('' si no hay nada que decir).
 */
export function spokenVersion({ output = '', visible = null, needsConfirm = false, maxChars = SPOKEN_MAX_DEFAULT } = {}) {
  const max = Math.max(60, Number(maxChars) || SPOKEN_MAX_DEFAULT);
  const confirm = needsConfirm ? ` ${CONFIRM_ON_SCREEN}` : '';
  const room = max - confirm.length;
  const voz = extractVoz(output);
  let text = '';
  let source = 'resumen';
  let more = false;
  if (voz) {
    source = 'voz';
    const plain = plainForSpeech(voz);
    text = plain.length > room ? clipSentences(plain, room) : plain;
  } else {
    const screen = visible ?? stripVoz(String(output ?? '').replace(/```[a-z]+[ \t]*\r?\n[\s\S]*?```/gi, ''));
    const plain = plainForSpeech(screen);
    const all = sentences(plain);
    const tail = ` ${ON_SCREEN}`;
    // Tablas, código o listas largas: lo importante está en pantalla aunque las frases quepan.
    const bullets = (String(screen).match(/^\s*(?:[-*+•]|\d{1,2}[.)])\s+/gm) ?? []).length;
    const rich = /^\s*\|/m.test(screen) || String(screen).includes('```') || bullets >= 3;
    text = clipSentences(plain, room - tail.length, 3);
    const said = sentences(text).length;
    more = rich || said < all.length;
    if (more && text) text += tail;
  }
  if (!text && !confirm) return { text: '', source, more };
  // Si ya pide confirmarlo en pantalla (lo dijo el modelo), no se repite.
  const already = /confirm\w* en (la )?pantalla/i.test(text);
  return { text: (already ? text : `${text}${confirm}`).trim(), source, more };
}
