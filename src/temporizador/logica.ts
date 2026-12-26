// The study time ("two minutes of study or reading earn one of apps"), shared by the iPhone and the floating circle of
// the Mac and Windows. Pure: the server passes its own clock. Times in milliseconds.
// Every stretch of study is kept in `tramos` when it is paused or ended, so nothing is lost by stopping. Each device
// adds up the ones of its own day; the break used comes from the iPhone, the only one that can open apps.
// Until build 19 it was a closed hour (`duracion` = HORA_MS) that paid only when complete, listed in `hechas`: still
// understood, so an iPhone or a circle not yet updated keeps working.

export const HORA_MS = 3_600_000;
export const SIN_FIN_MS = 365 * 24 * HORA_MS;    // counts until it is stopped by hand: stopping by itself, the study after it would be lost
const GUARDADAS = 10, TRAMOS = 200, DIAS = 400, SEMANA_MS = 8 * 24 * HORA_MS;

export type TipoHora = 'estudiar' | 'leer';
export interface Hora { id: string; tipo: TipoHora; duracion: number; acumulado: number; desde: number | null }
export interface Hecha { id: string; tipo: TipoHora; fin: number }
export interface Tramo { id: string; tipo: TipoHora; fin: number; hecho: number }
/** Break minutes used on one day (yyyy-mm-dd of the iPhone). `cambio`: when, the newest one stays. */
export interface Gasto { dia: string; min: number; cambio: number }
/** The streak, one line per day of the iPhone: seconds of study and with the apps closed, and that day's goal in minutes.
 *  Only kept here, so that a new iPhone gets it back. */
export interface Dia { dia: string; estudio: number; ahorrado: number; meta: number }
export interface Temporizador { hora: Hora | null; hechas: Hecha[]; cambio: number; tramos: Tramo[]; gasto: Gasto | null; dias: Dia[] }

export const VACIO: Temporizador = { hora: null, hechas: [], cambio: 0, tramos: [], gasto: null, dias: [] };

const numero = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const tipoValido = (v: unknown): v is TipoHora => v === 'estudiar' || v === 'leer';
const idValido = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{8,64}$/.test(v);

export function leerHora(v: any): Hora | null {
  if (!v || !idValido(v.id) || !tipoValido(v.tipo) || !numero(v.duracion, 1000, SIN_FIN_MS) || !numero(v.acumulado, 0, v.duracion)) return null;
  if (v.desde != null && !numero(v.desde, 0, 8.64e15)) return null;
  return { id: v.id, tipo: v.tipo, duracion: v.duracion, acumulado: v.acumulado, desde: v.desde ?? null };
}

const leerTramos = (v: any): Tramo[] => (Array.isArray(v) ? v : [])
  .filter((t: any) => t && idValido(t.id) && tipoValido(t.tipo) && numero(t.fin, 0, 8.64e15) && numero(t.hecho, 1, SIN_FIN_MS))
  .map((t: any) => ({ id: t.id, tipo: t.tipo, fin: t.fin, hecho: t.hecho }));

const diaValido = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v);
const leerDias = (v: any): Dia[] => (Array.isArray(v) ? v : [])
  .filter((d: any) => d && diaValido(d.dia) && numero(d.estudio, 0, 90_000) && numero(d.ahorrado, 0, 90_000) && numero(d.meta, 1, 1440))
  .map((d: any) => ({ dia: d.dia, estudio: d.estudio, ahorrado: d.ahorrado, meta: d.meta }));

const leerGasto = (v: any): Gasto | null => v && diaValido(v.dia) && numero(v.min, 0, 1440) && numero(v.cambio, 0, 8.64e15)
  ? { dia: v.dia, min: v.min, cambio: v.cambio } : null;

export function leer(v: any): Temporizador {
  if (!v || typeof v !== 'object') return VACIO;
  return {
    hora: leerHora(v.hora),
    hechas: (Array.isArray(v.hechas) ? v.hechas : []).filter((h: any) => h && idValido(h.id) && tipoValido(h.tipo) && numero(h.fin, 0, 8.64e15))
      .map((h: any) => ({ id: h.id, tipo: h.tipo, fin: h.fin })).slice(-GUARDADAS),
    cambio: numero(v.cambio, 0, 8.64e15) ? v.cambio : 0,
    tramos: leerTramos(v.tramos).slice(-TRAMOS),
    gasto: leerGasto(v.gasto),
    dias: leerDias(v.dias).slice(-DIAS),
  };
}

/** One line per day with the most of each: an iPhone just reinstalled starts the day from zero. The same list back = nothing new. */
function juntarDias(dias: Dia[], nuevos: Dia[]): Dia[] {
  const r = new Map(dias.map(d => [d.dia, d]));
  let cambia = false;
  for (const n of nuevos) {
    const d = r.get(n.dia);
    const x = d ? { ...n, estudio: Math.max(d.estudio, n.estudio), ahorrado: Math.max(d.ahorrado, n.ahorrado) } : n;
    if (d && d.estudio === x.estudio && d.ahorrado === x.ahorrado && d.meta === x.meta) continue;
    r.set(n.dia, x); cambia = true;
  }
  return cambia ? [...r.values()].sort((a, b) => a.dia < b.dia ? -1 : 1).slice(-DIAS) : dias;
}

const hechoDe = (h: Hora, ahora: number) => Math.min(h.duracion, h.acumulado + (h.desde == null ? 0 : Math.max(0, ahora - h.desde)));

/** Adds stretches, one per id (the shortest: if two devices stopped the same one, the first stop is the real one). The same list back = nothing new. */
function sumar(tramos: Tramo[], nuevos: Tramo[], ahora: number): Tramo[] {
  const faltan = nuevos.filter(n => n.fin > ahora - SEMANA_MS && !tramos.some(t => t.id === n.id && t.hecho <= n.hecho));
  if (!faltan.length) return tramos;
  return [...tramos.filter(t => t.fin > ahora - SEMANA_MS && !faltan.some(n => n.id === t.id)), ...faltan]
    .sort((a, b) => a.fin - b.fin).slice(-TRAMOS);
}
const cerrar = (tramos: Tramo[], h: Hora, fin: number): Tramo[] => {
  const hecho = Math.round(hechoDe(h, fin));
  return hecho < 1000 ? tramos : sumar(tramos, [{ id: h.id, tipo: h.tipo, fin, hecho }], fin);
};
/** Paused: what was done is already a stretch, so this one starts from zero. */
const enPausa = (h: Hora): Hora => ({ id: `${h.id.slice(0, 60)}-p`, tipo: h.tipo, duracion: h.duracion, acumulado: 0, desde: null });

/** What ran out: only the closed hour of the versions before. It depends only on the clock, so reading
 *  doesn't need to save it. */
export function alDia(t: Temporizador, ahora: number): Temporizador {
  const h = t.hora;
  if (!h || h.desde == null) return t;
  const fin = h.desde + h.duracion - h.acumulado;
  if (fin > ahora) return t;
  const tramos = cerrar(t.tramos, h, fin);
  if (h.duracion > HORA_MS) return { ...t, hora: enPausa(h), tramos };
  const hechas = t.hechas.some(x => x.id === h.id) ? t.hechas : [...t.hechas, { id: h.id, tipo: h.tipo, fin }].slice(-GUARDADAS);
  return { ...t, hora: null, hechas, tramos };
}

export type Accion =
  | { accion: 'empezar'; tipo: TipoHora; libre?: boolean } | { accion: 'pausar' | 'seguir' | 'dejar' }
  | { accion: 'poner'; hora: Hora | null; cambio: number; tramos?: Tramo[]; gasto?: Gasto | null; dias?: Dia[]; todo?: boolean };

export function leerAccion(b: any): Accion | null {
  switch (b?.accion) {
    case 'empezar': return tipoValido(b.tipo) ? { accion: 'empezar', tipo: b.tipo, libre: b.libre === true } : null;
    case 'pausar': case 'seguir': case 'dejar': return { accion: b.accion };
    case 'poner': {
      const hora = leerHora(b.hora);
      if ((b.hora != null && !hora) || !numero(b.cambio, 0, 8.64e15)) return null;
      return { accion: 'poner', hora, cambio: b.cambio, tramos: leerTramos(b.tramos), gasto: leerGasto(b.gasto), dias: leerDias(b.dias), todo: b.todo === true };
    }
    default: return null;
  }
}

/** Applies an action. The same object back = nothing changed. "poner" is the iPhone, which also works offline: its hour
 *  wins only if it is newer than the last change here; its stretches and the break used are always taken.
 *  `libre`: counts up without an end; without it, the closed hour of the versions before. */
export function aplicar(guardado: Temporizador, a: Accion, ahora: number, nuevoId: () => string): Temporizador {
  const t = alDia(guardado, ahora);
  const cambio = Math.max(ahora, t.cambio + 1);
  const h = t.hora;
  const cerrada = h != null && h.duracion <= HORA_MS;
  switch (a.accion) {
    case 'empezar':
      return h ? t : { ...t, cambio, hora: { id: nuevoId(), tipo: a.tipo, duracion: a.libre ? SIN_FIN_MS : HORA_MS, acumulado: 0, desde: ahora } };
    case 'pausar':
      if (h?.desde == null) return t;
      if (cerrada) return { ...t, cambio, hora: { ...h, acumulado: hechoDe(h, ahora), desde: null } };
      return { ...t, cambio, hora: enPausa(h), tramos: cerrar(t.tramos, h, ahora) };
    case 'seguir':
      return !h || h.desde != null ? t : { ...t, cambio, hora: { ...h, id: h.acumulado > 0 ? h.id : nuevoId(), desde: ahora } };
    case 'dejar':
      return h ? { ...t, cambio, hora: null, tramos: cerrar(t.tramos, h, ahora) } : t;
    case 'poner': {
      const tramos = sumar(t.tramos, (a.tramos ?? []).filter(x => x.fin < ahora + 24 * HORA_MS), ahora);
      const gasto = a.gasto && a.gasto.cambio > (t.gasto?.cambio ?? 0) ? a.gasto : t.gasto;
      const dias = juntarDias(t.dias, a.dias ?? []);
      const base = tramos === t.tramos && gasto === t.gasto && dias === t.dias ? t : { ...t, tramos, gasto, dias };
      if (a.cambio <= t.cambio) return base;
      // The hour it replaces, started on a computer and not seen by the iPhone, isn't lost
      const quitada = h && h.id !== a.hora?.id && !tramos.some(x => x.id === h.id) ? cerrar(tramos, h, Math.min(a.cambio, ahora)) : tramos;
      return alDia({ ...base, tramos: quitada, hora: a.hora, cambio: Math.max(t.cambio + 1, Math.min(a.cambio, ahora)) }, ahora);
    }
  }
}
