// La pantalla de Teamit en el navegador: es la misma aplicación que Teamit de escritorio (desktop/ui/app.html y lo que
// carga), servida tal cual. En el navegador habla con el servidor con la cookie de sesión (desktop/ui/web.js); el código
// local del escritorio nunca pasa por aquí.
//
// Solo se sirve lo que la aplicación necesita: su página, sus .js y .css, y los iconos de public/. Las ventanas propias
// del escritorio (barra flotante, la mano, el panel…) no tienen sentido en un navegador y no se sirven.
import { extname, join, normalize, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const UI_DIR = join(ROOT, 'desktop', 'ui');
export const PUBLIC_DIR = join(ROOT, 'public');

// «/» y las direcciones de la web antigua llevan a la aplicación (el #/sección lo resuelve ella).
const APP_PAGES = new Set(['/', '/index.html', '/app.html']);
const UI_EXT = new Set(['.js', '.css']);
const PUBLIC_FILES = new Set(['favicon.ico', 'icon.svg', 'icon-192.png', 'icon-512.png', 'manifest.webmanifest']);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

export const contentType = (file) => MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';

/** Fichero que corresponde a una ruta del navegador, o null si no se sirve (fuera de la lista o fuera de su carpeta). */
export function webFile(pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return null; }
  if (rel.includes('\0') || rel.includes('\\')) return null; // la barra invertida no es una ruta en Linux: se rechaza en todas partes
  if (APP_PAGES.has(rel)) return join(UI_DIR, 'app.html');
  rel = rel.replace(/^\/+/, '');
  if (PUBLIC_FILES.has(rel)) return join(PUBLIC_DIR, rel);
  if (!UI_EXT.has(extname(rel).toLowerCase())) return null;
  const file = normalize(join(UI_DIR, rel));
  return file.startsWith(UI_DIR + sep) ? file : null;
}
