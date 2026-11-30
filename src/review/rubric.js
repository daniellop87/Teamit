export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

/**
 * Dimensiones de evaluacion. Cada una la revisa un agente especialista con su
 * lista de comprobaciones. `weight` pondera la puntuacion global (suma 100).
 */
export const DIMENSIONS = {
  security: {
    label: 'Seguridad',
    agent_id: 'seguridad',
    weight: 30,
    checklist: [
      'Identidad y acceso: autenticacion fuerte (MFA), minimo privilegio, cuentas privilegiadas y de servicio, separacion de funciones',
      'Proteccion de datos: cifrado en transito y en reposo, gestion de secretos y claves, clasificacion y retencion',
      'Superficie de ataque: exposicion a internet, segmentacion de red, reglas de firewall, WAF, administracion remota',
      'Modelado de amenazas (STRIDE): suplantacion, manipulacion, repudio, fuga de informacion, denegacion de servicio, elevacion de privilegios',
      'Software y cadena de suministro: versiones sin soporte, parcheo, dependencias, imagenes, proveedores',
      'Deteccion y respuesta: logs de auditoria, alertas, retencion, plan de respuesta a incidentes',
      'Cumplimiento aplicable segun el contexto: RGPD/LOPDGDD, ENS, ISO 27001, NIS2',
    ],
  },
  cost: {
    label: 'Coste y precio',
    agent_id: 'finops',
    weight: 15,
    checklist: [
      'Licencias y suscripciones: modelo de licenciamiento, minimos, escalones y renovaciones',
      'Infraestructura y cloud: computo, almacenamiento, red y trafico de salida (egress), copias de seguridad',
      'Operacion: horas de administracion, soporte, formacion, guardias',
      'Seguridad y cumplimiento: EDR, SIEM, auditorias, pruebas de intrusion',
      'Costes unicos (implantacion, migracion) frente a recurrentes; TCO a 3 anos',
      'Como escala el coste con usuarios, datos o trafico; riesgo de sobrecoste',
      'Alternativas mas baratas, reservas y compromisos, ahorros posibles',
      'Comparacion con el presupuesto, si se indica',
    ],
  },
  architecture: {
    label: 'Arquitectura',
    agent_id: 'arquitecto',
    weight: 25,
    checklist: [
      'Adecuacion a los requisitos funcionales y no funcionales; decisiones tomadas y alternativas descartadas',
      'Modularidad, acoplamiento y limites entre componentes; diseno de APIs e integraciones',
      'Escalabilidad horizontal y vertical, cuellos de botella, gestion del estado',
      'Modelo de datos, consistencia, almacenamiento y estrategia de migracion',
      'Complejidad y mantenibilidad: sobredimensionado o infradimensionado para el problema',
      'Dependencias y dependencia de proveedor (lock-in); estandares abiertos; estrategia de salida',
      'Despliegue y entornos: CI/CD, configuracion como codigo, entornos de prueba',
    ],
  },
  reliability: {
    label: 'Fiabilidad y continuidad',
    agent_id: 'backups-monitor',
    weight: 15,
    checklist: [
      'Disponibilidad objetivo (SLA/SLO) y puntos unicos de fallo',
      'Copias de seguridad: regla 3-2-1, inmutabilidad, pruebas periodicas de restauracion',
      'RTO y RPO definidos y alcanzables; plan de recuperacion ante desastres y failover',
      'Monitorizacion, alertas, logs centralizados, capacidad y tendencias',
      'Runbooks, mantenimiento planificado y parcheo sin cortes',
      'Degradacion controlada ante fallos de dependencias',
    ],
  },
  infrastructure: {
    label: 'Infraestructura y redes',
    agent_id: 'sysadmin',
    weight: 15,
    checklist: [
      'Sistemas operativos y versiones con soporte; ciclo de vida del hardware',
      'Dimensionado de computo, memoria y almacenamiento frente a la carga esperada',
      'Red: segmentacion, DNS, DHCP, VPN, ancho de banda, latencia, conectividad entre sedes',
      'Identidad y directorio (Active Directory / Entra ID) cuando aplique',
      'Virtualizacion, contenedores o cloud: adecuacion y complejidad operativa',
      'Automatizacion e infraestructura como codigo; gestion de configuracion y parches',
      'Licenciamiento de plataforma y compatibilidades',
    ],
  },
};

export const DIMENSION_KEYS = Object.keys(DIMENSIONS);
