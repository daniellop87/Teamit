// Vistas en el servidor: carga el MISMO formato, catálogo, acciones e iconos que la pantalla (desktop/ui/app/vista/*.js),
// para validar con las mismas reglas en los dos lados. Esos ficheros son scripts clásicos que escriben en un objeto
// TeamitVista; aquí se ejecutan dentro de una función que recibe ese objeto (mismo contexto, sin tocar los globales).
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'ui', 'app', 'vista');
/** Los ficheros compartidos, en orden (los de dibujo, dom/charts/diagrams/render, son solo de la pantalla). */
export const SHARED_FILES = ['icons.js', 'spec.js', 'catalog.js', 'actions.js'];

function load() {
  const V = {};
  for (const f of SHARED_FILES) {
    const code = readFileSync(join(DIR, f), 'utf8');
    vm.runInThisContext('(function (TeamitVista) {' + code + '\n})', { filename: join(DIR, f) })(V);
  }
  return V;
}
export const V = load();

/** Hosts a los que puede enlazar una vista: Gestión y los de los conectores activos (su URL). */
export function allowedHosts(db) {
  const out = new Set(V.DEFAULT_HOSTS);
  try {
    for (const r of db.prepare('SELECT config FROM connectors WHERE enabled = 1').all()) {
      let c = {};
      try { c = JSON.parse(r.config || '{}'); } catch { c = {}; }
      for (const k of ['url', 'base_url', 'baseUrl', 'endpoint', 'server_url']) {
        if (typeof c[k] !== 'string') continue;
        try { const u = new URL(c[k]); if (u.protocol === 'https:') out.add(u.hostname.toLowerCase()); } catch { /* no es una URL */ }
      }
    }
  } catch { /* sin tabla de conectores */ }
  return [...out];
}

/** El contexto de validación para una persona: hosts, si es administradora y los proveedores que puede usar. */
export function vistaCtx(db, user, providers = null) {
  return { hosts: allowedHosts(db), isAdmin: user?.role === 'admin', providers: providers || undefined };
}

/** Valida una vista (nunca lanza). { ok, spec, issues }. */
export const validateVista = (raw, ctx) => V.validateVista(raw, ctx);

/**
 * El bloque ```vista de un texto (la respuesta del IT Manager): { vista, raw, issues } con la vista ya validada, o
 * { vista: null } si no hay o no vale. Si hay varios, cuenta el primero.
 */
export function extractVista(text, ctx) {
  const m = /```vista[ \t]*\r?\n([\s\S]*?)```/i.exec(String(text || ''));
  if (!m) return { vista: null, raw: null, issues: [] };
  const r = V.validateVista(m[1].trim(), ctx);
  return { vista: r.spec, raw: m[1], issues: r.issues };
}
/** Quita los bloques ```vista de un texto (lo que se lee en el chat va aparte). */
export const stripVista = (text) => String(text || '').replace(/```vista[ \t]*\r?\n[\s\S]*?```/gi, '').replace(/\n{3,}/g, '\n\n').trim();

/** Inventario del catálogo para la pantalla «Catálogo» y la herramienta ver_catalogo. */
export function catalogSummary() {
  const fam = {};
  for (const c of Object.values(V.COMPONENTS)) fam[c.family] = (fam[c.family] || 0) + 1;
  return {
    version: V.VERSION,
    families: Object.entries(V.FAMILIES).map(([id, label]) => ({ id, label, count: fam[id] || 0 })),
    components: Object.keys(V.COMPONENTS).length,
    actions: Object.keys(V.ACTIONS).length,
    icons: Object.keys(V.ICONS).length,
    illustrations: Object.keys(V.ILLUSTRATIONS).length,
    artifact_kinds: Object.entries(V.ARTIFACT_KINDS).map(([id, k]) => ({ id, label: k.label })),
  };
}
