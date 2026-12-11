/** Comprobaciones basicas para URLs a las que el servidor envia datos (webhooks configurados por un administrador). */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

/** Metadatos de nube y direcciones link-local: nunca son un destino legitimo de un webhook (robo de credenciales de la maquina). */
export function isBlockedHost(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'metadata.google.internal' || h === 'metadata' || /^169\.254\./.test(h) || h === 'fd00:ec2::254' || h.startsWith('fe80:');
}

export const isLoopback = (hostname) => LOOPBACK.has(String(hostname).toLowerCase().replace(/^\[|\]$/g, ''));

/** Devuelve la URL ya analizada, o lanza un Error con el motivo si no es un destino aceptable. */
export function assertSafeUrl(value) {
  let u;
  try {
    u = new URL(value);
  } catch {
    throw new Error('no es una URL valida');
  }
  if (!['https:', 'http:'].includes(u.protocol)) throw new Error('debe ser http o https');
  if (isBlockedHost(u.hostname)) throw new Error('el destino no esta permitido (metadatos de nube o dirección link-local)');
  return u;
}

/** Un secreto solo viaja por HTTPS (o por loopback, para pruebas locales). */
export const canSendSecret = (u) => u.protocol === 'https:' || isLoopback(u.hostname);

/**
 * Servidores con los que habla la voz de Teamit (src/api_voice.js), siempre por HTTPS y con claves de uso interno:
 * ElevenLabs (transcribir y hablar) y Groq (transcribir). No se añaden a la red de los agentes aislados (sandbox.js):
 * esas claves nunca llegan a un agente.
 */
export const VOICE_HOSTS = Object.freeze(['api.elevenlabs.io', 'api.groq.com']);

/** Si una URL es un destino permitido de la voz: HTTPS y uno de VOICE_HOSTS. */
export function isVoiceUrl(value) {
  let u;
  try { u = new URL(value); } catch { return false; }
  return u.protocol === 'https:' && !u.username && !u.password && VOICE_HOSTS.includes(u.hostname.toLowerCase());
}
