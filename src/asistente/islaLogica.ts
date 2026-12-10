// The day's plan in the iPhone's Dynamic Island, driven by the server with Live Activity pushes (src/asistente/servidor/isla.ts).
// Hidden by default; it only shows up:
//   - grey, at every hour and half hour (08:00–22:30) while something is left today: a quick look, then it hides
//   - green, 10 min before the next thing: a pop-up, then it hides
//   - fixed, from 5 min before until it starts
// Pure function: what to send now, given the state of the island and what is left today. No database, no APNs.
import { minutes } from '../planner/time';
import { minutoDelDia } from './logica';
import type { ActividadProxima } from './proximos';

export type Fase = 'gris' | 'verde' | 'fijo';

export interface EstadoIsla {
  ultimo: string | null;         // key of the last pop-up sent (dedupe between runs)
  fase: Fase | null;             // what is showing now (null: nothing)
  cerrar_en: string | null;      // ISO: when to hide what is showing
}

export interface ContenidoIsla {
  titulo: string;
  inicio: number;                // unix seconds
  franja: string;
  pendientes: number;
  luego: string | null;
  fase: Fase;
  hasta: number;                 // unix seconds: when the server hides it (the app hides it too if that push is lost)
}

export type AccionIsla =
  | { tipo: 'nada' }
  | { tipo: 'cerrar' }
  | { tipo: 'mostrar'; clave: string; contenido: ContenidoIsla; aviso: { title: string; body: string } };

const VISTAZO_S = 60;            // grey and green stay this long before hiding
const PRIMER_GRIS = 8 * 60, ULTIMO_GRIS = 22 * 60 + 30;

export function decidirIsla(estado: EstadoIsla, actividades: ActividadProxima[], ahoraLocal: string, nowMs: number): AccionIsla {
  const hoy = ahoraLocal.slice(0, 10), minuto = minutoDelDia(ahoraLocal);
  const quedan = actividades
    .filter(a => a.fecha === hoy && minutes(a.inicio) > minuto - 1)
    .sort((a, b) => a.inicio.localeCompare(b.inicio));
  const nowS = Math.floor(nowMs / 1000);
  const vence = estado.cerrar_en ? Date.parse(estado.cerrar_en) <= nowMs : false;

  const sig = quedan.find(a => minutes(a.inicio) >= minuto);
  if (!sig) return estado.fase ? { tipo: 'cerrar' } : { tipo: 'nada' };

  const faltan = minutes(sig.inicio) - minuto;      // whole minutes until it starts
  const inicio = nowS - (nowS % 60) + faltan * 60;
  const pendientes = quedan.filter(a => minutes(a.inicio) >= minuto);
  const contenido = (fase: Fase, hasta: number): ContenidoIsla => ({
    titulo: sig.titulo, inicio, franja: sig.fin ? `${sig.inicio}–${sig.fin}` : sig.inicio, pendientes: pendientes.length,
    luego: pendientes.slice(1, 3).map(a => `${a.titulo} ${a.inicio}`).join(' · ') || null, fase, hasta,
  });
  const ya = (clave: string) => estado.ultimo === clave;

  if (faltan <= 5) {
    const clave = `fijo:${sig.id}`;
    if (!ya(clave)) return { tipo: 'mostrar', clave, contenido: contenido('fijo', inicio + 60),
      aviso: { title: sig.titulo, body: faltan <= 0 ? 'Empieza ya' : `Empieza en ${faltan} min` } };
  } else if (faltan <= 10) {
    const clave = `verde:${sig.id}`;
    if (!ya(clave) && !ya(`fijo:${sig.id}`)) return { tipo: 'mostrar', clave, contenido: contenido('verde', nowS + VISTAZO_S),
      aviso: { title: sig.titulo, body: `En ${faltan} min · ${sig.inicio}` } };
  } else if (minuto % 30 <= 2 && minuto >= PRIMER_GRIS && minuto <= ULTIMO_GRIS + 2) {
    // The cron may run a little late: the half hour counts for 3 minutes, once
    const media = minuto - (minuto % 30);
    const clave = `gris:${hoy}:${media}`;
    if (!ya(clave) && !estado.fase) return { tipo: 'mostrar', clave, contenido: contenido('gris', nowS + VISTAZO_S),
      aviso: { title: `Siguiente: ${sig.titulo}`, body: `${sig.inicio} · ${pendientes.length === 1 ? 'lo último de hoy' : `quedan ${pendientes.length}`}` } };
  }
  return estado.fase && vence ? { tipo: 'cerrar' } : { tipo: 'nada' };
}
