// Las «funciones» de la IA: el ÚNICO sitio donde se registran las acciones que puede poner en una vista. La IA solo nombra
// un id y sus argumentos; lo que no está aquí se quita al validar. Lo comparten la pantalla y el servidor.
//
// Para añadir una acción desde otra rama, una llamada más al final de este fichero:
//
//   V.registerAction('gestion.pendiente.abrir', {
//     label: 'Abrir', desc: 'Abre lo que te espera en Gestión', args: { id: 'id' }, req: ['id'],
//     run: 'client', client: 'item', item: 'gestion' });
//
//   V.registerAction('equipo.reasignar', {
//     label: 'Reasignar', desc: 'Pasa un ticket a otra persona', args: { id: 'id', persona: 'id' }, req: ['id', 'persona'],
//     writes: true, confirm: '¿Reasignar el ticket {id}?',
//     run: 'api', endpoint: { method: 'POST', path: 'equipo/tickets/{id}/reasignar', body: { person_id: 'persona' } } });
//
// Reglas: una acción que escribe (writes: true) SIEMPRE enseña una confirmación visual con su texto antes de llamar (la voz
// nunca confirma); y llama a un endpoint que ya existe, con sus propias comprobaciones de permisos: aquí no se reimplementa
// nada. Gestión solo se toca por su conector, a través de los flujos de propuesta y aprobación que ya existen.
(function (V) {
  'use strict';
  const A = V.registerAction;

  /* ---------- ver y navegar (no escriben) ---------- */
  A('nav.open', { label: 'Abrir', desc: 'Ir a una pantalla de Teamit (route: hoy, bandeja, tablero, recordatorios, tiempo, calendario, conversacion, artefactos…; param opcional).',
    args: { route: 'route', param: 'text:120' }, req: ['route'], run: 'client', client: 'navigate' });
  A('nav.item', { label: 'Abrir', desc: 'Abrir una cosa concreta: kind ticket|aviso|recordatorio|conversacion|artefacto con su id.',
    args: { kind: 'enum:ticket|aviso|recordatorio|conversacion|artefacto', id: 'id' }, req: ['kind', 'id'], run: 'client', client: 'item' });
  A('link.open', { label: 'Abrir enlace', desc: 'Abrir un enlace permitido (ruta interna #/… o https de un host permitido).',
    args: { url: 'url' }, req: ['url'], run: 'client', client: 'link' });
  A('view.filter', { label: 'Filtrar', desc: 'Filtrar el bloque target por field = value (sin value, quita el filtro).',
    args: { target: 'id', field: 'key', value: 'text:60' }, req: ['target'], run: 'client', client: 'filter' });
  A('chat.ask', { label: 'Preguntar al IT Manager', desc: 'Abrir el chat del IT Manager con este texto como pregunta (la persona lo envía).',
    args: { text: 'text:1500' }, req: ['text'], run: 'client', client: 'chat' });
  A('clip.copy', { label: 'Copiar', desc: 'Copiar un texto (o, sin text, la vista entera como texto).',
    args: { text: 'long:8000', as: 'enum:text|markdown' }, run: 'client', client: 'copy' });
  A('data.csv', { label: 'Exportar CSV', desc: 'Descargar en CSV los datos del bloque target (una tabla o un gráfico).',
    args: { target: 'id', name: 'text:60' }, req: ['target'], run: 'client', client: 'csv' });
  A('view.print', { label: 'Imprimir o PDF', desc: 'Imprimir la vista o guardarla en PDF con el navegador.',
    args: {}, run: 'client', client: 'print' });

  /* ---------- guardar en Teamit (escriben: confirmación siempre) ---------- */
  A('vista.save', { label: 'Guardar en Mis artefactos', desc: 'Guardar esta vista como artefacto (kind document|report|checklist|onepager|comparison).',
    args: { kind: 'enum:document|report|checklist|onepager|comparison', title: 'text:120' }, writes: true, scope: 'teamit',
    confirm: '¿Guardar «{title}» en Mis artefactos?', run: 'client', client: 'save' });
  A('vista.pin', { label: 'Fijar', desc: 'Fijar esta vista arriba de Mis artefactos para tenerla a mano.',
    args: { title: 'text:120' }, writes: true, scope: 'teamit', confirm: '¿Fijar «{title}» en Mis artefactos?', run: 'client', client: 'pin' });
  A('reminder.create', { label: 'Apuntar recordatorio', desc: 'Crear un recordatorio tuyo (title, due AAAA-MM-DD o AAAA-MM-DDTHH:MM, note).',
    args: { title: 'text:200', due: 'datetime', note: 'text:1000', important: 'bool' }, req: ['title'], writes: true, scope: 'teamit',
    confirm: '¿Apuntar el recordatorio «{title}»?', run: 'api',
    endpoint: { method: 'POST', path: 'reminders', body: { title: 'title', note: 'note', important: 'important', due_at: { arg: 'due', as: 'ms' }, all_day: { arg: 'due', as: 'allday' } } } });

  /* ---------- avisos (los endpoints de la Bandeja) ---------- */
  A('aviso.accept', { label: 'Aceptar', desc: 'Aceptar un aviso (lo que propone el equipo se pone en marcha).', args: { id: 'id' }, req: ['id'],
    writes: true, scope: 'teamit', confirm: '¿Aceptar este aviso? El equipo pondrá en marcha lo que propone.', run: 'api', endpoint: { method: 'POST', path: 'watch/items/{id}/accept' } });
  A('aviso.dismiss', { label: 'Descartar', desc: 'Descartar un aviso.', args: { id: 'id' }, req: ['id'],
    writes: true, scope: 'teamit', confirm: '¿Descartar este aviso?', run: 'api', endpoint: { method: 'POST', path: 'watch/items/{id}/dismiss' } });
  A('aviso.snooze', { label: 'Posponer', desc: 'Posponer un aviso hasta una fecha (until AAAA-MM-DD o AAAA-MM-DDTHH:MM).', args: { id: 'id', until: 'datetime' }, req: ['id', 'until'],
    writes: true, scope: 'teamit', confirm: '¿Posponer este aviso hasta {until}?', run: 'api', endpoint: { method: 'POST', path: 'watch/items/{id}/snooze', body: { until: { arg: 'until', as: 'ms' } } } });

  /* ---------- tareas de Teamit ---------- */
  A('task.status', { label: 'Cambiar estado', desc: 'Cambiar el estado de una tarea de Teamit (backlog|todo|in_progress|review|done|blocked).',
    args: { id: 'id', status: 'enum:backlog|todo|in_progress|review|done|blocked' }, req: ['id', 'status'], writes: true, scope: 'teamit',
    confirm: '¿Pasar la tarea a «{status}»?', run: 'api', endpoint: { method: 'PATCH', path: 'tickets/{id}', body: { status: 'status' } } });
  A('task.priority', { label: 'Cambiar prioridad', desc: 'Cambiar la prioridad de una tarea de Teamit (low|medium|high|urgent).',
    args: { id: 'id', priority: 'enum:low|medium|high|urgent' }, req: ['id', 'priority'], writes: true, scope: 'teamit',
    confirm: '¿Cambiar la prioridad a «{priority}»?', run: 'api', endpoint: { method: 'PATCH', path: 'tickets/{id}', body: { priority: 'priority' } } });

  /* ---------- Mi tiempo: borradores (no imputan) ---------- */
  A('time.draft', { label: 'Preparar borrador de horas', desc: 'Dejar un BORRADOR de imputación (day AAAA-MM-DD, minutes, ticket_ref, description); no imputa nada.',
    args: { day: 'date', minutes: 'int:1:720', ticket_ref: 'text:40', description: 'text:500' }, req: ['day', 'minutes'], writes: true, scope: 'teamit',
    confirm: '¿Dejar un borrador de {minutes} min el {day}? No se imputa hasta que lo revises.', run: 'api',
    endpoint: { method: 'POST', path: 'time/entries', body: { day: 'day', minutes: 'minutes', ticket_ref: 'ticket_ref', description: 'description' } } });

  /* ---------- Gestión: solo propuestas y aprobaciones (por su conector, con el flujo que ya existe) ---------- */
  A('gestion.propose', { label: 'Preparar propuesta', desc: 'Pedir al IT Manager que prepare un cambio en Gestión como PROPUESTA para aprobar (no cambia nada hasta aprobarla).',
    args: { text: 'text:1500', project_id: 'id' }, req: ['text'], writes: true, scope: 'propuesta',
    confirm: '¿Pedir al IT Manager que lo prepare como propuesta? No se cambia nada en Gestión hasta que la apruebes.', run: 'api',
    endpoint: { method: 'POST', path: 'panels/decide', body: { accion: { value: 'proponer' }, texto: 'text', project_id: 'project_id' } } });
  A('change.apply', { label: 'Aprobar el cambio', desc: 'Aprobar un cambio propuesto por un agente (se ejecuta con el conector, tal como se propuso).',
    args: { id: 'id' }, req: ['id'], writes: true, scope: 'externo', confirm: '¿Aprobar y ejecutar este cambio en el sistema externo?', run: 'api', endpoint: { method: 'POST', path: 'changes/{id}/apply' } });
  A('change.dismiss', { label: 'Rechazar el cambio', desc: 'Rechazar un cambio propuesto.', args: { id: 'id' }, req: ['id'],
    writes: true, scope: 'teamit', confirm: '¿Rechazar este cambio propuesto?', run: 'api', endpoint: { method: 'POST', path: 'changes/{id}/dismiss' } });
  A('approval.approve', { label: 'Aprobar', desc: 'Aprobar el plan de un agente (solo responsables del proyecto).', args: { id: 'id', note: 'text:500' }, req: ['id'],
    writes: true, scope: 'externo', confirm: '¿Aprobar este plan? El agente lo ejecutará.', run: 'api', endpoint: { method: 'POST', path: 'approvals/{id}/approve', body: { note: 'note' } } });
  A('approval.reject', { label: 'Rechazar', desc: 'Rechazar el plan de un agente.', args: { id: 'id', note: 'text:500' }, req: ['id'],
    writes: true, scope: 'teamit', confirm: '¿Rechazar este plan?', run: 'api', endpoint: { method: 'POST', path: 'approvals/{id}/reject', body: { note: 'note' } } });

  /** Rellena el texto de confirmación con los argumentos ({arg}). */
  V.confirmText = function (def, args) {
    return String(def.confirm || '').replace(/\{(\w+)\}/g, (m, k) => (args && args[k] != null && typeof args[k] !== 'object' ? String(args[k]) : '…'));
  };

  /** La petición que hace una acción «api»: { method, path, body }. Los argumentos ya vienen validados. */
  V.actionRequest = function (def, args) {
    const ep = def.endpoint;
    const path = ep.path.replace(/\{(\w+)\}/g, (m, k) => encodeURIComponent(String(args[k] == null ? '' : args[k])));
    const body = {};
    for (const [k, src] of Object.entries(ep.body || {})) {
      if (src && typeof src === 'object' && 'value' in src) { body[k] = src.value; continue; }
      const arg = typeof src === 'string' ? src : src.arg;
      const v = args[arg];
      if (v === undefined || v === '') continue;
      if (src.as === 'ms') { const t = toMs(v); if (t != null) body[k] = t; }
      else if (src.as === 'allday') body[k] = /^\d{4}-\d{2}-\d{2}$/.test(String(v));
      else body[k] = v;
    }
    return { method: ep.method, path, body: ep.method === 'GET' ? undefined : body };
  };
  function toMs(v) {
    const s = String(v);
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(s);
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], m[4] != null ? +m[4] : 9, m[5] != null ? +m[5] : 0).getTime();
  }
})(typeof TeamitVista !== 'undefined' ? TeamitVista : (window.TeamitVista = window.TeamitVista || {}));
