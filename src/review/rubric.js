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
      'Identidad y acceso: autenticación fuerte (MFA), mínimo privilegio, cuentas privilegiadas y de servicio, separación de funciones',
      'Protección de datos: cifrado en tránsito y en reposo, gestión de secretos y claves, clasificación y retención',
      'Superficie de ataque: exposición a internet, segmentación de red, reglas de firewall, WAF, administración remota',
      'Modelado de amenazas (STRIDE): suplantación, manipulación, repudio, fuga de información, denegación de servicio, elevación de privilegios',
      'Software y cadena de suministro: versiones sin soporte, parcheo, dependencias, imágenes, proveedores',
      'Detección y respuesta: logs de auditoría, alertas, retención, plan de respuesta a incidentes',
      'Cumplimiento aplicable según el contexto: RGPD/LOPDGDD, ENS, ISO 27001, NIS2',
    ],
  },
  cost: {
    label: 'Coste y precio',
    agent_id: 'finops',
    weight: 15,
    checklist: [
      'Licencias y suscripciones: modelo de licenciamiento, mínimos, escalones y renovaciones',
      'Infraestructura y cloud: cómputo, almacenamiento, red y tráfico de salida (egress), copias de seguridad',
      'Operación: horas de administración, soporte, formación, guardias',
      'Seguridad y cumplimiento: EDR, SIEM, auditorías, pruebas de intrusión',
      'Costes únicos (implantación, migración) frente a recurrentes; TCO a 3 años',
      'Como escala el coste con usuarios, datos o tráfico; riesgo de sobrecoste',
      'Alternativas más baratas, reservas y compromisos, ahorros posibles',
      'Comparación con el presupuesto, si se indica',
    ],
  },
  architecture: {
    label: 'Arquitectura',
    agent_id: 'arquitecto',
    weight: 25,
    checklist: [
      'Adecuación a los requisitos funcionales y no funcionales; decisiones tomadas y alternativas descartadas',
      'Modularidad, acoplamiento y límites entre componentes; diseño de APIs e integraciones',
      'Escalabilidad horizontal y vertical, cuellos de botella, gestión del estado',
      'Modelo de datos, consistencia, almacenamiento y estrategia de migración',
      'Complejidad y mantenibilidad: sobredimensionado o infradimensionado para el problema',
      'Dependencias y dependencia de proveedor (lock-in); estándares abiertos; estrategia de salida',
      'Despliegue y entornos: CI/CD, configuración como código, entornos de prueba',
    ],
  },
  reliability: {
    label: 'Fiabilidad y continuidad',
    agent_id: 'backups-monitor',
    weight: 15,
    checklist: [
      'Disponibilidad objetivo (SLA/SLO) y puntos únicos de fallo',
      'Copias de seguridad: regla 3-2-1, inmutabilidad, pruebas periódicas de restauración',
      'RTO y RPO definidos y alcanzables; plan de recuperación ante desastres y failover',
      'Monitorización, alertas, logs centralizados, capacidad y tendencias',
      'Runbooks, mantenimiento planificado y parcheo sin cortes',
      'Degradación controlada ante fallos de dependencias',
    ],
  },
  infrastructure: {
    label: 'Infraestructura y redes',
    agent_id: 'sysadmin',
    weight: 15,
    checklist: [
      'Sistemas operativos y versiones con soporte; ciclo de vida del hardware',
      'Dimensionado de cómputo, memoria y almacenamiento frente a la carga esperada',
      'Red: segmentación, DNS, DHCP, VPN, ancho de banda, latencia, conectividad entre sedes',
      'Identidad y directorio (Active Directory / Entra ID) cuando aplique',
      'Virtualización, contenedores o cloud: adecuación y complejidad operativa',
      'Automatización e infraestructura como código; gestión de configuración y parches',
      'Licenciamiento de plataforma y compatibilidades',
    ],
  },
};

export const DIMENSION_KEYS = Object.keys(DIMENSIONS);
