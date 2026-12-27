import type { EntregaItem } from '../services/moodleTypes';
import { DEFAULT_PARAMETROS, type Bloque, type Deuda, type Evento, type Ocupado, type Parametros } from './types';
import { minutes, timeString } from './time';
import { isHydrationTask } from '../utils/tareasDb';
import { validateParametros } from './engine';
import { entregaSnapshot } from './snapshot';
import { universityTask, type UniversityWorkRow } from './university';

export interface PlannerData {
  revision: string;
  plan_revision: string;
  entregas: EntregaItem[];
  eventos: Evento[];
  parametros: Parametros;
  bloques: Bloque[];
  deuda: Deuda[];
  ocupados?: Ocupado[]; // the agenda tasks with an hour: the automatic plan never goes over them
}

const HORA = /^([01]\d|2[0-3]):[0-5]\d/;
// Rows of `tasks` → busy hours. Same rule as Replanificador.swift: done tasks and water reminders do not count.
export function ocupadosDeTareas(filas: any[]): Ocupado[] {
  return filas.flatMap(t => {
    if (t.completed || !t.date || !HORA.test(t.time || '') || isHydrationTask(t)) return [];
    const i = minutes(t.time.slice(0, 5));
    let f = HORA.test(t.end_time || '') ? minutes(t.end_time.slice(0, 5)) : 0;
    if (f <= i) f = Math.min(1439, i + Math.max(15, t.duration_minutes || 60));
    return f > i ? [{ fecha: t.date, inicio: timeString(i), fin: timeString(f) }] : [];
  });
}

// Builds the planner state from raw table rows. Shared by the app (user session) and the nightly assistant (service role).
export function assemblePlannerData(parametrosRows: { clave: string; valor: any }[], moodle: any[], university: UniversityWorkRow[],
  allEventos: any[], bloques: any[], deuda: any[], tareas: any[] = []): PlannerData {
  const entregas = [...moodle, ...university.map(universityTask)];
  const eventos = allEventos.filter(e => e.activo !== false);
  const values = Object.fromEntries(parametrosRows.map(p => [p.clave, p.valor]));
  const parametros = { ...DEFAULT_PARAMETROS, ...Object.fromEntries(Object.entries(values).filter(([key]) => key in DEFAULT_PARAMETROS)) } as Parametros;
  validateParametros(parametros);
  const savedSnapshot = values._plan_entregas;
  const sameSnapshot = savedSnapshot && JSON.stringify(savedSnapshot.map((t: any) => Object.entries(t).sort())) === JSON.stringify(entregaSnapshot(entregas).map(t => Object.entries(t).sort()));
  return { ocupados: ocupadosDeTareas(tareas), revision: values._revision || '', plan_revision: sameSnapshot ? values._plan_revision || '' : '', entregas, eventos, parametros,
    bloques: bloques.map(b => ({ ...b, task_uid: b.trabajo_id ? `uni:${b.trabajo_id}` : b.task_uid, inicio_local: b.inicio_local.slice(0, 5), fin_local: b.fin_local.slice(0, 5) })),
    deuda: deuda.map(d => ({ ...d, task_uid: d.trabajo_id ? `uni:${d.trabajo_id}` : d.task_uid })) };
}
