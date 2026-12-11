// El catálogo de piezas de las vistas: para cada una, su esquema de props, una línea para la IA y ejemplos (los mismos que
// enseña la galería y que prueban los tests). Lo comparten la pantalla y el servidor. Las piezas se dibujan en render.js,
// charts.js y diagrams.js; aquí no hay nada de dibujo.
(function (V) {
  'use strict';
  const def = V.defineComponent;
  const B = 'blocks';
  const ITEMS = (obj, max, req) => ({ arr: { obj, req: req || [] }, max: max || V.LIMITS.items });
  const TONE = 'tone';
  const kpiItem = { label: 'text:60', value: 'cell:24', unit: 'text:12', delta: 'num', deltaLabel: 'text:40', good: 'enum:up|down', trend: { arr: 'num', max: 60 }, icon: 'icon', tone: TONE };

  /* ======================================================= Composición */

  def('grid', { family: 'layout', container: true, title: 'Rejilla', desc: 'Rejilla de 1 a 4 columnas que se adapta al ancho.',
    props: { columns: 'int:1:4', gap: 'enum:sm|md|lg', children: B }, req: ['children'],
    examples: [{ type: 'grid', props: { columns: 3, children: [
      { type: 'kpi', props: { label: 'Avisos abiertos', value: 12, delta: -3, good: 'down', deltaLabel: 'vs ayer' } },
      { type: 'kpi', props: { label: 'Horas hoy', value: 5.5, unit: 'h' } },
      { type: 'kpi', props: { label: 'SLA en riesgo', value: 2, tone: 'warn' } }] } }] });
  def('stack', { family: 'layout', container: true, title: 'Pila', desc: 'Bloques uno debajo de otro.',
    props: { gap: 'enum:sm|md|lg', align: 'enum:start|center|end|stretch', children: B }, req: ['children'],
    examples: [{ type: 'stack', props: { gap: 'sm', children: [{ type: 'heading', props: { text: 'Hoy', level: 3 } }, { type: 'paragraph', props: { text: 'Tres cosas te esperan.' } }] } }] });
  def('split', { family: 'layout', container: true, title: 'Dos partes', desc: 'Dos columnas con proporción (1:1, 2:1, 1:2, 3:1, 1:3).',
    props: { ratio: 'enum:1:1|2:1|1:2|3:1|1:3', children: B }, req: ['children'],
    check: (p) => (p.children && p.children.length !== 2 ? 'split necesita exactamente 2 columnas' : ''),
    examples: [{ type: 'split', props: { ratio: '2:1', children: [
      { type: 'paragraph', props: { text: 'A la izquierda, el detalle.' } },
      { type: 'callout', props: { tone: 'info', text: 'A la derecha, lo importante.' } }] } }] });
  def('section', { family: 'layout', container: true, title: 'Sección', desc: 'Sección con título, subtítulo e icono; se puede plegar.',
    props: { title: 'text:80', sub: 'text:160', icon: 'icon', collapsible: 'bool', collapsed: 'bool', children: B }, req: ['title', 'children'],
    examples: [{ type: 'section', props: { title: 'Backups', sub: 'Última noche', icon: 'shield', children: [{ type: 'status', props: { label: 'Todo correcto', tone: 'ok' } }] } }] });
  def('tabs', { family: 'layout', container: true, title: 'Pestañas', desc: 'Pestañas; cada una con sus bloques.',
    props: { tabs: ITEMS({ label: 'text:40', icon: 'icon', children: B }, 8, ['label', 'children']) }, req: ['tabs'],
    examples: [{ type: 'tabs', props: { tabs: [
      { label: 'Resumen', children: [{ type: 'paragraph', props: { text: 'Lo esencial.' } }] },
      { label: 'Detalle', children: [{ type: 'kv', props: { items: [{ label: 'Cliente', value: 'AGORA' }] } }] }] } }] });
  def('accordion', { family: 'layout', container: true, title: 'Acordeón', desc: 'Apartados plegables (uno o varios abiertos).',
    props: { items: ITEMS({ title: 'text:80', sub: 'text:120', open: 'bool', children: B }, 12, ['title', 'children']) }, req: ['items'],
    examples: [{ type: 'accordion', props: { items: [
      { title: '¿Qué ha pasado?', open: true, children: [{ type: 'paragraph', props: { text: 'El backup de anoche falló en PBS-02.' } }] },
      { title: '¿Qué propongo?', children: [{ type: 'steps', props: { items: [{ title: 'Revisar el datastore' }, { title: 'Relanzar la copia' }] } }] }] } }] });
  def('columns', { family: 'layout', container: true, title: 'Columnas con prioridad', desc: 'Columnas; las de prioridad baja se pliegan primero en pantallas estrechas.',
    props: { items: ITEMS({ priority: 'enum:high|normal|low', title: 'text:60', children: B }, 4, ['children']) }, req: ['items'],
    examples: [{ type: 'columns', props: { items: [
      { priority: 'high', title: 'Urgente', children: [{ type: 'compactlist', props: { items: [{ text: 'Caída VPN Vytrus', tone: 'danger' }] } }] },
      { priority: 'normal', title: 'Esta semana', children: [{ type: 'compactlist', props: { items: [{ text: 'Renovar certificados' }] } }] },
      { priority: 'low', title: 'Cuando puedas', children: [{ type: 'compactlist', props: { items: [{ text: 'Limpiar etiquetas' }] } }] }] } }] });
  def('actionbar', { family: 'layout', title: 'Barra de acciones', desc: 'Botones de las acciones del bloque; fija abajo si sticky.',
    props: { sticky: 'bool', align: 'enum:start|end|between', text: 'text:120' }, req: [],
    examples: [{ type: 'actionbar', props: { text: '¿Lo dejamos así?', align: 'between' }, actions: [
      { id: 'chat.ask', label: 'Preguntar al IT Manager', args: { text: 'Explícame el plan' } },
      { id: 'nav.open', label: 'Ver la bandeja', variant: 'primary', args: { route: 'bandeja' } }] }] });

  /* ======================================================= Texto */

  def('heading', { family: 'text', title: 'Título', desc: 'Título (nivel 1-3) con subtítulo e icono.',
    props: { text: 'text:120', level: 'int:1:3', sub: 'text:200', icon: 'icon' }, req: ['text'],
    examples: [{ type: 'heading', props: { text: 'Estado de la semana', sub: 'Del 7 al 11 de diciembre', level: 2, icon: 'calendar' } }] });
  def('paragraph', { family: 'text', title: 'Párrafo', desc: 'Texto con formato seguro (**negrita**, *cursiva*, `código`, listas, [enlaces](#/ruta)).',
    props: { text: 'md:4000', muted: 'bool', size: 'enum:sm|md|lg' }, req: ['text'],
    examples: [{ type: 'paragraph', props: { text: 'El **backup** de anoche terminó con *avisos*. Revisa la [Bandeja](#/bandeja).\n\n- Datastore al 91 %\n- 2 copias lentas' } }] });
  def('callout', { family: 'text', title: 'Aviso destacado', desc: 'Nota destacada: info, ok, warn o danger (con icono y texto, nunca solo color).',
    props: { tone: TONE, title: 'text:80', text: 'md:1200', icon: 'icon' }, req: ['text'],
    examples: [{ type: 'callout', props: { tone: 'warn', title: 'Caduca pronto', text: 'El certificado de **vpn.agora.es** caduca en 9 días.' } }] });
  def('quote', { family: 'text', title: 'Cita', desc: 'Cita literal (de un correo, un cliente…) con su autor.',
    props: { text: 'md:1200', cite: 'text:80' }, req: ['text'],
    examples: [{ type: 'quote', props: { text: 'Necesitamos la VPN operativa antes del lunes.', cite: 'Inés Fernández · DAKS' } }] });
  def('kv', { family: 'text', title: 'Clave y valor', desc: 'Lista de pares etiqueta: valor.',
    props: { items: ITEMS({ label: 'text:60', value: 'cell:200', tone: TONE, mono: 'bool' }, 30, ['label']), columns: 'int:1:2' }, req: ['items'],
    examples: [{ type: 'kv', props: { items: [{ label: 'Cliente', value: 'AGORA' }, { label: 'IP', value: '10.0.4.12', mono: true }, { label: 'Estado', value: 'Caído', tone: 'danger' }] } }] });
  def('deflist', { family: 'text', title: 'Definiciones', desc: 'Términos y su explicación.',
    props: { items: ITEMS({ term: 'text:80', def: 'md:600' }, 30, ['term', 'def']) }, req: ['items'],
    examples: [{ type: 'deflist', props: { items: [{ term: 'RPO', def: 'Cuántos datos puedes perder como mucho.' }, { term: 'RTO', def: 'Cuánto tardas en volver a funcionar.' }] } }] });
  def('code', { family: 'text', title: 'Código o comando', desc: 'Bloque de código o comando con botón de copiar.',
    props: { code: 'long:8000', lang: 'enum:text|powershell|bash|cmd|json|yaml|sql|ini|xml|js|python', title: 'text:80' }, req: ['code'],
    examples: [{ type: 'code', props: { lang: 'powershell', title: 'Ver el espacio libre', code: 'Get-PSDrive -PSProvider FileSystem | Select-Object Name, Free' } }] });
  def('steps', { family: 'text', title: 'Pasos', desc: 'Pasos numerados con estado (todo, doing, done, blocked).',
    props: { items: ITEMS({ title: 'text:120', text: 'md:400', status: 'enum:todo|doing|done|blocked' }, 20, ['title']) }, req: ['items'],
    examples: [{ type: 'steps', props: { items: [{ title: 'Avisar al cliente', status: 'done' }, { title: 'Ampliar el datastore', status: 'doing', text: '200 GB más' }, { title: 'Relanzar la copia', status: 'todo' }] } }] });
  def('checklist', { family: 'text', title: 'Lista de comprobación', desc: 'Casillas para marcar (solo en pantalla, no guarda nada).',
    props: { items: ITEMS({ text: 'text:160', done: 'bool' }, 40, ['text']), title: 'text:80' }, req: ['items'],
    examples: [{ type: 'checklist', props: { title: 'Antes del corte', items: [{ text: 'Copia completa verificada', done: true }, { text: 'Avisar a los usuarios' }, { text: 'Ventana aprobada por el cliente' }] } }] });
  def('why', { family: 'text', title: 'Por qué', desc: 'Explicación plegable de por qué se propone o enseña algo, con sus motivos y la fuente.',
    props: { title: 'text:80', text: 'md:1200', points: { arr: 'text:200', max: 8 }, source: 'text:120', open: 'bool' }, req: ['text'],
    examples: [{ type: 'why', props: { text: 'Te lo enseño porque el SLA vence hoy.', points: ['Ticket abierto hace 3 días', 'Cliente con contrato premium'], source: 'Gestión #14577' } }] });

  /* ======================================================= Datos */

  def('kpi', { family: 'data', title: 'Cifra clave', desc: 'Una cifra con su etiqueta, variación (delta, good=up|down) y tendencia.',
    props: kpiItem, req: ['label', 'value'], bind: 'value',
    examples: [{ type: 'kpi', props: { label: 'Tickets abiertos', value: 26, delta: 4, good: 'down', deltaLabel: 'esta semana', trend: [18, 19, 21, 20, 22, 24, 26], icon: 'ticket' } }] });
  def('stats', { family: 'data', title: 'Grupo de cifras', desc: 'De 2 a 6 cifras en fila.',
    props: { items: ITEMS(kpiItem, 6, ['label', 'value']) }, req: ['items'],
    examples: [{ type: 'stats', props: { items: [{ label: 'Abiertos', value: 26 }, { label: 'En curso', value: 8 }, { label: 'Cerrados hoy', value: 5, delta: 2, good: 'up' }, { label: 'SLA', value: '96 %', tone: 'ok' }] } }] });
  def('progress', { family: 'data', title: 'Progreso', desc: 'Barra de progreso (valor sobre máximo).',
    props: { label: 'text:80', value: 'num', max: 'num', unit: 'text:12', tone: TONE, sub: 'text:120' }, req: ['value'],
    examples: [{ type: 'progress', props: { label: 'Migración de buzones', value: 34, max: 50, sub: '34 de 50 buzones' } }] });
  def('meter', { family: 'data', title: 'Medidor', desc: 'Medidor semicircular con umbrales (warn, bad) y sentido (good=up|down).',
    props: { label: 'text:80', value: 'num', min: 'num', max: 'num', unit: 'text:12', warn: 'num', bad: 'num', good: 'enum:up|down' }, req: ['value'],
    examples: [{ type: 'meter', props: { label: 'Datastore PBS-02', value: 91, max: 100, unit: '%', warn: 80, bad: 90, good: 'down' } }] });
  def('sparkline', { family: 'data', title: 'Minigráfico', desc: 'Línea pequeña de tendencia, sin ejes.',
    props: { values: { arr: 'num', max: 120 }, label: 'text:60', unit: 'text:12' }, req: ['values'],
    examples: [{ type: 'sparkline', props: { label: 'CPU (24 h)', unit: '%', values: [22, 25, 31, 28, 40, 62, 55, 41, 33, 30, 29, 35] } }] });
  def('table', { family: 'data', title: 'Tabla', desc: 'Tabla con ordenar, filtrar, páginas y exportar a CSV. Columnas {key,label,type}; filas {clave: valor}.',
    props: { columns: ITEMS({ key: 'key', label: 'text:40', type: 'enum:text|num|date|status|tag|mono', align: 'enum:left|right|center' }, 12, ['key']),
      rows: { arr: { map: 'cell:200', max: 12 }, max: 200 }, sortable: 'bool', filterable: 'bool', pageSize: 'int:5:100', csv: 'bool', title: 'text:80', dense: 'bool' },
    req: ['rows'], bind: 'rows',
    examples: [{ type: 'table', props: { title: 'Tickets de AGORA', sortable: true, filterable: true, csv: true, pageSize: 5,
      columns: [{ key: 'ref', label: 'Nº', type: 'mono' }, { key: 'titulo', label: 'Título' }, { key: 'estado', label: 'Estado', type: 'status' }, { key: 'horas', label: 'Horas', type: 'num' }],
      rows: [{ ref: '14577', titulo: 'Migrar PBS', estado: 'Nuevo', horas: 0 }, { ref: '14580', titulo: 'Copias Proxmox', estado: 'En curso', horas: 3.5 }, { ref: '14602', titulo: 'VPN sede Reus', estado: 'Bloqueado', horas: 1 },
        { ref: '14615', titulo: 'Licencias M365', estado: 'Hecho', horas: 2 }, { ref: '14633', titulo: 'Firewall reglas', estado: 'En curso', horas: 4 }, { ref: '14640', titulo: 'Impresora planta 2', estado: 'Nuevo', horas: 0.5 }] } }] });
  def('list', { family: 'data', title: 'Lista', desc: 'Lista de elementos con título, subtítulo, meta, icono, insignia y ruta opcional.',
    props: { items: ITEMS({ title: 'text:120', sub: 'text:200', meta: 'text:60', icon: 'icon', tone: TONE, badge: 'text:24', link: 'url' }, 60, ['title']), title: 'text:80' }, req: ['items'], bind: 'rows',
    examples: [{ type: 'list', props: { items: [{ title: 'Backup PBS-02 con avisos', sub: 'AGORA · anoche', icon: 'shield', tone: 'warn', badge: 'Atención' }, { title: 'Renovar licencias M365', sub: 'Vytrus', meta: 'vence el 20', icon: 'key', link: '#/recordatorios' }] } }] });
  def('compactlist', { family: 'data', title: 'Lista compacta', desc: 'Lista de una línea por elemento.',
    props: { items: ITEMS({ text: 'text:160', meta: 'text:40', tone: TONE }, 60, ['text']) }, req: ['items'], bind: 'rows',
    examples: [{ type: 'compactlist', props: { items: [{ text: 'Reunión con DAKS', meta: '10:00' }, { text: 'Llamar a Vytrus', meta: '12:30', tone: 'warn' }, { text: 'Revisar backups', meta: '17:00' }] } }] });
  def('timeline', { family: 'data', title: 'Línea de tiempo', desc: 'Lo que pasó y lo que viene, por fechas.',
    props: { items: ITEMS({ date: 'datetime', title: 'text:120', text: 'text:240', tone: TONE, icon: 'icon' }, 40, ['date', 'title']) }, req: ['items'], bind: 'rows',
    examples: [{ type: 'timeline', props: { items: [{ date: '2026-12-01', title: 'Abierto el ticket', icon: 'ticket' }, { date: '2026-12-04', title: 'Primera copia fallida', tone: 'danger' }, { date: '2026-12-10', title: 'Ampliación aprobada', tone: 'ok' }, { date: '2026-12-15', title: 'Ventana de mantenimiento' }] } }] });
  def('agenda', { family: 'data', title: 'Agenda', desc: 'Agenda de día, semana o mes con eventos.',
    props: { mode: 'enum:day|week|month', date: 'date', events: ITEMS({ title: 'text:100', start: 'datetime', end: 'datetime', tone: TONE, allDay: 'bool' }, 80, ['title', 'start']) }, req: ['events'], bind: 'rows',
    examples: [{ type: 'agenda', props: { mode: 'week', date: '2026-12-07', events: [{ title: 'Reunión DAKS', start: '2026-12-07T10:00', end: '2026-12-07T11:00' }, { title: 'Visita AGORA', start: '2026-12-09T09:00', end: '2026-12-09T13:00', tone: 'info' }, { title: 'Corte VPN', start: '2026-12-11T20:00', end: '2026-12-11T22:00', tone: 'warn' }] } }] });
  def('kanban', { family: 'data', title: 'Tablero', desc: 'Columnas con tarjetas (solo lectura).',
    props: { columns: ITEMS({ title: 'text:40', tone: TONE, cards: ITEMS({ title: 'text:120', sub: 'text:120', tags: { arr: 'text:24', max: 4 }, tone: TONE }, 30, ['title']) }, 6, ['title']) }, req: ['columns'],
    examples: [{ type: 'kanban', props: { columns: [
      { title: 'Por hacer', cards: [{ title: 'Renovar certificado', tags: ['AGORA'] }, { title: 'Alta de usuario', sub: 'Vytrus' }] },
      { title: 'En curso', tone: 'info', cards: [{ title: 'Migrar PBS', tags: ['Proyecto'] }] },
      { title: 'Hecho', tone: 'ok', cards: [{ title: 'Revisar firewall' }] }] } }] });
  def('tree', { family: 'data', title: 'Árbol', desc: 'Jerarquía plegable (sedes, carpetas, OU…).',
    props: { items: 'tree', title: 'text:80' }, req: ['items'],
    examples: [{ type: 'tree', props: { items: [{ label: 'AGORA', icon: 'building', children: [{ label: 'Sede Reus', children: [{ label: 'FW-REUS', icon: 'shield', meta: 'FortiGate' }, { label: 'SW-01', icon: 'vm' }] }, { label: 'Sede Tarragona', children: [{ label: 'PBS-02', icon: 'vm', tone: 'warn' }] }] }] } }] });
  def('person', { family: 'data', title: 'Persona', desc: 'Ficha de una persona del equipo o del cliente.',
    props: { name: 'text:80', role: 'text:80', status: 'enum:available|busy|away|off', note: 'text:160', meta: ITEMS({ label: 'text:40', value: 'cell:120' }, 6, ['label']), tags: { arr: 'text:24', max: 6 } }, req: ['name'],
    examples: [{ type: 'person', props: { name: 'Marc Esteve', role: 'Técnico de sistemas', status: 'busy', note: 'En visita en AGORA hasta las 13:00', meta: [{ label: 'Carga', value: '6 tickets' }], tags: ['Proxmox', 'Redes'] } }] });
  def('ticket', { family: 'data', title: 'Ticket', desc: 'Tarjeta de un ticket o incidencia (ref = número de Gestión).',
    props: { ref: 'id', title: 'text:160', status: 'text:30', priority: 'enum:low|medium|high|urgent', client: 'text:60', assignee: 'text:60', due: 'date', sla: 'text:40', tone: TONE, link: 'url' }, req: ['title'],
    examples: [{ type: 'ticket', props: { ref: '14577', title: 'Migrar PBS a nuevo hardware', status: 'Nuevo', priority: 'high', client: 'AGORA', assignee: 'Marc Esteve', due: '2026-12-18', sla: 'vence en 2 días' } }] });
  def('project', { family: 'data', title: 'Proyecto', desc: 'Tarjeta de un proyecto con progreso y tareas.',
    props: { name: 'text:120', client: 'text:60', status: 'text:30', progress: 'num:0:100', due: 'date', owner: 'text:60', open: 'int:0', done: 'int:0', tone: TONE }, req: ['name'],
    examples: [{ type: 'project', props: { name: 'Migración a Microsoft 365', client: 'DAKS', status: 'En curso', progress: 64, due: '2027-01-30', owner: 'Daniel López', open: 9, done: 16 } }] });
  def('horizon', { family: 'data', title: 'Horizonte (vela)', desc: 'Tarjeta de un horizonte o vela de Gestión con etapa y riesgo.',
    props: { title: 'text:120', stage: 'text:40', client: 'text:60', owner: 'text:60', due: 'date', progress: 'num:0:100', risk: 'enum:low|medium|high' }, req: ['title'],
    examples: [{ type: 'horizon', props: { title: 'Plan de continuidad 2027', stage: 'Diseño', client: 'Vytrus', owner: 'Daniel López', due: '2027-03-31', progress: 30, risk: 'medium' } }] });
  def('client', { family: 'data', title: 'Cliente', desc: 'Tarjeta de un cliente con su salud.',
    props: { name: 'text:80', sector: 'text:60', contact: 'text:80', tickets: 'int:0', health: 'enum:ok|warn|bad', note: 'text:160', tags: { arr: 'text:24', max: 6 } }, req: ['name'],
    examples: [{ type: 'client', props: { name: 'AGORA', sector: 'Educación', contact: 'Inés Fernández', tickets: 26, health: 'warn', note: 'Backlog de proyectos parado desde verano', tags: ['Proxmox', 'M365'] } }] });
  def('avatars', { family: 'data', title: 'Grupo de personas', desc: 'Avatares en fila (con «+N»).',
    props: { people: ITEMS({ name: 'text:80' }, 30, ['name']), max: 'int:1:12', label: 'text:60' }, req: ['people'],
    examples: [{ type: 'avatars', props: { label: 'Asignados', max: 4, people: [{ name: 'Marc Esteve' }, { name: 'Laia Puig' }, { name: 'Daniel López' }, { name: 'Sara Gil' }, { name: 'Pau Roca' }] } }] });
  def('tags', { family: 'data', title: 'Etiquetas', desc: 'Etiquetas con color de la paleta.',
    props: { items: ITEMS({ text: 'text:32', color: 'color' }, 24, ['text']) }, req: ['items'],
    examples: [{ type: 'tags', props: { items: [{ text: 'Proxmox', color: 'c1' }, { text: 'Backup', color: 'c2' }, { text: 'Urgente', color: 'bad' }, { text: 'AGORA' }] } }] });
  def('status', { family: 'data', title: 'Estado', desc: 'Píldora de estado con icono y texto.',
    props: { label: 'text:60', tone: TONE, sub: 'text:120' }, req: ['label'],
    examples: [{ type: 'status', props: { label: 'Copias correctas', tone: 'ok', sub: 'Última comprobación hace 10 min' } }] });
  def('diff', { family: 'data', title: 'Antes y después', desc: 'Comparar un texto antes y después (líneas añadidas y quitadas).',
    props: { title: 'text:80', before: 'long:4000', after: 'long:4000' }, req: ['before', 'after'],
    examples: [{ type: 'diff', props: { title: 'Regla del firewall', before: 'permitir 0.0.0.0/0 → 3389\nregistrar: no', after: 'permitir 10.0.0.0/8 → 3389\nregistrar: sí' } }] });
  def('compare', { family: 'data', title: 'Comparativa', desc: 'Tabla para comparar opciones (columnas) por criterios (filas); highlight marca la recomendada.',
    props: { title: 'text:80', columns: { arr: 'text:40', max: 5 }, rows: ITEMS({ label: 'text:60', values: { arr: 'cell:80', max: 5 } }, 20, ['label']), highlight: 'int:0:4' }, req: ['columns', 'rows'],
    examples: [{ type: 'compare', props: { title: 'Opciones de copia', columns: ['PBS local', 'Wasabi', 'Azure Blob'], highlight: 0,
      rows: [{ label: 'Coste al mes', values: ['0 €', '35 €', '48 €'] }, { label: 'Restauración', values: ['Minutos', 'Horas', 'Horas'] }, { label: 'Fuera de la oficina', values: [false, true, true] }] } }] });
  def('empty', { family: 'data', title: 'Vacío', desc: 'Estado vacío con dibujo, título y texto.',
    props: { title: 'text:80', text: 'text:200', illustration: 'illus', icon: 'icon' }, req: ['title'],
    examples: [{ type: 'empty', props: { title: 'Nada pendiente', text: 'Cuando el equipo necesite algo de ti, aparecerá aquí.', icon: 'check' } }] });

  /* ======================================================= Gráficos (SVG propio) */

  const C = { title: 'text:80', sub: 'text:160', unit: 'text:12', height: 'enum:sm|md|lg', legend: 'bool', labels: 'bool' };
  const SERIES = { arr: { obj: { name: 'text:40', values: { arr: 'num', max: V.LIMITS.points }, color: 'color' }, req: ['name', 'values'] }, max: V.LIMITS.series };
  const CATS = { arr: 'text:40', max: V.LIMITS.points };
  const LV = ITEMS({ label: 'text:60', value: 'num', color: 'color' }, 40, ['label', 'value']);
  const ex = (type, props) => ({ type, props });

  def('chart.bar', { family: 'chart', title: 'Barras', desc: 'Barras: items {label,value} (una serie) o categories + series (grouped, stacked o percent); orientation vertical|horizontal.',
    props: Object.assign({ items: LV, categories: CATS, series: SERIES, orientation: 'enum:vertical|horizontal', mode: 'enum:grouped|stacked|percent', sort: 'bool' }, C), req: ['items'], reqOneOf: ['series'], bind: 'items',
    examples: [ex('chart.bar', { title: 'Tickets por cliente', items: [{ label: 'AGORA', value: 26 }, { label: 'DAKS', value: 14 }, { label: 'Vytrus', value: 9 }, { label: 'Reus Cat', value: 5 }] }),
      ex('chart.bar', { title: 'Horas por técnico', orientation: 'horizontal', unit: 'h', items: [{ label: 'Marc Esteve', value: 31.5 }, { label: 'Laia Puig', value: 28 }, { label: 'Sara Gil', value: 19 }] }),
      ex('chart.bar', { title: 'Tickets por semana', mode: 'grouped', categories: ['S1', 'S2', 'S3', 'S4'], series: [{ name: 'Abiertos', values: [12, 15, 9, 14] }, { name: 'Cerrados', values: [10, 13, 12, 11] }] }),
      ex('chart.bar', { title: 'Origen de los avisos', mode: 'stacked', categories: ['Lun', 'Mar', 'Mié', 'Jue', 'Vie'], series: [{ name: 'Correo', values: [5, 7, 4, 6, 3] }, { name: 'Teams', values: [2, 3, 5, 2, 4] }, { name: 'Gestión', values: [4, 2, 3, 5, 2] }] }),
      ex('chart.bar', { title: 'Reparto del tiempo', mode: 'percent', orientation: 'horizontal', categories: ['Semana 49', 'Semana 50'], series: [{ name: 'Proyectos', values: [18, 22] }, { name: 'Soporte', values: [14, 11] }, { name: 'Interno', values: [6, 5] }] })] });
  def('chart.line', { family: 'chart', title: 'Líneas', desc: 'Evolución en el tiempo: categories (eje x) + series; reference {value,label} para un límite.',
    props: Object.assign({ categories: CATS, series: SERIES, markers: 'bool', reference: { obj: { value: 'num', label: 'text:40' }, req: ['value'] } }, C), req: ['categories', 'series'], bind: 'series',
    examples: [ex('chart.line', { title: 'Tickets abiertos', categories: ['Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'], series: [{ name: 'AGORA', values: [8, 12, 15, 19, 22, 26] }, { name: 'DAKS', values: [10, 9, 11, 12, 13, 14] }], reference: { value: 20, label: 'Límite' } })] });
  def('chart.area', { family: 'chart', title: 'Áreas', desc: 'Área o áreas apiladas (stacked) en el tiempo.',
    props: Object.assign({ categories: CATS, series: SERIES, stacked: 'bool' }, C), req: ['categories', 'series'], bind: 'series',
    examples: [ex('chart.area', { title: 'Uso del datastore', unit: 'TB', categories: ['L', 'M', 'X', 'J', 'V', 'S', 'D'], series: [{ name: 'Usado', values: [4.1, 4.2, 4.4, 4.5, 4.7, 4.8, 4.9] }] }),
      ex('chart.area', { title: 'Horas por tipo', stacked: true, unit: 'h', categories: ['S46', 'S47', 'S48', 'S49', 'S50'], series: [{ name: 'Proyectos', values: [12, 15, 14, 18, 22] }, { name: 'Soporte', values: [16, 12, 15, 14, 11] }] })] });
  def('chart.donut', { family: 'chart', title: 'Anillo', desc: 'Un total repartido en 2 a 6 partes (lo demás va a «Otros»); center = texto del centro.',
    props: Object.assign({ items: LV, center: 'text:24' }, C), req: ['items'], bind: 'items',
    examples: [ex('chart.donut', { title: 'Avisos por origen', center: '42', items: [{ label: 'Correo', value: 18 }, { label: 'Teams', value: 11 }, { label: 'Gestión', value: 9 }, { label: 'CMDB', value: 4 }] })] });
  def('chart.pie', { family: 'chart', title: 'Tarta', desc: 'Tarta de 2 a 6 partes.',
    props: Object.assign({ items: LV }, C), req: ['items'], bind: 'items',
    examples: [ex('chart.pie', { title: 'Licencias asignadas', items: [{ label: 'E3', value: 120 }, { label: 'Business Premium', value: 64 }, { label: 'F3', value: 30 }] })] });
  def('chart.heatmap', { family: 'chart', title: 'Mapa de calor', desc: 'mode calendar (days {date,value}) o matrix (rows, cols, values[fila][col]).',
    props: Object.assign({ mode: 'enum:calendar|matrix', rows: { arr: 'text:30', max: 24 }, cols: { arr: 'text:30', max: 31 }, values: { arr: { arr: 'num', max: 31 }, max: 24 }, days: ITEMS({ date: 'date', value: 'num' }, 400, ['date', 'value']) }, C), req: [],
    check: (p) => (!(p.days && p.days.length) && !(p.values && p.values.length) && !(p.state && p.state !== 'ready') ? 'quitar: el mapa de calor no tiene datos' : ''),
    examples: [ex('chart.heatmap', { title: 'Avisos por día y hora', mode: 'matrix', rows: ['Lun', 'Mar', 'Mié', 'Jue', 'Vie'], cols: ['8h', '10h', '12h', '14h', '16h', '18h'], values: [[1, 4, 6, 2, 3, 1], [0, 3, 5, 4, 2, 0], [2, 6, 8, 3, 4, 1], [1, 2, 3, 2, 5, 2], [0, 1, 2, 1, 1, 0]] }),
      ex('chart.heatmap', { title: 'Horas imputadas', mode: 'calendar', unit: 'h', days: Array.from({ length: 35 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 3 + i)).toISOString().slice(0, 10), value: (i % 7 > 4) ? 0 : 4 + ((i * 7) % 5) })) })] });
  def('chart.scatter', { family: 'chart', title: 'Dispersión', desc: 'Puntos x/y (hasta 3 series) para ver relaciones.',
    props: Object.assign({ series: { arr: { obj: { name: 'text:40', points: ITEMS({ x: 'num', y: 'num', label: 'text:40' }, 200, ['x', 'y']) }, req: ['name', 'points'] }, max: 3 }, xLabel: 'text:40', yLabel: 'text:40' }, C), req: ['series'],
    examples: [ex('chart.scatter', { title: 'Horas frente a tickets', xLabel: 'Tickets', yLabel: 'Horas', series: [{ name: 'Clientes', points: [{ x: 26, y: 61, label: 'AGORA' }, { x: 14, y: 30, label: 'DAKS' }, { x: 9, y: 25, label: 'Vytrus' }, { x: 5, y: 8, label: 'Reus Cat' }, { x: 12, y: 18 }] }] })] });
  def('chart.histogram', { family: 'chart', title: 'Histograma', desc: 'Cómo se reparten unos valores (bins = número de tramos).',
    props: Object.assign({ values: { arr: 'num', max: 1000 }, bins: 'int:3:30' }, C), req: ['values'],
    examples: [ex('chart.histogram', { title: 'Tiempo hasta la primera respuesta', unit: 'h', bins: 8, values: [0.5, 1, 1.2, 2, 2.5, 3, 0.8, 1.5, 4, 6, 1, 2, 2.2, 3.5, 7, 1.1, 0.9, 2.8, 5, 1.7] })] });
  def('chart.funnel', { family: 'chart', title: 'Embudo', desc: 'Etapas ordenadas que se van estrechando.',
    props: Object.assign({ items: LV }, C), req: ['items'], bind: 'items',
    examples: [ex('chart.funnel', { title: 'Avisos de la semana', items: [{ label: 'Detectados', value: 120 }, { label: 'Relevantes', value: 64 }, { label: 'Aceptados', value: 31 }, { label: 'Resueltos', value: 27 }] })] });
  def('chart.waterfall', { family: 'chart', title: 'Cascada', desc: 'Cómo se llega de un valor a otro sumando y restando (total=true para los subtotales).',
    props: Object.assign({ items: ITEMS({ label: 'text:40', value: 'num', total: 'bool' }, 30, ['label', 'value']) }, C), req: ['items'],
    examples: [ex('chart.waterfall', { title: 'Tickets abiertos en el mes', items: [{ label: 'Inicio', value: 30, total: true }, { label: 'Nuevos', value: 42 }, { label: 'Cerrados', value: -38 }, { label: 'Reabiertos', value: 3 }, { label: 'Fin', value: 37, total: true }] })] });
  def('chart.gantt', { family: 'chart', title: 'Gantt', desc: 'Tareas con inicio y fin (AAAA-MM-DD), progreso y grupo; today marca hoy.',
    props: Object.assign({ items: ITEMS({ label: 'text:60', start: 'date', end: 'date', progress: 'num:0:100', tone: TONE, group: 'text:40' }, 40, ['label', 'start', 'end']), today: 'date' }, C), req: ['items'], bind: 'rows',
    examples: [ex('chart.gantt', { title: 'Migración a M365', today: '2026-12-11', items: [{ label: 'Descubrimiento', start: '2026-11-23', end: '2026-12-04', progress: 100, group: 'Fase 1' }, { label: 'Piloto', start: '2026-12-07', end: '2026-12-18', progress: 60, group: 'Fase 1' }, { label: 'Oleada 1', start: '2026-12-21', end: '2027-01-08', group: 'Fase 2' }, { label: 'Oleada 2', start: '2027-01-11', end: '2027-01-29', group: 'Fase 2' }] })] });
  def('chart.treemap', { family: 'chart', title: 'Mapa de áreas', desc: 'Tamaño de cada parte de un todo con muchas partes.',
    props: Object.assign({ items: LV }, C), req: ['items'], bind: 'items',
    examples: [ex('chart.treemap', { title: 'Espacio por carpeta', unit: 'GB', items: [{ label: 'Proyectos', value: 820 }, { label: 'Contabilidad', value: 410 }, { label: 'RRHH', value: 160 }, { label: 'Marketing', value: 310 }, { label: 'Dirección', value: 90 }, { label: 'Otros', value: 60 }] })] });
  def('chart.bullet', { family: 'chart', title: 'Bala', desc: 'Valor frente a objetivo con tramos de referencia (ranges, 1-3 límites).',
    props: Object.assign({ items: ITEMS({ label: 'text:60', value: 'num', target: 'num', ranges: { arr: 'num', max: 3 }, max: 'num' }, 12, ['label', 'value']) }, C), req: ['items'],
    examples: [ex('chart.bullet', { title: 'Horas imputadas frente a objetivo', unit: 'h', items: [{ label: 'Marc', value: 31, target: 37.5, ranges: [20, 30, 40] }, { label: 'Laia', value: 38, target: 37.5, ranges: [20, 30, 40] }, { label: 'Sara', value: 19, target: 30, ranges: [15, 25, 35] }] })] });
  def('chart.radar', { family: 'chart', title: 'Radar', desc: 'Comparar perfiles en 3 a 8 ejes (axes) con series y max.',
    props: Object.assign({ axes: { arr: 'text:30', max: 8, min: 3 }, series: SERIES, max: 'num' }, C), req: ['axes', 'series'],
    examples: [ex('chart.radar', { title: 'Madurez de seguridad', max: 5, axes: ['Identidad', 'Correo', 'Equipos', 'Copias', 'Red', 'Formación'], series: [{ name: 'AGORA', values: [3, 4, 2, 2, 3, 1] }, { name: 'Objetivo', values: [4, 4, 4, 5, 4, 3] }] })] });
  def('chart.sankey', { family: 'chart', title: 'Flujos', desc: 'Flujos entre etapas (nodes {id,label}, links {from,to,value}).',
    props: Object.assign({ nodes: ITEMS({ id: 'id', label: 'text:40' }, 24, ['id']), links: ITEMS({ from: 'id', to: 'id', value: 'num' }, 60, ['from', 'to', 'value']) }, C), req: ['nodes', 'links'],
    examples: [ex('chart.sankey', { title: 'De dónde vienen y adónde van los avisos', nodes: [{ id: 'mail', label: 'Correo' }, { id: 'teams', label: 'Teams' }, { id: 'ok', label: 'Aceptados' }, { id: 'no', label: 'Descartados' }, { id: 'tk', label: 'Ticket' }],
      links: [{ from: 'mail', to: 'ok', value: 12 }, { from: 'mail', to: 'no', value: 6 }, { from: 'teams', to: 'ok', value: 8 }, { from: 'teams', to: 'no', value: 3 }, { from: 'ok', to: 'tk', value: 15 }] })] });
  def('chart.multiples', { family: 'chart', title: 'Gráficos pequeños', desc: 'Un gráfico pequeño por serie (line, bar o area) con la misma escala.',
    props: Object.assign({ chart: 'enum:line|bar|area', categories: CATS, series: { arr: SERIES.arr, max: 12 }, columns: 'int:2:4' }, C), req: ['categories', 'series'],
    examples: [ex('chart.multiples', { title: 'Tickets por cliente', chart: 'area', categories: ['Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'], series: [{ name: 'AGORA', values: [8, 12, 15, 19, 22, 26] }, { name: 'DAKS', values: [10, 9, 11, 12, 13, 14] }, { name: 'Vytrus', values: [4, 6, 5, 7, 8, 9] }, { name: 'Reus Cat', values: [2, 3, 2, 4, 5, 5] }] })] });

  /* ======================================================= Diagramas (SVG con colocación automática) */

  const D = { title: 'text:80', sub: 'text:160' };
  const NODE = { id: 'id', label: 'text:40', sub: 'text:40', icon: 'icon', tone: TONE };
  def('diagram.flow', { family: 'diagram', title: 'Flujo', desc: 'Cajas y flechas por capas (direction LR|TB); kind start|end|step|decision|io.',
    props: Object.assign({ nodes: ITEMS(Object.assign({ kind: 'enum:start|end|step|decision|io' }, NODE), V.LIMITS.nodesDiagram, ['id', 'label']), edges: ITEMS({ from: 'id', to: 'id', label: 'text:30' }, V.LIMITS.edges, ['from', 'to']), direction: 'enum:LR|TB' }, D), req: ['nodes'],
    examples: [{ type: 'diagram.flow', props: { title: 'Cómo se atiende un aviso', direction: 'LR', nodes: [{ id: 'a', label: 'Llega un aviso', kind: 'start' }, { id: 'b', label: '¿Es urgente?', kind: 'decision' }, { id: 'c', label: 'Avisar ahora', tone: 'warn' }, { id: 'd', label: 'Resumen del día' }, { id: 'e', label: 'Hecho', kind: 'end' }],
      edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c', label: 'sí' }, { from: 'b', to: 'd', label: 'no' }, { from: 'c', to: 'e' }, { from: 'd', to: 'e' }] } }] });
  def('diagram.sequence', { family: 'diagram', title: 'Secuencia', desc: 'Mensajes entre participantes en orden (kind sync|reply|note).',
    props: Object.assign({ actors: ITEMS({ id: 'id', label: 'text:30', icon: 'icon' }, 8, ['id', 'label']), messages: ITEMS({ from: 'id', to: 'id', label: 'text:60', kind: 'enum:sync|reply|note' }, 40, ['from', 'to', 'label']) }, D), req: ['actors', 'messages'],
    examples: [{ type: 'diagram.sequence', props: { title: 'Aprobar un cambio', actors: [{ id: 'ia', label: 'IT Manager' }, { id: 'tu', label: 'Tú' }, { id: 'g', label: 'Gestión' }],
      messages: [{ from: 'ia', to: 'tu', label: 'Propone mover el ticket' }, { from: 'tu', to: 'ia', label: 'Aprueba en pantalla', kind: 'reply' }, { from: 'ia', to: 'g', label: 'mover_estado' }, { from: 'g', to: 'ia', label: 'Hecho', kind: 'reply' }] } }] });
  def('diagram.org', { family: 'diagram', title: 'Organigrama', desc: 'Jerarquía de personas o equipos (parent = id del superior).',
    props: Object.assign({ nodes: ITEMS(Object.assign({ parent: 'id' }, NODE), V.LIMITS.nodesDiagram, ['id', 'label']) }, D), req: ['nodes'],
    examples: [{ type: 'diagram.org', props: { title: 'Equipo de IT', nodes: [{ id: 'm', label: 'IT Manager', sub: 'Coordina', icon: 'spark' }, { id: 's', label: 'Sistemas', parent: 'm' }, { id: 'r', label: 'Redes', parent: 'm' }, { id: 'c', label: 'Seguridad', parent: 'm' }, { id: 's1', label: 'Backups', parent: 's' }, { id: 's2', label: 'Virtualización', parent: 's' }] } }] });
  def('diagram.network', { family: 'diagram', title: 'Red', desc: 'Topología de red con equipos de IT (kind internet|firewall|router|switch|server|vm|storage|wifi|laptop|desktop|printer|phone|cloud|database|backup|vpn).',
    props: Object.assign({ nodes: ITEMS(Object.assign({ kind: 'enum:internet|firewall|router|switch|server|vm|storage|wifi|laptop|desktop|printer|phone|cloud|database|backup|vpn' }, NODE), V.LIMITS.nodesDiagram, ['id', 'label']), links: ITEMS({ from: 'id', to: 'id', label: 'text:30', kind: 'enum:lan|wan|vpn|wifi' }, V.LIMITS.edges, ['from', 'to']) }, D), req: ['nodes'],
    examples: [{ type: 'diagram.network', props: { title: 'Sede Reus', nodes: [{ id: 'i', label: 'Internet', kind: 'internet' }, { id: 'fw', label: 'FW-REUS', kind: 'firewall', sub: 'FortiGate 60F' }, { id: 'sw', label: 'SW-01', kind: 'switch' }, { id: 'pve', label: 'PVE-01', kind: 'server' }, { id: 'pbs', label: 'PBS-02', kind: 'backup', tone: 'warn' }, { id: 'ap', label: 'AP planta 1', kind: 'wifi' }, { id: 'pc', label: 'Puestos', kind: 'desktop' }, { id: 'hq', label: 'Central', kind: 'cloud' }],
      links: [{ from: 'i', to: 'fw', kind: 'wan' }, { from: 'fw', to: 'sw' }, { from: 'sw', to: 'pve' }, { from: 'sw', to: 'pbs' }, { from: 'sw', to: 'ap' }, { from: 'sw', to: 'pc' }, { from: 'fw', to: 'hq', kind: 'vpn', label: 'IPsec' }] } }] });
  def('diagram.deps', { family: 'diagram', title: 'Dependencias', desc: 'Qué depende de qué (from depende de to); pocas cajas.',
    props: Object.assign({ nodes: ITEMS(NODE, 24, ['id', 'label']), edges: ITEMS({ from: 'id', to: 'id', label: 'text:30' }, 60, ['from', 'to']) }, D), req: ['nodes'],
    examples: [{ type: 'diagram.deps', props: { title: 'Qué cae si cae el AD', nodes: [{ id: 'ad', label: 'Active Directory', tone: 'danger' }, { id: 'dns', label: 'DNS' }, { id: 'erp', label: 'ERP' }, { id: 'vpn', label: 'VPN' }, { id: 'mail', label: 'Correo' }],
      edges: [{ from: 'dns', to: 'ad' }, { from: 'erp', to: 'ad' }, { from: 'vpn', to: 'ad' }, { from: 'erp', to: 'dns' }, { from: 'mail', to: 'dns' }] } }] });
  def('diagram.mindmap', { family: 'diagram', title: 'Mapa mental', desc: 'Una idea central con ramas y sub-ramas.',
    props: Object.assign({ root: 'text:40', branches: ITEMS({ label: 'text:40', children: ITEMS({ label: 'text:40' }, 6, ['label']) }, 8, ['label']) }, D), req: ['root', 'branches'],
    examples: [{ type: 'diagram.mindmap', props: { root: 'Migración M365', branches: [{ label: 'Correo', children: [{ label: 'Buzones' }, { label: 'DNS' }] }, { label: 'Ficheros', children: [{ label: 'SharePoint' }, { label: 'OneDrive' }] }, { label: 'Identidad', children: [{ label: 'Entra ID' }, { label: 'MFA' }] }, { label: 'Personas', children: [{ label: 'Formación' }] }] } }] });

  /* ======================================================= Interacción */

  const FIELD = { name: 'key', label: 'text:60', hint: 'text:160', required: 'bool', disabled: 'bool' };
  const OPTS = ITEMS({ value: 'text:60', label: 'text:60' }, 30, ['value']);
  def('button', { family: 'input', title: 'Botón', desc: 'Un botón que lanza la primera acción del bloque.',
    props: { label: 'text:48', icon: 'icon', variant: 'enum:primary|secondary|ghost|danger', size: 'enum:sm|md|lg', full: 'bool' }, req: ['label'],
    check: (p, b) => '',
    examples: [{ type: 'button', props: { label: 'Ver la bandeja', icon: 'inbox', variant: 'primary' }, actions: [{ id: 'nav.open', args: { route: 'bandeja' } }] }] });
  def('buttongroup', { family: 'input', title: 'Grupo de botones', desc: 'Un botón por acción del bloque.',
    props: { align: 'enum:start|center|end', size: 'enum:sm|md' }, req: [],
    examples: [{ type: 'buttongroup', props: {}, actions: [{ id: 'nav.open', label: 'Hoy', icon: 'home', args: { route: 'hoy' } }, { id: 'nav.open', label: 'Tablero', icon: 'board', args: { route: 'tablero' } }, { id: 'nav.open', label: 'Recordatorios', icon: 'bell', args: { route: 'recordatorios' } }] }] });
  def('splitbutton', { family: 'input', title: 'Botón con menú', desc: 'La primera acción en el botón y el resto en su menú.',
    props: { label: 'text:48', icon: 'icon', variant: 'enum:primary|secondary' }, req: ['label'],
    examples: [{ type: 'splitbutton', props: { label: 'Exportar', icon: 'download' }, actions: [{ id: 'clip.copy', label: 'Copiar como texto', args: { text: 'Resumen de la semana' } }, { id: 'chat.ask', label: 'Pedir un informe', args: { text: 'Hazme un informe de la semana' } }] }] });
  def('link', { family: 'input', title: 'Enlace', desc: 'Enlace a una ruta interna (#/…) o a un host permitido.',
    props: { label: 'text:80', url: 'url', icon: 'icon' }, req: ['label', 'url'],
    examples: [{ type: 'link', props: { label: 'Abrir recordatorios', url: '#/recordatorios', icon: 'bell' } }] });
  def('segmented', { family: 'input', title: 'Control segmentado', desc: 'Elegir una opción; filtra el bloque target por field.',
    props: { options: OPTS, value: 'text:60', target: 'id', field: 'key', label: 'text:40' }, req: ['options'],
    examples: [{ type: 'segmented', props: { label: 'Periodo', options: [{ value: 'dia', label: 'Día' }, { value: 'semana', label: 'Semana' }, { value: 'mes', label: 'Mes' }], value: 'semana' } }] });
  def('chips', { family: 'input', title: 'Filtros', desc: 'Chips para filtrar (multi para varios) el bloque target por field.',
    props: { options: OPTS, value: { arr: 'text:60', max: 30 }, multi: 'bool', target: 'id', field: 'key', label: 'text:40' }, req: ['options'],
    examples: [{ type: 'stack', props: { gap: 'sm', children: [
      { type: 'chips', props: { label: 'Estado', target: 'tk', field: 'estado', multi: true, options: [{ value: 'Nuevo' }, { value: 'En curso' }, { value: 'Hecho' }] } },
      { type: 'table', id: 'tk', props: { dense: true, columns: [{ key: 'titulo', label: 'Título' }, { key: 'estado', label: 'Estado', type: 'status' }], rows: [{ titulo: 'Migrar PBS', estado: 'Nuevo' }, { titulo: 'Copias', estado: 'En curso' }, { titulo: 'Licencias', estado: 'Hecho' }] } }] } }] });
  def('search', { family: 'input', title: 'Buscar', desc: 'Caja de búsqueda que filtra el bloque target (en todas sus columnas).',
    props: { placeholder: 'text:60', target: 'id', label: 'text:40' }, req: [],
    examples: [{ type: 'stack', props: { gap: 'sm', children: [
      { type: 'search', props: { placeholder: 'Buscar cliente…', target: 'cl' } },
      { type: 'compactlist', id: 'cl', props: { items: [{ text: 'AGORA' }, { text: 'DAKS' }, { text: 'Vytrus' }, { text: 'Reus Cat' }] } }] } }] });
  def('field.text', { family: 'input', title: 'Texto', desc: 'Campo de texto de una línea (pattern email|phone|ref).',
    props: Object.assign({ value: 'text:200', placeholder: 'text:80', maxLength: 'int:1:500', pattern: 'enum:email|phone|ref' }, FIELD), req: ['name', 'label'],
    examples: [{ type: 'field.text', props: { name: 'titulo', label: 'Qué tienes que recordar', placeholder: 'Llamar a Vytrus', required: true } }] });
  def('field.textarea', { family: 'input', title: 'Texto largo', desc: 'Campo de texto de varias líneas.',
    props: Object.assign({ value: 'long:2000', placeholder: 'text:80', maxLength: 'int:1:4000', rows: 'int:2:12' }, FIELD), req: ['name', 'label'],
    examples: [{ type: 'field.textarea', props: { name: 'nota', label: 'Nota', rows: 3, placeholder: 'Contexto para el técnico' } }] });
  def('field.number', { family: 'input', title: 'Número', desc: 'Campo numérico con mínimo, máximo y paso.',
    props: Object.assign({ value: 'num', min: 'num', max: 'num', step: 'num', unit: 'text:12' }, FIELD), req: ['name', 'label'],
    examples: [{ type: 'field.number', props: { name: 'minutos', label: 'Minutos', min: 5, max: 600, step: 5, value: 45, unit: 'min' } }] });
  def('field.select', { family: 'input', title: 'Desplegable', desc: 'Elegir una opción de una lista.',
    props: Object.assign({ options: OPTS, value: 'text:60', placeholder: 'text:60' }, FIELD), req: ['name', 'label', 'options'],
    examples: [{ type: 'field.select', props: { name: 'prioridad', label: 'Prioridad', value: 'medium', options: [{ value: 'low', label: 'Baja' }, { value: 'medium', label: 'Media' }, { value: 'high', label: 'Alta' }] } }] });
  def('field.multiselect', { family: 'input', title: 'Selección múltiple', desc: 'Elegir varias opciones.',
    props: Object.assign({ options: OPTS, value: { arr: 'text:60', max: 30 } }, FIELD), req: ['name', 'label', 'options'],
    examples: [{ type: 'field.multiselect', props: { name: 'clientes', label: 'Clientes', value: ['agora'], options: [{ value: 'agora', label: 'AGORA' }, { value: 'daks', label: 'DAKS' }, { value: 'vytrus', label: 'Vytrus' }] } }] });
  def('field.date', { family: 'input', title: 'Fecha', desc: 'Campo de fecha (AAAA-MM-DD).',
    props: Object.assign({ value: 'date', min: 'date', max: 'date' }, FIELD), req: ['name', 'label'],
    examples: [{ type: 'field.date', props: { name: 'dia', label: 'Día', value: '2026-12-14' } }] });
  def('field.time', { family: 'input', title: 'Hora', desc: 'Campo de hora (HH:MM).',
    props: Object.assign({ value: 'time', min: 'time', max: 'time' }, FIELD), req: ['name', 'label'],
    examples: [{ type: 'field.time', props: { name: 'hora', label: 'Hora', value: '09:30' } }] });
  def('field.checkbox', { family: 'input', title: 'Casilla', desc: 'Casilla de sí o no.',
    props: Object.assign({ value: 'bool', text: 'text:120' }, FIELD), req: ['name', 'label'],
    examples: [{ type: 'field.checkbox', props: { name: 'importante', label: 'Importante', text: 'Avisarme aunque esté en silencio' } }] });
  def('field.radio', { family: 'input', title: 'Opciones', desc: 'Elegir una opción entre pocas (botones de radio).',
    props: Object.assign({ options: OPTS, value: 'text:60' }, FIELD), req: ['name', 'label', 'options'],
    examples: [{ type: 'field.radio', props: { name: 'cuando', label: 'Cuándo', value: 'hoy', options: [{ value: 'hoy', label: 'Hoy' }, { value: 'manana', label: 'Mañana' }, { value: 'lunes', label: 'El lunes' }] } }] });
  def('field.switch', { family: 'input', title: 'Interruptor', desc: 'Encender o apagar algo (solo en el formulario).',
    props: Object.assign({ value: 'bool' }, FIELD), req: ['name', 'label'],
    examples: [{ type: 'field.switch', props: { name: 'resumen', label: 'Mandarme el resumen', value: true } }] });
  def('field.slider', { family: 'input', title: 'Deslizador', desc: 'Elegir un número en un rango.',
    props: Object.assign({ value: 'num', min: 'num', max: 'num', step: 'num', unit: 'text:12' }, FIELD), req: ['name', 'label'],
    examples: [{ type: 'field.slider', props: { name: 'umbral', label: 'Avisar a partir de', min: 50, max: 100, step: 5, value: 80, unit: '%' } }] });
  def('form', { family: 'input', container: true, title: 'Formulario', desc: 'Campos (field.*) y un botón que lanza la acción con {"$field":"nombre"} en sus args.',
    props: { title: 'text:80', submitLabel: 'text:40', children: B }, req: ['children'],
    examples: [{ type: 'form', props: { title: 'Nuevo recordatorio', submitLabel: 'Apuntar', children: [
      { type: 'field.text', props: { name: 'titulo', label: 'Qué', required: true, placeholder: 'Llamar a Vytrus' } },
      { type: 'field.date', props: { name: 'dia', label: 'Cuándo', required: true, value: '2026-12-14' } }] },
      actions: [{ id: 'reminder.create', args: { title: { $field: 'titulo' }, due: { $field: 'dia' } } }] }] });
  def('stepper', { family: 'input', container: true, title: 'Asistente', desc: 'Pasos de un asistente (cada uno con sus bloques); al acabar lanza la acción.',
    props: { steps: ITEMS({ title: 'text:60', children: B }, 8, ['title', 'children']), finishLabel: 'text:40' }, req: ['steps'],
    examples: [{ type: 'stepper', props: { finishLabel: 'Preguntar', steps: [
      { title: 'Qué pasa', children: [{ type: 'field.textarea', props: { name: 'que', label: 'Describe el problema', required: true } }] },
      { title: 'A quién afecta', children: [{ type: 'field.radio', props: { name: 'alcance', label: 'Alcance', value: 'uno', options: [{ value: 'uno', label: 'Una persona' }, { value: 'todos', label: 'Toda la oficina' }] } }] }] },
      actions: [{ id: 'chat.ask', args: { text: { $field: 'que' } } }] }] });
  def('confirm', { family: 'input', title: 'Confirmar', desc: 'Botón que pide confirmación (título y texto) antes de la acción.',
    props: { label: 'text:48', title: 'text:80', text: 'text:300', tone: TONE, icon: 'icon' }, req: ['label', 'text'],
    examples: [{ type: 'confirm', props: { label: 'Descartar el aviso', title: 'Descartar', text: 'No volverá a aparecer en tu bandeja.', tone: 'danger' }, actions: [{ id: 'clip.copy', args: { text: 'demo' } }] }] });
  def('toast', { family: 'input', title: 'Aviso breve', desc: 'Aviso abajo al abrir la vista (trigger mount) o con un botón.',
    props: { text: 'text:160', tone: 'enum:ok|bad|info', trigger: 'enum:mount|button', label: 'text:40' }, req: ['text'],
    examples: [{ type: 'toast', props: { text: 'Vista actualizada', tone: 'ok', trigger: 'button', label: 'Probar el aviso' } }] });
  def('help', { family: 'input', title: 'Ayuda', desc: 'Ayuda en línea: icono con explicación al pasar o al enfocar.',
    props: { text: 'text:300', label: 'text:60' }, req: ['text'],
    examples: [{ type: 'help', props: { label: '¿Qué es el SLA?', text: 'El tiempo máximo comprometido con el cliente para responder o resolver.' } }] });

  /* ======================================================= Iconos y dibujos */

  def('icon', { family: 'media', title: 'Icono', desc: 'Un icono del registro con su etiqueta.',
    props: { name: 'icon', size: 'enum:sm|md|lg', tone: TONE, label: 'text:60' }, req: ['name'],
    examples: [{ type: 'icon', props: { name: 'shield', size: 'lg', label: 'Seguridad' } }] });
  def('illustration', { family: 'media', title: 'Dibujo', desc: 'Un dibujo del registro (vacíos, éxito, error, bienvenida) con título y texto.',
    props: { name: 'illus', title: 'text:80', text: 'text:200', size: 'enum:sm|md|lg' }, req: ['name'],
    examples: [{ type: 'illustration', props: { name: 'todo-al-dia', title: 'Todo al día', text: 'No queda nada pendiente por hoy.' } }] });

  /* ======================================================= Artefactos */
  // Documentos que la IA puede producir y la persona guardar en «Mis artefactos». Son vistas como las demás.
  V.ARTIFACT_KINDS = {
    document: { label: 'Documento', icon: 'design', desc: 'Documento con texto y piezas del catálogo.' },
    report: { label: 'Informe', icon: 'activity', desc: 'Informe con cifras, gráficos y conclusiones.' },
    checklist: { label: 'Lista de comprobación', icon: 'check', desc: 'Pasos y casillas para seguir.' },
    onepager: { label: 'Resumen de una página', icon: 'list', desc: 'Lo esencial de un tema en una página.' },
    comparison: { label: 'Comparativa', icon: 'filter', desc: 'Opciones comparadas por criterios.' },
  };
})(typeof TeamitVista !== 'undefined' ? TeamitVista : (window.TeamitVista = window.TeamitVista || {}));
