// La sesión de Claude (la cuenta con la que trabajan el IT Manager y los agentes): la tarjeta «La sesión de Claude ha
// caducado» con «Volver a conectar con Claude», la misma en el chat, en Hoy y en la Bandeja.
//
// Volver a conectar abre en este equipo una ventana con «claude auth login» (el navegador para entrar con tu cuenta):
// Teamit nunca ve ni guarda el token. Después se pregunta cada 5 segundos a /api/system/claude-auth?check=1 (que mira
// `claude auth status` y si el fichero de la sesión se ha reescrito) hasta ver la sesión de nuevo: «Conectado de nuevo».
(function () {
  const { h, ui, api } = TM;
  let watching = null; // una sola espera a la vez, la compartan las pantallas que la compartan
  const waiters = new Set();

  async function status(check) {
    return api('system/claude-auth' + (check ? '?check=1' + (check === 'force' ? '&force=1' : '') : '')).catch(() => ({ status: 'unknown', paused: false, can_fix: false }));
  }

  // Espera a que la sesión vuelva (hasta 5 minutos). Resuelve true si ha vuelto.
  function waitBack() {
    if (watching) return watching;
    watching = (async () => {
      try {
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 5000));
          const s = await status(true);
          if (s.status === 'ok') return true;
        }
        return false;
      } finally { watching = null; }
    })();
    return watching;
  }

  /** Abre la ventana para entrar y espera. `say(texto)` cuenta lo que pasa; resuelve true si se ha vuelto a conectar. */
  async function reconnect(say = () => {}) {
    try {
      await api('system/claude-login', { method: 'POST' });
      say('Se ha abierto una ventana y tu navegador: entra con tu cuenta de Claude. Esto se actualiza solo.');
    } catch (e) {
      // Ya estaba abierta (409): se sigue esperando igual. Otro fallo: se dice cómo hacerlo a mano.
      if (e.status !== 409) { say(e.message || 'No se ha podido abrir la ventana. Ejecuta «claude auth login» en una terminal de este equipo.'); throw e; }
      say('La ventana para entrar ya está abierta: búscala en la barra de tareas.');
    }
    const back = await waitBack();
    if (back) {
      TM.toast('Conectado de nuevo con Claude', { kind: 'ok' });
      for (const fn of [...waiters]) { try { fn(); } catch { /* una pantalla cerrada */ } }
      TM.emit('change');
    } else say('No he visto la sesión iniciada. Si ya has entrado, pulsa «Ya he entrado: comprobar».');
    return back;
  }

  /** Avisa cuando se vuelve a conectar (desde cualquier pantalla). Devuelve la función para dejar de escuchar. */
  function onBack(fn) { waiters.add(fn); return () => waiters.delete(fn); }

  /**
   * La tarjeta. o: { canFix, onRetry (Reintentar; si falta no sale), onBack (al volver a conectar), compact, paused }.
   */
  function card(o = {}) {
    const note = h('div', { class: 'small ca-note', role: 'status' });
    const say = (t) => { note.textContent = t; };
    const actions = h('div', { class: 'row wrap ca-acts' });
    if (o.canFix) {
      const go = ui.btn('Volver a conectar con Claude', { primary: true, small: !!o.compact, icon: 'out', onclick: async () => {
        go.disabled = true;
        try { if (await reconnect(say)) { say('Conectado de nuevo.'); o.onBack?.(); } } catch { /* ya se ha dicho */ } finally { go.disabled = false; }
      } });
      const check = ui.btn('Ya he entrado: comprobar', { small: true, ghost: true, onclick: async () => {
        const s = await status('force');
        if (s.status === 'ok') { TM.toast('Conectado de nuevo con Claude', { kind: 'ok' }); say('Conectado de nuevo.'); o.onBack?.(); for (const fn of [...waiters]) { try { fn(); } catch { /* */ } } }
        else say('Todavía no veo la sesión nueva. Termina de entrar en el navegador y, si te lo pide, pega el código en la ventana.');
      } });
      actions.append(go);
      if (o.onRetry) actions.append(ui.btn('Reintentar', { small: true, icon: 'refresh', onclick: () => o.onRetry() }));
      actions.append(check);
    } else {
      if (o.onRetry) actions.append(ui.btn('Reintentar', { small: true, icon: 'refresh', onclick: () => o.onRetry() }));
      say('Pide a un administrador de Teamit que vuelva a conectar con Claude (o que ejecute «claude auth login» en el equipo donde está instalado).');
    }
    const text = o.paused
      ? 'El IT Manager y los agentes no pueden responder hasta que vuelvas a entrar. Las vigilancias, el trabajo automático y lo que se prepara en segundo plano están en pausa: se reanudan solos.'
      : 'El IT Manager no ha podido responder porque tu sesión de Claude ha caducado. Vuelve a entrar y repito la pregunta.';
    return h('div', { class: 'ca-card' + (o.compact ? ' compact' : ''), role: 'alert' },
      h('div', { class: 'ca-ic' }, TM.icon('lock', 18)),
      h('div', { class: 'grow col', style: 'gap:6px' },
        h('b', null, 'La sesión de Claude ha caducado'),
        h('div', { class: 'small ca-text' }, text),
        actions, note));
  }

  /** La tarjeta de un conector: «La conexión con X ha caducado» y «Volver a conectar X» (Integraciones o Credenciales). */
  function connectorCard(c) {
    return h('div', { class: 'ca-card conn', role: 'status' },
      h('div', { class: 'ca-ic' }, TM.icon('key', 16)),
      h('div', { class: 'grow col', style: 'gap:6px' },
        h('b', null, c.title || ('La conexión con ' + c.name + ' ha caducado')),
        h('div', { class: 'small ca-text' }, 'He seguido sin ' + c.name + '. Vuelve a conectarlo para que la próxima respuesta cuente con sus datos.'),
        h('div', { class: 'row wrap ca-acts' }, ui.btn((c.action && c.action.label) || ('Volver a conectar ' + c.name), { small: true, icon: 'plug',
          onclick: () => { location.hash = (c.action && c.action.href) || '#/integraciones'; } }))));
  }

  /**
   * El aviso de Hoy y la Bandeja: solo mientras la sesión esté caducada y solo a quien puede arreglarlo. Devuelve el nodo
   * (vacío si no hace falta) y se quita solo al volver a conectar.
   */
  function notice() {
    const box = h('div', { class: 'ca-slot' });
    status(false).then((s) => {
      if (!s.paused || !s.can_fix) return;
      box.append(card({ canFix: true, paused: true, onBack: () => box.replaceChildren() }));
    });
    const off = onBack(() => { box.replaceChildren(); off(); });
    return box;
  }

  TM.claudeAuth = { status, reconnect, onBack, card, connectorCard, notice };
})();
