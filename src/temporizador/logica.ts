// The study hour ("an hour of study or reading earns half an hour of apps"), shared by the iPhone and the floating
// circle of the Mac and Windows. Pure: the server passes its own clock. Times in milliseconds.

export const HORA_MS = 3_600_000;
const GUARDADAS = 10;

export type TipoHora = 'estudiar' | 'leer';
export interface Hora { id: string; tipo: TipoHora; duracion: number; acumulado: number; desde: number | null }
export interface Hecha { id: string; tipo: TipoHora; fin: number }
export interface Temporizador { hora: Hora | null; hechas: Hecha[]; cambio: number }

export const VACIO: Temporizador = { hora: null, hechas: [], cambio: 0 };

const numero = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const tipoValido = (v: unknown): v is TipoHora => v === 'estudiar' || v === 'leer';
const idValido = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{8,64}$/.test(v);

export function leerHora(v: any): Hora | null {
  if (!v || !idValido(v.id) || !tipoValido(v.tipo) || !numero(v.duracion, 1000, HORA_MS) || !numero(v.acumulado, 0, v.duracion)) return null;
  if (v.desde != null && !numero(v.desde, 0, 8.64e15)) return null;
  return { id: v.id, tipo: v.tipo, duracion: v.duracion, acumulado: v.acumulado, desde: v.desde ?? null };
}

export function leer(v: any): Temporizador {
  if (!v || typeof v !== 'object') return VACIO;
  return {
    hora: leerHora(v.hora),
    hechas: (Array.isArray(v.hechas) ? v.hechas : []).filter((h: any) => h && idValido(h.id) && tipoValido(h.tipo) && numero(h.fin, 0, 8.64e15))
      .map((h: any) => ({ id: h.id, tipo: h.tipo, fin: h.fin })).slice(-GUARDADAS),
    cambio: numero(v.cambio, 0, 8.64e15) ? v.cambio : 0,
  };
}

/** The hour that ran out becomes a finished one. It depends only on the clock, so reading doesn't need to save it. */
export function alDia(t: Temporizador, ahora: number): Temporizador {
  const h = t.hora;
  if (!h || h.desde == null) return t;
  const fin = h.desde + h.duracion - h.acumulado;
  if (fin > ahora) return t;
  const hechas = t.hechas.some(x => x.id === h.id) ? t.hechas : [...t.hechas, { id: h.id, tipo: h.tipo, fin }].slice(-GUARDADAS);
  return { ...t, hora: null, hechas };
}

export type Accion =
  | { accion: 'empezar'; tipo: TipoHora } | { accion: 'pausar' | 'seguir' | 'dejar' }
  | { accion: 'poner'; hora: Hora | null; cambio: number };

export function leerAccion(b: any): Accion | null {
  switch (b?.accion) {
    case 'empezar': return tipoValido(b.tipo) ? { accion: 'empezar', tipo: b.tipo } : null;
    case 'pausar': case 'seguir': case 'dejar': return { accion: b.accion };
    case 'poner': {
      const hora = leerHora(b.hora);
      if ((b.hora != null && !hora) || !numero(b.cambio, 0, 8.64e15)) return null;
      return { accion: 'poner', hora, cambio: b.cambio };
    }
    default: return null;
  }
}

/** Applies an action. The same object back = nothing changed. "poner" is the iPhone, which also works offline:
 *  its state wins only if it is newer than the last change here. */
export function aplicar(guardado: Temporizador, a: Accion, ahora: number, nuevoId: () => string): Temporizador {
  const t = alDia(guardado, ahora);
  const cambio = Math.max(ahora, t.cambio + 1);
  const h = t.hora;
  switch (a.accion) {
    case 'empezar':
      return h ? t : { ...t, cambio, hora: { id: nuevoId(), tipo: a.tipo, duracion: HORA_MS, acumulado: 0, desde: ahora } };
    case 'pausar':
      return h?.desde == null ? t : { ...t, cambio, hora: { ...h, acumulado: Math.min(h.duracion, h.acumulado + Math.max(0, ahora - h.desde)), desde: null } };
    case 'seguir':
      return !h || h.desde != null ? t : { ...t, cambio, hora: { ...h, desde: ahora } };
    case 'dejar':
      return h ? { ...t, cambio, hora: null } : t;
    case 'poner':
      if (a.cambio <= t.cambio) return t;
      return alDia({ ...t, hora: a.hora, cambio: Math.max(t.cambio + 1, Math.min(a.cambio, ahora)) }, ahora);
  }
}
