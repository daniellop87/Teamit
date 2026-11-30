/**
 * Escaner determinista de disenos. No usa ningun modelo: detecta fallos tipicos
 * por reglas para que la evaluacion tenga una base fiable aunque el agente falle.
 * Una regla "presente" salta si el patron aparece afirmado (no precedido de una negacion);
 * una regla "ausente" salta si el diseno no menciona el tema.
 */

const NEGATION = /(?:\bno\b|\bnunca\b|\bnever\b|\bsin\b|\bevitar\b|\bbloquea\w*|\bdeny\b|\bdenegar\b|\bnot\b|\bprohib\w*|\bimpide\w*)[^.\n]{0,40}$/i;

function findAffirmed(text, regex) {
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  let m;
  while ((m = re.exec(text))) {
    const before = text.slice(Math.max(0, m.index - 60), m.index);
    if (!NEGATION.test(before)) return m[0].slice(0, 120);
    if (m[0].length === 0) re.lastIndex++;
  }
  return null;
}

const WORLD =
  '(?:0\\.0\\.0\\.0\\/0|::\\/0|cualquier\\s+ip|any\\s+ip|abiert[oa]s?\\s+a\\s+internet|open\\s+to\\s+(?:the\\s+)?internet|expuest[oa]s?\\s+a\\s+internet|publicly\\s+accessible)';
const SENSITIVE =
  '(?:\\b22\\b|\\bssh\\b|\\brdp\\b|\\b3389\\b|\\b3306\\b|\\b5432\\b|\\b1433\\b|\\bmysql\\b|\\bpostgres\\w*|\\bmongodb\\b|\\b27017\\b|\\b6379\\b|\\bredis\\b|\\bsmb\\b|\\b445\\b)';
const EXPOSED_SENSITIVE = new RegExp(
  `${WORLD}[^\\n]{0,80}?${SENSITIVE}|${SENSITIVE}[^\\n]{0,80}?${WORLD}`,
  'i',
);

const present = (dimension, severity, regex, title, detail, recommendation) => ({
  kind: 'present',
  dimension,
  severity,
  regex,
  title,
  detail,
  recommendation,
});

const absent = (dimension, severity, regex, title, detail, recommendation) => ({
  kind: 'absent',
  dimension,
  severity,
  regex,
  title,
  detail,
  recommendation,
});

const RULES = [
  present(
    'security',
    'critical',
    /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
    'Clave privada incluida en el diseno',
    'El documento contiene una clave privada en claro.',
    'Revocala y regenerala ya; guarda las claves en un gestor de secretos y nunca en documentos.',
  ),
  present(
    'security',
    'critical',
    /\bAKIA[0-9A-Z]{16}\b/,
    'Clave de acceso de AWS incluida en el diseno',
    'El documento contiene una access key de AWS.',
    'Desactiva y rota la clave; usa roles de IAM o un gestor de secretos.',
  ),
  present(
    'security',
    'high',
    /\b(?:password|passwd|contrase[nñ]a|pwd|secret|api[_-]?key|token)\s*[:=]\s*["']?(?!<|\$\{|\{\{|\*|x{3,}|changeme|example|placeholder|your|required|string|none|null|true|false|hashed?|bcrypt|argon|vault|secret)[^\s"'<>]{6,}/i,
    'Posible secreto en claro',
    'Hay una contrasena, token o clave con aspecto de valor real escrita en el diseno.',
    'Sustituyela por una referencia a un gestor de secretos y rota el valor si era real.',
  ),
  present(
    'security',
    'critical',
    /\badmin\s*[/:]\s*admin\b|\broot\s*[/:]\s*(?:root|toor|password)\b|\bcredenciales por defecto\b|\bdefault (?:credentials|passwords?)\b/i,
    'Credenciales por defecto',
    'El diseno usa credenciales por defecto o triviales.',
    'Cambia las credenciales antes de exponer el servicio y exige contrasenas unicas y MFA.',
  ),
  present(
    'security',
    'critical',
    EXPOSED_SENSITIVE,
    'Servicio sensible expuesto a internet',
    'SSH, RDP, una base de datos u otro servicio de administracion parece accesible desde cualquier IP.',
    'Restringe por origen, usa VPN o bastion con MFA y no publiques puertos de administracion.',
  ),
  present(
    'security',
    'high',
    /\bhttp:\/\/(?!localhost|127\.0\.0\.1|\[::1\])[\w.-]+|\btelnet\b|\bftp\b|\bsin\s+(?:cifrado|tls|ssl)\b|\bno\s+encryption\b|\bunencrypted\b/i,
    'Comunicaciones sin cifrar',
    'Se usan protocolos sin cifrado (HTTP, Telnet, FTP) o se indica que no hay cifrado.',
    'Usa TLS en todas las comunicaciones (HTTPS, SFTP, SSH) y desactiva los protocolos en claro.',
  ),
  present(
    'security',
    'high',
    /\b(?:sin|no)\s+(?:mfa|2fa|autenticaci[oó]n\s+(?:multifactor|de\s+dos\s+factores))\b|\b(?:password|contrase[nñ]a)\s+(?:only|[uú]nicamente|solo)\b|\bsin\s+autenticaci[oó]n\b|\bno\s+authentication\b|\bacceso\s+an[oó]nimo\b/i,
    'Autenticacion debil o inexistente',
    'El diseno no exige MFA o permite acceso sin autenticar.',
    'Exige MFA para todo acceso humano y autenticacion para cada servicio y API.',
  ),
  present(
    'security',
    'high',
    /windows\s+server\s+(?:2003|2008|2012)|ubuntu\s+(?:14|16|18)\.04|centos\s*[67]\b|\bpython\s*2(?:\.\d)?\b|windows\s+(?:xp|7)\b|\bphp\s*5\b|sql\s*server\s+(?:2008|2012)/i,
    'Software sin soporte del fabricante',
    'Se usan versiones que ya no reciben parches de seguridad.',
    'Planifica la migracion a una version con soporte y aisla el sistema hasta entonces.',
  ),
  present(
    'security',
    'high',
    /public\s+(?:bucket|blob|container|s3)|bucket\s+p[uú]blico|anonymous\s+read/i,
    'Almacenamiento publico',
    'El diseno deja almacenamiento accesible publicamente.',
    'Bloquea el acceso publico y sirve el contenido por URLs firmadas o una CDN con control de acceso.',
  ),
  present(
    'reliability',
    'high',
    /single\s+point\s+of\s+failure|\bspof\b|un\s+[uú]nic[oa]\s+(?:servidor|nodo|firewall|switch|dc|controlador)|single\s+(?:server|node|instance|vm)\b|una\s+sola\s+(?:instancia|vm|m[aá]quina)/i,
    'Punto unico de fallo',
    'Un componente critico no tiene redundancia.',
    'Anade redundancia (segundo nodo, clustering o failover) o documenta y acepta el riesgo con su RTO.',
  ),
  absent(
    'reliability',
    'medium',
    /backup|copias?\s+de\s+seguridad|respaldo|snapshot|restore|restaur/i,
    'No se mencionan copias de seguridad',
    'El diseno no describe como se protegen y se restauran los datos.',
    'Define copias 3-2-1, inmutables y con pruebas de restauracion periodicas.',
  ),
  absent(
    'reliability',
    'medium',
    /monitor|alert|observab|logging|\blogs?\b|prometheus|grafana|zabbix|datadog|nagios|siem/i,
    'No se mencionan monitorizacion ni logs',
    'El diseno no explica como se detectaran fallos ni incidentes.',
    'Incluye monitorizacion, alertas, logs centralizados y responsables de atenderlas.',
  ),
  absent(
    'reliability',
    'low',
    /\brto\b|\brpo\b|disaster|recuperaci[oó]n\s+ante|continuidad|failover|alta\s+disponibilidad|\bha\b/i,
    'RTO y RPO no definidos',
    'No se indica cuanto tiempo y cuantos datos se puede permitir perder.',
    'Acuerda RTO y RPO con el negocio y comprueba que el diseno los cumple.',
  ),
  absent(
    'security',
    'medium',
    /auth|mfa|2fa|\bsso\b|entra|azure\s+ad|oidc|oauth|saml|ldap|active\s+directory|identidad|login|keycloak|rbac/i,
    'No se describe la identidad ni el control de acceso',
    'El diseno no explica quien accede, como se autentica ni con que permisos.',
    'Describe autenticacion, roles y minimo privilegio para usuarios, administradores y servicios.',
  ),
  absent(
    'security',
    'medium',
    /cifrad|encrypt|\btls\b|\bssl\b|https|\bkms\b|\bvpn\b/i,
    'No se menciona el cifrado',
    'El diseno no indica si los datos se cifran en transito ni en reposo.',
    'Especifica TLS en transito, cifrado en reposo y donde se guardan las claves.',
  ),
  absent(
    'cost',
    'low',
    /coste|costo|\bcost\b|precio|price|budget|presupuesto|licencia|license|€|\$|\beur\b|\busd\b|\/mes|per\s+month|mensual/i,
    'Sin informacion economica',
    'El diseno no aporta datos de coste ni presupuesto, asi que la estimacion tendra confianza baja.',
    'Indica presupuesto, volumenes previstos y licencias existentes para afinar la estimacion.',
  ),
  absent(
    'architecture',
    'low',
    /usuarios|users|requests|peticiones|tr[aá]fico|traffic|volumen|volume|\bgb\b|\btb\b|\brps\b|\btps\b|concurren|capacidad|sizing|escala|scal/i,
    'Sin dimensionado de la carga',
    'No se indican usuarios, volumen de datos ni trafico esperado.',
    'Documenta la carga actual y prevista a 1 y 3 anos para validar escalabilidad y coste.',
  ),
];

/** Devuelve la lista de hallazgos automaticos del diseno. */
export function scanDesign(text) {
  const findings = [];
  for (const rule of RULES) {
    let hit;
    if (rule.kind === 'present') hit = findAffirmed(text, rule.regex);
    else hit = rule.regex.test(text) ? null : 'ausente';
    if (!hit) continue;
    findings.push({
      source: 'heuristic',
      dimension: rule.dimension,
      severity: rule.severity,
      title: rule.title,
      detail: rule.kind === 'present' ? `${rule.detail} Fragmento: "${hit}"` : rule.detail,
      recommendation: rule.recommendation,
    });
  }
  if (text.trim().length < 200) {
    findings.push({
      source: 'heuristic',
      dimension: 'architecture',
      severity: 'low',
      title: 'Diseno muy escueto',
      detail: 'El documento es muy corto; la evaluacion sera superficial.',
      recommendation: 'Amplia el diseno con componentes, flujos de datos, requisitos y restricciones.',
    });
  }
  return findings;
}
