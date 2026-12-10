/**
 * Fechas en castellano para los recordatorios, sin modelo: «mañana a las 10», «el viernes», «en 2 horas», «el 15 de enero»,
 * «la semana que viene», «cada lunes a las 9», «de lunes a viernes»… Lo que no entiende lo deja sin fecha (mejor sin fecha
 * que con una equivocada). Todo en la hora local del servidor, que es la del equipo de la persona.
 *
 * parseWhen(texto, ahora) → { found, due_at, all_day, repeat, title, spans }
 */

export const REPEATS = ['none', 'daily', 'weekly', 'monthly', 'weekdays'];
const DAY = 86_400_000;
const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const WORDS = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, quince: 15, veinte: 20, treinta: 30, cuarenta: 40, media: 0.5 };
const NUM = '(\\d{1,3}|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|quince|veinte|treinta|cuarenta|media)';
const HOUR = '(\\d{1,2}|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)';
const WD = '(lunes|martes|miercoles|jueves|viernes|sabado|domingo)';
const MON = `(${MONTHS.join('|')})`;
export const DEFAULT_HOUR = 9; // un día sin hora avisa a las 9:00

const num = (s) => (/^\d+$/.test(s) ? Number(s) : WORDS[s] ?? NaN);

/** Minúsculas y sin acentos, letra a letra: las posiciones siguen valiendo para el texto original. */
export function foldKeep(s) {
  let out = '';
  for (const c of String(s ?? '')) {
    const f = c.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    out += f.length === c.length ? f : c.length === 1 ? (f[0] ?? ' ') : ' '.repeat(c.length);
  }
  return out;
}

const at = (ms, h, m = 0) => { const d = new Date(ms); d.setHours(h, m, 0, 0); return d.getTime(); };
const addDays = (ms, n) => { const d = new Date(ms); d.setDate(d.getDate() + n); return d.getTime(); };
const startOf = (ms) => at(ms, 0, 0);
/** El próximo día de la semana `wd` (0 = domingo) estrictamente después de hoy (1 a 7 días). */
const nextWeekday = (now, wd) => addDays(startOf(now), ((wd - new Date(now).getDay() + 7) % 7) || 7);
/** Lunes de la semana que viene. */
const nextMonday = (now) => addDays(startOf(now), ((8 - new Date(now).getDay()) % 7) || 7);

function realDate(y, m, d) {
  const x = new Date(y, m - 1, d);
  return x.getFullYear() === y && x.getMonth() === m - 1 && x.getDate() === d ? x.getTime() : null;
}
/** Día y mes sin año: el próximo que llegue (hoy incluido). */
function upcoming(d, m, now) {
  const y = new Date(now).getFullYear();
  const t = realDate(y, m, d);
  if (t != null && t >= startOf(now)) return t;
  return realDate(y + 1, m, d);
}

/**
 * Lee la fecha, la hora y la repetición de un texto. `now` en ms.
 * spans: los trozos del texto que eran fecha (para quitarlos del título).
 */
export function parseWhen(text, now = Date.now()) {
  const src = String(text ?? '').slice(0, 1000);
  let work = foldKeep(src);
  const spans = [];
  const take = (re, fn) => {
    re.lastIndex = 0;
    const m = re.exec(work);
    if (!m) return false;
    const start = m.index + (m[0].length - m[0].trimStart().length);
    const ok = fn(m);
    if (ok === false) return false;
    spans.push([start, m.index + m[0].length]);
    work = work.slice(0, m.index) + ' '.repeat(m[0].length) + work.slice(m.index + m[0].length);
    return true;
  };
  const b = (s) => new RegExp(`(?<![\\p{L}\\d])${s}(?![\\p{L}\\d])`, 'u');

  let repeat = 'none', date = null, time = null, exact = null, weekday = null, monthDay = null, nextWeek = false;

  // Repetición.
  take(b('(de lunes a viernes|todos los dias laborables|cada dia laborable|los dias laborables|dias laborables|entre semana)'), () => { repeat = 'weekdays'; });
  if (repeat === 'none') take(b('(todos los dias|cada dia|a diario|diariamente)'), () => { repeat = 'daily'; });
  if (repeat === 'none') take(b(`(todos los|cada) ${WD}`), (m) => { repeat = 'weekly'; weekday = WEEKDAYS.indexOf(m[2]); });
  if (repeat === 'none') take(b('(cada semana|todas las semanas|semanalmente)'), () => { repeat = 'weekly'; });
  if (repeat === 'none') take(b('(?:el )?(?:dia )?(\\d{1,2}) de cada mes'), (m) => { repeat = 'monthly'; monthDay = Number(m[1]); });
  if (repeat === 'none') take(b('(cada mes|todos los meses|mensualmente)'), () => { repeat = 'monthly'; });

  // En un rato concreto: «en 2 horas», «dentro de media hora», «en 3 días».
  take(b(`(?:en|dentro de) ${NUM} (minutos?|mins?|horas?|h|dias?|semanas?|mes(?:es)?)`), (m) => {
    const n = num(m[1]);
    if (!Number.isFinite(n) || n <= 0) return false;
    const u = m[2];
    if (/^min/.test(u)) exact = now + Math.round(n * 60_000);
    else if (/^h/.test(u)) exact = now + Math.round(n * 3_600_000);
    else if (/^dia/.test(u)) date = addDays(startOf(now), Math.round(n));
    else if (/^semana/.test(u)) date = addDays(startOf(now), Math.round(n * 7));
    else { const d = new Date(startOf(now)); d.setMonth(d.getMonth() + Math.round(n)); date = d.getTime(); }
    return undefined;
  });
  take(b('(?:en|dentro de) una hora y media'), () => { exact = now + 90 * 60_000; });

  // Partes del día (antes que «mañana» = el día siguiente).
  let part = null;
  take(b('(por|de|a) la (manana|tarde|noche)'), (m) => { part = m[2]; });
  take(b('esta (manana|tarde|noche)'), (m) => { part = m[1]; date = startOf(now); });
  take(b('a primera hora'), () => { time = [8, 30]; });
  take(b('a (?:ultima hora|final del dia)'), () => { time = [18, 0]; });

  // Días con nombre.
  take(b('pasado manana'), () => { date = addDays(startOf(now), 2); });
  take(b('manana'), () => { date = addDays(startOf(now), 1); });
  take(b('hoy'), () => { date = startOf(now); });
  take(b('(la semana que viene|la proxima semana|la semana proxima|la otra semana)'), () => { nextWeek = true; });
  take(b('(el mes que viene|el proximo mes|el mes proximo)'), () => { const d = new Date(startOf(now)); d.setDate(1); d.setMonth(d.getMonth() + 1); date = d.getTime(); });
  take(b('(a |para )?(final|fin) de mes'), () => { const d = new Date(startOf(now)); d.setMonth(d.getMonth() + 1, 0); date = d.getTime(); });
  if (weekday == null) {
    take(b(`(?:el |este |esta |el proximo |el que viene )?${WD}(?: que viene| proximo| de la semana que viene)?`), (m) => {
      weekday = WEEKDAYS.indexOf(m[1]);
      if (/semana que viene/.test(m[0])) nextWeek = true;
    });
  }

  // Fechas escritas.
  take(b(`(?:el )?(?:dia )?(\\d{1,2}) de ${MON}(?: de(?:l)? (\\d{4}))?`), (m) => {
    const d = Number(m[1]), mo = MONTHS.indexOf(m[2]) + 1;
    const t = m[3] ? realDate(Number(m[3]), mo, d) : upcoming(d, mo, now);
    if (t == null) return false;
    date = t; return undefined;
  });
  take(/(?<![\d/.-])(\d{4})-(\d{2})-(\d{2})(?![\d])/, (m) => { const t = realDate(+m[1], +m[2], +m[3]); if (t == null) return false; date = t; return undefined; });
  take(/(?<![\d/.:-])(?:el )?(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\d/])/, (m) => {
    const d = +m[1], mo = +m[2];
    const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : null;
    const t = y ? realDate(y, mo, d) : upcoming(d, mo, now);
    if (t == null) return false;
    date = t; return undefined;
  });
  if (date == null && repeat !== 'monthly') {
    take(b('el dia (\\d{1,2})'), (m) => {
      const d = Number(m[1]);
      const n = new Date(now);
      let t = realDate(n.getFullYear(), n.getMonth() + 1, d);
      if (t == null || t < startOf(now)) { const x = new Date(n.getFullYear(), n.getMonth() + 1, 1); t = realDate(x.getFullYear(), x.getMonth() + 1, d); }
      if (t == null) return false;
      date = t; return undefined;
    });
  }

  // La hora.
  let meridiem = null;
  if (!time) {
    take(b(`a (?:las|la) ${HOUR}(?:(?::|\\.|h)(\\d{2}))?(?: ?h)?( y media| y cuarto| menos cuarto)?(?: (de la manana|de la tarde|de la noche|am|pm))?`), (m) => {
      let h = num(m[1]);
      let mi = m[2] ? Number(m[2]) : 0;
      if (!Number.isFinite(h) || h > 23 || mi > 59) return false;
      if (m[3] === ' y media') mi = 30; else if (m[3] === ' y cuarto') mi = 15; else if (m[3] === ' menos cuarto') { h -= 1; mi = 45; }
      meridiem = m[4] ?? null;
      time = [h, mi]; return undefined;
    });
  }
  if (!time) take(b('a(?:l)? mediodia'), () => { time = [12, 0]; });
  if (!time) take(/(?<![\d/.:-])(\d{1,2})[:.](\d{2})(?:\s?h)?(?![\d])/, (m) => { const h = +m[1], mi = +m[2]; if (h > 23 || mi > 59) return false; time = [h, mi]; return undefined; });
  if (!time) take(b('(\\d{1,2}) ?h'), (m) => { const h = +m[1]; if (h > 23) return false; time = [h, 0]; return undefined; });
  if (time) {
    let [h, mi] = time;
    const pm = meridiem === 'pm' || meridiem === 'de la tarde' || meridiem === 'de la noche' || ((part === 'tarde' || part === 'noche') && h < 12);
    if (pm && h < 12) h += 12;
    else if (!meridiem && !part && h >= 1 && h <= 7) h += 12; // «a las 5»: en horario de trabajo son las 17:00
    time = [h, mi];
  } else if (part) {
    time = part === 'manana' ? [9, 0] : part === 'tarde' ? [16, 0] : [20, 0];
  }

  // Juntarlo todo.
  let dueAt = null, allDay = false;
  if (exact != null) dueAt = exact;
  else {
    if (date == null && weekday != null) {
      date = nextWeek ? addDays(nextMonday(now), (weekday + 6) % 7) : nextWeekday(now, weekday);
      // «cada lunes a las 9» un lunes a las 8: hoy mismo.
      if (repeat !== 'none' && new Date(now).getDay() === weekday) {
        const today = at(now, ...(time ?? [DEFAULT_HOUR, 0]));
        if (today > now) date = startOf(now);
      }
    }
    if (date == null && nextWeek) date = nextMonday(now);
    if (date == null && repeat === 'monthly' && monthDay) {
      const n = new Date(now);
      let t = realDate(n.getFullYear(), n.getMonth() + 1, monthDay);
      if (t == null || at(t, ...(time ?? [DEFAULT_HOUR, 0])) <= now) { const x = new Date(n.getFullYear(), n.getMonth() + 1, 1); t = realDate(x.getFullYear(), x.getMonth() + 1, Math.min(monthDay, 28)); }
      date = t;
    }
    if (date == null && repeat === 'weekdays') {
      let d = startOf(now);
      if (at(d, ...(time ?? [DEFAULT_HOUR, 0])) <= now || [0, 6].includes(new Date(d).getDay())) d = addDays(d, 1);
      while ([0, 6].includes(new Date(d).getDay())) d = addDays(d, 1);
      date = d;
    }
    if (date == null && (repeat === 'daily' || repeat === 'weekly' || repeat === 'monthly') && !time) date = at(now, DEFAULT_HOUR) > now ? startOf(now) : addDays(startOf(now), 1);
    if (date != null) {
      if (time) dueAt = at(date, time[0], time[1]);
      else { dueAt = at(date, DEFAULT_HOUR); allDay = true; }
    } else if (time) {
      dueAt = at(now, time[0], time[1]);
      if (dueAt <= now) dueAt = addDays(dueAt, 1);
    }
  }
  const found = dueAt != null || repeat !== 'none';
  return { found, due_at: dueAt, all_day: allDay, repeat, title: titleOf(src, spans), spans };
}

const LEAD = /^(?:recu[eé]rdame|recordarme|recordar|acu[eé]rdate de|av[ií]same|ap[uú]ntame|apunta|anota|recordatorio)\b[:,]?\s*(?:(?:que|de|para)\s+)?/i;
/** El texto sin la fecha ni el «recuérdame»: «Llamar a Vytrus por la licencia». */
export function titleOf(src, spans = []) {
  let s = String(src ?? '');
  for (const [a, z] of [...spans].sort((x, y) => y[0] - x[0])) s = s.slice(0, a) + ' ' + s.slice(z);
  s = s.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 2; i++) s = s.replace(LEAD, '').replace(/^(?:que|de|para|a|y|,)\s+/i, '').trim();
  s = s.replace(/\s+(?:que|de|para|a|y|el|la|los|las)$/i, '').replace(/^[\s,;:.-]+|[\s,;:-]+$/g, '').replace(/\s+([,.;:])/g, '$1');
  return s ? s[0].toUpperCase() + s.slice(1) : '';
}

/** Siguiente vez de un recordatorio que se repite, ya pasado `now`. */
export function nextOccurrence(dueAt, repeat, now = Date.now()) {
  if (dueAt == null || !REPEATS.includes(repeat) || repeat === 'none') return null;
  const d0 = new Date(dueAt);
  const anchor = d0.getDate();
  let t = dueAt;
  for (let i = 0; i < 5000 && t <= now; i++) {
    const d = new Date(t);
    if (repeat === 'daily') d.setDate(d.getDate() + 1);
    else if (repeat === 'weekly') d.setDate(d.getDate() + 7);
    else if (repeat === 'weekdays') { do d.setDate(d.getDate() + 1); while ([0, 6].includes(d.getDay())); }
    else if (repeat === 'monthly') {
      const y = d.getFullYear(), m = d.getMonth() + 1;
      const last = new Date(y, m + 1, 0).getDate();
      d.setFullYear(y, m, Math.min(anchor, last));
    }
    t = d.getTime();
  }
  return t;
}

const pad = (n) => String(n).padStart(2, '0');
const REPEAT_LABEL = { daily: 'cada día', weekly: 'cada semana', monthly: 'cada mes', weekdays: 'de lunes a viernes' };
/** «Mañana, jueves 11 de diciembre, a las 10:00» · «Hoy a las 17:30» · «Viernes 12 de diciembre (todo el día)». */
export function describeDue(dueAt, allDay = false, repeat = 'none', now = Date.now()) {
  if (dueAt == null) return repeat !== 'none' ? REPEAT_LABEL[repeat] : 'Sin fecha';
  const d = new Date(dueAt);
  const diff = Math.round((startOf(dueAt) - startOf(now)) / DAY);
  const long = `${WEEKDAY_LABEL[d.getDay()]} ${d.getDate()} de ${MONTHS[d.getMonth()]}${d.getFullYear() !== new Date(now).getFullYear() ? ` de ${d.getFullYear()}` : ''}`;
  const day = diff === 0 ? 'Hoy' : diff === 1 ? `Mañana, ${long}` : diff === -1 ? `Ayer, ${long}` : long[0].toUpperCase() + long.slice(1);
  const hour = allDay ? ' (todo el día)' : ` a las ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return day + hour + (repeat && repeat !== 'none' ? `, ${REPEAT_LABEL[repeat]}` : '');
}
const WEEKDAY_LABEL = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

/** Una fecha AAAA-MM-DD (con hora o sin ella) de lo que devuelve una herramienta, en ms. */
export function toolDate(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v > 1e11 ? v : v > 1e9 ? v * 1000 : null;
  const s = String(v).trim();
  // Gestión da las fechas como segundos desde 1970 en texto, a veces con decimales: «1796928570.815831».
  if (/^\d{9,13}(\.\d+)?$/.test(s)) return toolDate(Math.round(Number(s) * (Number(s) > 1e11 ? 1 : 1000)));
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(s);
  if (m) {
    if (s.length > 10 && /Z|[+-]\d{2}:?\d{2}$/.test(s)) { const t = Date.parse(s); return Number.isFinite(t) ? t : null; }
    const t = realDate(+m[1], +m[2], +m[3]);
    return t == null ? null : m[4] ? at(t, +m[4], +m[5]) : t;
  }
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/.exec(s);
  if (m) { const t = realDate(+m[3], +m[2], +m[1]); return t == null ? null : m[4] ? at(t, +m[4], +m[5]) : t; }
  return null;
}
export const hasTime = (v) => /\d{1,2}:\d{2}/.test(String(v ?? '')) && !/T00:00(:00)?(\.0+)?Z?$/.test(String(v));
