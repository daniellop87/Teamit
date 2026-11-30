import { SEVERITIES } from './rubric.js';

const CONFIDENCE = ['low', 'medium', 'high'];

function extractJson(raw) {
  const text = String(raw ?? '');
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fenced) candidates.push(fenced[1]);
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates) {
    try {
      const value = JSON.parse(c);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      /* siguiente candidato */
    }
  }
  throw new Error('La respuesta del agente no contiene un JSON valido');
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function strList(v, maxItems, maxLen) {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => str(typeof x === 'string' ? x : String(x ?? ''), maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

function money(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/**
 * Valida y normaliza la respuesta de un agente de dimension.
 * Lanza un error si falta lo imprescindible (puntuacion; estimacion en la dimension de coste).
 */
export function parseAgentOutput(raw, dimension, defaultCurrency = 'EUR') {
  const data = extractJson(raw);
  const score = Number(data.score);
  if (!Number.isFinite(score)) throw new Error('Falta la puntuacion (score) en la respuesta del agente');

  const findings = (Array.isArray(data.findings) ? data.findings : [])
    .slice(0, 15)
    .map((f) => ({
      severity: SEVERITIES.includes(f?.severity) ? f.severity : 'medium',
      title: str(f?.title, 200),
      detail: str(f?.detail, 3000),
      recommendation: str(f?.recommendation, 3000),
    }))
    .filter((f) => f.title);

  const result = {
    score: Math.max(0, Math.min(100, Math.round(score))),
    summary: str(data.summary, 2000),
    findings,
    cost: null,
  };

  if (dimension === 'cost') {
    const c = data.cost;
    let low = money(c?.monthly_low);
    let high = money(c?.monthly_high);
    if (low === null || high === null) {
      throw new Error('Falta la estimacion de coste mensual (cost.monthly_low y cost.monthly_high)');
    }
    if (low > high) [low, high] = [high, low];
    const currency = /^[A-Za-z]{3}$/.test(c?.currency ?? '') ? c.currency.toUpperCase() : defaultCurrency;
    result.cost = {
      monthly_low: low,
      monthly_high: high,
      currency,
      confidence: CONFIDENCE.includes(c?.confidence) ? c.confidence : 'low',
      assumptions: strList(c?.assumptions, 15, 500),
      drivers: strList(c?.drivers, 15, 500),
      savings: strList(c?.savings, 15, 500),
    };
  }
  return result;
}
