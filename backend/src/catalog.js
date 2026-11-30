// Content mirrored from the mobile app fixtures (src/data/demo.ts). Routes and recommendations
// are illustrative until validated by the research team and rangers (PRD FR-10).

export const EMERGENCY_CATEGORIES = ['injury', 'lost', 'other'];
export const INCIDENT_STATUSES = ['recibida', 'en_atencion', 'cerrada'];
export const TRAIL_EVENT_CATEGORIES = [
  'blocked',
  'washout',
  'fallen-tree',
  'closure',
  'damaged-sign',
  'other',
];
export const TRAIL_EVENT_STATUSES = ['pendiente', 'publicado', 'descartado'];
export const TRAIL_EVENT_LIMITS = { title: 60, description: 280, label: 60 };
export const MAP_BOUNDS = { width: 360, height: 285 };

// Allowed forward transitions. "cerrada" is terminal; closing directly from "recibida"
// covers false alarms and requires a note.
export const INCIDENT_TRANSITIONS = {
  recibida: ['en_atencion', 'cerrada'],
  en_atencion: ['cerrada'],
  cerrada: [],
};

export const emergencyCategories = [
  { id: 'injury', title: 'Lesión o malestar', description: 'Caída, golpe o una molestia física.' },
  {
    id: 'lost',
    title: 'Persona extraviada',
    description: 'Perdí el sendero o a alguien del grupo.',
  },
  { id: 'other', title: 'Otra emergencia', description: 'Una situación de riesgo diferente.' },
];

export const trailEventCategories = [
  {
    id: 'blocked',
    title: 'Sendero bloqueado',
    description: 'Un obstáculo impide continuar por el camino.',
  },
  {
    id: 'washout',
    title: 'Sendero deslavado',
    description: 'El piso se deslavó o quedó inestable.',
  },
  {
    id: 'fallen-tree',
    title: 'Árbol caído',
    description: 'Un árbol o una rama grande obstruye el paso.',
  },
  { id: 'closure', title: 'Cierre temporal', description: 'Un tramo está cerrado por ahora.' },
  {
    id: 'damaged-sign',
    title: 'Señalización dañada',
    description: 'Falta una señal o está caída.',
  },
  { id: 'other', title: 'Otro', description: 'Otra condición del recorrido.' },
];

export const trails = [
  {
    id: 'rio-caliente',
    name: 'Sendero Río Caliente',
    distance: '4.2 km',
    duration: '1 h 30 min',
    difficulty: 'Fácil',
    risk: 'low',
    description:
      'Consulta la distancia, el tiempo estimado y la dificultad del recorrido junto al río.',
  },
  {
    id: 'los-camachos',
    name: 'Ruta Los Camachos',
    distance: '12 km',
    duration: '2 h 30 min',
    difficulty: 'Moderada',
    risk: 'medium',
    description:
      'Revisa la distancia y el nivel de dificultad antes de comenzar tu recorrido en bicicleta.',
  },
  {
    id: 'el-culebreado',
    name: 'Cerro El Culebreado',
    distance: '7.8 km',
    duration: '4 h',
    difficulty: 'Difícil',
    risk: 'high',
    description: 'Planea tu tiempo y equipo para un recorrido de mayor exigencia.',
  },
];

export const safetyTips = [
  'Descarga el mapa antes de salir.',
  'Comparte tu ruta y tu hora de regreso.',
  'Lleva agua, batería extra y un silbato.',
  'Respeta los senderos y la señalización.',
];

export const CONTENT_NOTICE =
  'Contenido ilustrativo pendiente de validación por el equipo de investigación y guardabosques.';
