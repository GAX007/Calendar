// Full control of the account for the user's own assistants (Jarvis, their Claude): see everything (plan, timetable,
// tasks, deliverables, checklist, settings, study done) and change it with exact orders. No model in between: the caller
// passes the ids it got from ver_todo, so there is nothing to misunderstand. It reuses the voice assistant's actions
// (acciones.ts) and adds what they lack, above all study plans. Pure: the database comes in as a ControlBackend.
import type { TaskItem, UniversitySubject } from '../types';
import type { Bloque, Evento, Parametros, Plan } from '../planner/types';
import type { PlannerData } from '../planner/data';
import { expandEventos, generatePlan, minutosFijados, sinPisar, uidDeEstudio, validateParametros } from '../planner/engine';
import { guardarEvento } from '../planner/mutaciones';
import { entregaSnapshot } from '../planner/snapshot';
import { addDays, blockEnd, blockStart, daysBetween, madridLocal, minutes, timeString, validDate, weekStart } from '../planner/time';
import { newId } from '../utils/uuid';
import { apartarEstudio, deshacerCon, ejecutarAccionCon, eventoLimpio, recalcular, type BackendAsistente, type Deshacer } from './acciones';
import { area as areaDe } from './comandosVoz';
import { TIPOS_DEBER, validarAccion, type ContextoAsistente } from './interpretar';
import { entradaSemana, esCandidata, planActual } from './logica';

export interface Pendiente { id: string; titulo: string; tema: string; vence: string | null; hecho: boolean; activo: boolean }
export interface DiaEstudio { dia: string; minutos: number; meta: number }
export interface ControlBackend extends BackendAsistente {
  tareas(desde: string, hasta: string): Promise<TaskItem[]>;
  guardarTarea(t: TaskItem): Promise<void>;
  borrarTarea(id: string): Promise<void>;
  pendientes(): Promise<Pendiente[]>;
  guardarPendiente(p: Pendiente): Promise<void>;
  estudioHecho(): Promise<DiaEstudio[]>;
}

type DeshacerControl = Deshacer
  | { tipo: 'ajustes'; anterior: Partial<Parametros>; titulo: string }
  | { tipo: 'tarea_nueva'; id: string; titulo: string }
  | { tipo: 'pendiente'; anterior: Pendiente; titulo: string };
interface Hecho { frases: string[]; deshacer?: DeshacerControl[]; confirmar?: boolean }

class NoValido extends Error {}
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;
const AREAS = ['clase', 'trabajo', 'clase_particular', 'karate', 'gym', 'social', 'otro'] as const;
const PRIORIDADES = ['alta', 'media', 'baja'] as const;
const DIAS = ['', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
const diaSemana = (fecha: string) => new Date(`${fecha}T12:00:00Z`).getUTCDay() || 7;
const diaLegible = (fecha: string) => `${DIAS[diaSemana(fecha)]} ${fecha}`;
const horas = (min: number) => `${Math.round(min / 6) / 10} h`.replace('.', ',');
const normal = (v: string) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const pisa = (a: { inicio: string; fin: string }, b: { inicio: string; fin: string }) => minutes(a.inicio) < minutes(b.fin) && minutes(a.fin) > minutes(b.inicio);
// Events the app derives from the agenda's class tasks: they change through the task
const esDeTarea = (id: string) => id.startsWith('calendar-fijo:');

const APARTADOS = ['plan', 'entregas', 'horarios', 'pendientes', 'ajustes', 'estudio'] as const;
export const TIPOS_CONTROL = ['poner_estudio', 'mover_estudio', 'quitar_estudio', 'anadir_actividad', 'bloquear_franja', 'anadir_horario',
  'modificar_evento', 'saltar_dia', 'eliminar_evento', 'anadir_tarea', 'modificar_tarea', 'completar_tarea', 'borrar_tarea',
  'anadir_deber', 'modificar_entrega', 'completar_entrega', 'aplazar_entrega', 'descartar_entrega', 'descartar_asignatura', 'recuperar_entrega',
  'borrar_deber', 'anadir_pendiente', 'completar_pendiente', 'borrar_pendiente', 'cambiar_ajustes', 'recalcular_plan'] as const;
export const MAX_ACCIONES = 8;
const MAX_BLOQUES = 40;

const FECHA = { type: 'string', description: 'YYYY-MM-DD' };
const HHMM = { type: 'string', description: 'HH:mm (24 h, Madrid)' };
const DIAS_SCHEMA = { type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 }, description: 'Días de la semana: 1 = lunes … 7 = domingo.' };

export const HERRAMIENTAS_CONTROL = [
  {
    name: 'ver_todo',
    title: 'Ver todo: plan, horarios, entregas y ajustes',
    description: 'Todo lo que hay en su app, con los identificadores que pide cambiar_agenda. Por días: horarios, tareas, estudio y huecos libres '
      + '(hasta 31 días desde `desde`, también pasados); y además entregas y exámenes pendientes con sus horas y lo que falta por colocar, horarios que '
      + 'se repiten, pendientes, asignaturas, ajustes del plan y estudio hecho. Solo lectura. Llámala antes de cambiar algo.',
    inputSchema: { type: 'object', properties: {
      desde: { ...FECHA, description: 'Primer día, YYYY-MM-DD. Por defecto hoy.' },
      dias: { type: 'integer', minimum: 1, maximum: 31, description: 'Cuántos días (por defecto 7).' },
      apartados: { type: 'array', items: { type: 'string', enum: APARTADOS }, description: 'Solo estos apartados. Por defecto, todos.' },
    } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'cambiar_agenda',
    title: 'Cambiar la agenda y el plan de estudio',
    description: `Hace una o varias acciones (hasta ${MAX_ACCIONES}) en su app, en orden, con los ids que da ver_todo. Cada una lleva \`tipo\` y sus campos:
ESTUDIO
- poner_estudio {bloques:[{fecha, inicio, fin, uid?, titulo?}]}: pone un plan de estudio, todo de una vez. Cada bloque es de un día (fecha) o se repite (dias, desde, hasta). Con uid cuenta para esa entrega o examen y la app deja de repartir esas horas; sin uid lleva titulo («Física, tema 3»). Se queda fijo aunque la app recalcule. Si choca con algo, no guarda nada y dice con qué (aunque_choque:true para ponerlo igual).
- mover_estudio {uid, fecha, inicio, nueva_fecha, nuevo_inicio, nuevo_fin?}: mueve un bloque de estudio automático.
- quitar_estudio {fecha, uid?, inicio?}: quita el estudio de ese día (todo, el de una entrega o el que empieza a esa hora) y reparte sus horas en los días siguientes. Si no quiere estudiar nada en ese rato, usa mejor bloquear_franja: así la app no pone otra cosa ahí.
- recalcular_plan {}: la app vuelve a repartir el estudio automático de esta semana.
HORARIOS
- anadir_actividad {fecha, inicio, fin, titulo}: algo de un día; el estudio se recoloca. bloquear_franja {fecha, inicio, fin, motivo?}: no tiene libre ese rato.
- anadir_horario {titulo, dias, inicio, fin, desde?, hasta?, area?}: se repite cada semana.
- modificar_evento {evento_id, titulo?, fecha?, dias?, inicio?, fin?, desde?, hasta?, area?}. saltar_dia {evento_id, fecha}: ese día no hay, el resto sigue. eliminar_evento {evento_id}.
TAREAS CON HORA (la app nunca pone estudio automático encima; si lo había, lo recoloca)
- anadir_tarea {titulo, fecha, inicio, fin?, notas?, prioridad?}. modificar_tarea {tarea_id, titulo?, fecha?, inicio?, fin?, notas?, prioridad?}. completar_tarea / borrar_tarea {tarea_id}.
ENTREGAS Y EXÁMENES
- anadir_deber {titulo, asignatura, vence_local, horas_est?, tipo_deber?}: tipo_deber = ${TIPOS_DEBER.join(' | ')}; asignatura = id, código o nombre (si no existe, la crea).
- modificar_entrega {uid, titulo?, vence_local?, horas_est?}. completar_entrega, aplazar_entrega (desde mañana), descartar_entrega, recuperar_entrega, borrar_deber {uid}. descartar_asignatura {asignatura}.
PENDIENTES (lista sin hora)
- anadir_pendiente {titulo, tema?, vence?}. completar_pendiente / borrar_pendiente {pendiente_id}.
AJUSTES
- cambiar_ajustes {hora_inicio_dia?, hora_fin_dia?, margen_min?, max_horas_profundas_dia?, franja_profunda_inicio?, franja_profunda_fin?, max_deuda_horas?}.
Si una acción contesta con una pregunta, házsela al usuario y, con su sí, repítela con confirmado:true. Para deshacer, pasa en \`deshacer\` lo que devolvió la llamada anterior.`,
    inputSchema: { type: 'object', properties: {
      acciones: { type: 'array', maxItems: MAX_ACCIONES, items: { type: 'object', required: ['tipo'], properties: {
        tipo: { type: 'string', enum: TIPOS_CONTROL },
        bloques: { type: 'array', maxItems: MAX_BLOQUES, items: { type: 'object', required: ['inicio', 'fin'], properties: {
          fecha: FECHA, dias: DIAS_SCHEMA, desde: FECHA, hasta: FECHA, inicio: HHMM, fin: HHMM, uid: { type: 'string' }, titulo: { type: 'string' } } } },
        uid: { type: 'string' }, evento_id: { type: 'string' }, tarea_id: { type: 'string' }, pendiente_id: { type: 'string' },
        titulo: { type: 'string' }, fecha: FECHA, inicio: HHMM, fin: HHMM, dias: DIAS_SCHEMA, desde: FECHA, hasta: FECHA,
        nueva_fecha: FECHA, nuevo_inicio: HHMM, nuevo_fin: HHMM, motivo: { type: 'string' }, notas: { type: 'string' },
        area: { type: 'string', enum: AREAS }, prioridad: { type: 'string', enum: PRIORIDADES }, asignatura: { type: 'string' },
        vence_local: { type: 'string', description: 'YYYY-MM-DDTHH:mm' }, vence: FECHA, horas_est: { type: 'number' },
        tipo_deber: { type: 'string', enum: TIPOS_DEBER }, tema: { type: 'string' },
        hora_inicio_dia: HHMM, hora_fin_dia: HHMM, margen_min: { type: 'integer' }, max_horas_profundas_dia: { type: 'number' },
        franja_profunda_inicio: HHMM, franja_profunda_fin: HHMM, max_deuda_horas: { type: 'number' },
        aunque_choque: { type: 'boolean' }, confirmado: { type: 'boolean', description: 'Solo si el usuario ya ha dicho que sí.' },
      } } },
      deshacer: { type: 'array', items: { type: 'object' }, description: 'Para deshacer: la lista `deshacer` de una llamada anterior, tal cual.' },
    } },
    annotations: { destructiveHint: true },
  },
];

// --- See everything --------------------------------------------------------------------------
interface Fila { inicio: string; fin: string; texto: string }

function planes(data: PlannerData, ahora: string, limites?: Record<string, number>) {
  const guardados = new Map<string, Plan>();
  return (fecha: string) => {
    const lunes = weekStart(fecha);
    if (!guardados.has(lunes)) guardados.set(lunes, planActual(data, fecha, ahora, limites));
    return guardados.get(lunes)!;
  };
}

const enSerie = (e: Evento) => Boolean(e.dias_semana && e.dias_semana.length);
const mismoRato = (e: Evento, t: TaskItem) => !enSerie(e) && e.fecha_inicio === t.date && e.inicio_local.slice(0, 5) === t.time?.slice(0, 5)
  && normal(e.titulo) === normal(t.title);
// The app keeps some activities twice, as an event and as an agenda task: they are shown and changed together
const gemelo = (eventos: Evento[], t: TaskItem) => eventos.find(e => !esDeTarea(e.id) && (e.id.replace(/^voz:/, 'voz-') === t.id || mismoRato(e, t)));

export async function verTodo(b: ControlBackend, args: Record<string, unknown> = {}): Promise<string> {
  const { ahora, hoy, data, limites } = await b.cargar();
  const desde = typeof args.desde === 'string' && validDate(args.desde) ? args.desde : hoy;
  const n = Math.min(31, Math.max(1, Math.round(Number(args.dias) || 7)));
  const pedidos = Array.isArray(args.apartados) && args.apartados.length ? args.apartados.map(String) : [...APARTADOS];
  const ver = (a: typeof APARTADOS[number]) => pedidos.includes(a);
  const hasta = addDays(desde, n - 1);
  const planDe = planes(data, ahora, limites);
  const out = [`Ahora: ${diaLegible(hoy)}, ${ahora.slice(11)} (Madrid).`];

  if (ver('plan')) {
    const tareas = await b.tareas(desde, hasta);
    out.push('', `PLAN del ${desde} al ${hasta} (el estudio «automático» lo reparte la app solo en las horas libres; horarios, tareas y estudio «fijado» no se mueven):`);
    for (const dia of daysBetween(desde, hasta)) {
      const filas: Fila[] = [];
      const suyas = tareas.filter(t => t.date === dia);
      const conTarea = new Set(suyas.map(t => gemelo(data.eventos, t)?.id));
      for (const x of expandEventos(data.eventos, dia, dia)) {
        if (conTarea.has(x.evento_id!) || (esDeTarea(x.evento_id!) && suyas.some(t => t.time?.slice(0, 5) === x.inicio_local))) continue;
        const uid = uidDeEstudio(x.evento_id!), e = data.eventos.find(v => v.id === x.evento_id)!;
        filas.push({ inicio: x.inicio_local, fin: x.fin_local, texto: `${x.titulo} [${x.evento_id!.startsWith('estudio:') ? 'estudio fijado' : `horario${enSerie(e) ? ' semanal' : ''}, ${e.area}`} · evento_id=${x.evento_id}${uid ? ` · uid=${uid}` : ''}]` });
      }
      for (const t of suyas) {
        const inicio = t.time?.slice(0, 5) || '';
        filas.push({ inicio, fin: t.endTime?.slice(0, 5) || (inicio ? timeString(Math.min(1439, minutes(inicio) + (t.durationMinutes || 60))) : ''),
          texto: `${t.title}${t.completed ? ' (hecha)' : ''} [tarea · tarea_id=${t.id}]` });
      }
      const estudio = (dia < hoy ? sinPisar(data.bloques, data.eventos, data.ocupados) : planDe(dia).bloques).filter(x => x.fecha === dia && x.task_uid);
      for (const x of estudio) filas.push({ inicio: x.inicio_local, fin: x.fin_local, texto: `${x.titulo} [estudio automático · uid=${x.task_uid}]` });
      filas.sort((x, y) => x.inicio.localeCompare(y.inicio));
      out.push(`${diaLegible(dia)}${dia === hoy ? ' (hoy)' : ''}:`, ...filas.map(f => `· ${f.inicio || 'sin hora'}${f.fin ? `–${f.fin}` : ''} ${f.texto}`));
      if (!filas.length) out.push('· nada');
      if (dia >= hoy) {
        const p = data.parametros;
        let libre = Math.max(minutes(p.hora_inicio_dia), dia === hoy ? minutes(ahora.slice(11)) : 0);
        const huecos: string[] = [];
        for (const f of [...filas.filter(f => f.inicio && f.fin), { inicio: p.hora_fin_dia, fin: p.hora_fin_dia }]) {
          if (minutes(f.inicio) - libre >= 30) huecos.push(`${timeString(libre)}–${f.inicio.slice(0, 5)}`);
          libre = Math.max(libre, minutes(f.fin));
        }
        out.push(`  libre: ${huecos.join(', ') || 'nada'}`);
      }
    }
  }
  if (ver('entregas')) {
    const riesgo = new Map(planDe(hoy).en_riesgo.map(r => [r.task_uid, r]));
    const lista = data.entregas.filter(esCandidata).map(t => ({ t, vence: madridLocal(t.deadline_utc) })).filter(x => x.vence > ahora)
      .sort((x, y) => x.vence.localeCompare(y.vence));
    out.push('', `ENTREGAS Y EXÁMENES pendientes (${lista.length}):`);
    for (const { t, vence } of lista.slice(0, 80)) {
      const fijado = minutosFijados(data.eventos, t.uid, vence), r = riesgo.get(t.uid);
      out.push(`· ${vence.replace('T', ' ')} ${t.titulo} [${t.es_examen ? 'examen' : 'entrega'} · uid=${t.uid} · ${t.asignatura_codigo || 'sin asignatura'} · ${t.horas_est == null ? 'sin estimar, cuenta 2 h' : `${t.horas_est} h`}`
        + `${fijado ? ` · ${horas(fijado)} fijadas` : ''}${t.aplazamientos ? ` · aplazada ${t.aplazamientos} veces` : ''}]${r ? ` ⚠ faltan ${horas(r.horas_pendientes * 60)} por colocar` : ''}`);
    }
    if (lista.length > 80) out.push(`· …y ${lista.length - 80} más`);
    const cerradas = data.entregas.filter(t => (t.estado === 'hecha' || t.estado === 'descartada') && madridLocal(t.deadline_utc) >= hoy).slice(0, 30);
    if (cerradas.length) out.push('Ya hechas o descartadas, con fecha por venir:', ...cerradas.map(t => `· ${t.titulo} [${t.estado} · uid=${t.uid}]`));
    const uni = await b.asignaturasUni().catch(() => []), moodle = await b.asignaturasMoodle().catch(() => []);
    out.push('Asignaturas:', ...uni.map(s => `· ${s.name} [${s.code} · id=${s.id}]`), ...moodle.map(s => `· ${s.nombre} [Moodle ${s.codigo}]`));
  }
  if (ver('horarios')) {
    const fijos = data.eventos.filter(e => enSerie(e) && (!e.fecha_fin || e.fecha_fin >= hoy));
    out.push('', 'HORARIOS QUE SE REPITEN:', ...fijos.map(e => `· ${e.dias_semana!.map(d => DIAS[Number(d)]).join(', ')} ${e.inicio_local.slice(0, 5)}–${e.fin_local.slice(0, 5)} ${e.titulo} [${e.area}, desde ${e.fecha_inicio}${e.fecha_fin ? ` hasta ${e.fecha_fin}` : ''} · evento_id=${e.id}]`));
    if (!fijos.length) out.push('· ninguno');
  }
  if (ver('pendientes')) {
    const lista = (await b.pendientes()).filter(p => p.activo && !p.hecho);
    out.push('', 'PENDIENTES (sin hora):', ...lista.map(p => `· ${p.titulo} [${p.tema}${p.vence ? ` · para ${p.vence}` : ''} · pendiente_id=${p.id}]`));
    if (!lista.length) out.push('· ninguno');
  }
  if (ver('ajustes')) out.push('', 'AJUSTES DEL PLAN:', ...Object.entries(data.parametros).map(([k, v]) => `· ${k} = ${v}`));
  if (ver('estudio')) {
    const dias = (await b.estudioHecho()).slice(-14);
    out.push('', 'ESTUDIO HECHO con el temporizador (últimos días):', ...dias.map(d => `· ${diaLegible(d.dia)}: ${d.minutos} min de ${d.meta}`));
    if (!dias.length) out.push('· sin datos');
  }
  return out.join('\n');
}

// --- Change ----------------------------------------------------------------------------------
type Campos = Record<string, unknown>;
const texto = (v: unknown, max = 200) => typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '';
function pideHora(v: unknown, campo: string): string {
  if (typeof v !== 'string' || !HORA.test(v)) throw new NoValido(`«${campo}» tiene que ser una hora HH:mm.`);
  return v;
}
function pideFecha(v: unknown, campo: string, minima?: string): string {
  if (typeof v !== 'string' || !validDate(v)) throw new NoValido(`«${campo}» tiene que ser una fecha YYYY-MM-DD.`);
  if (minima && v < minima) throw new NoValido(`«${campo}» (${v}) ya ha pasado.`);
  return v;
}
function pideDias(v: unknown): number[] {
  const d = Array.isArray(v) ? [...new Set(v.map(Number))].sort() : [];
  if (!d.length || d.some(x => !Number.isInteger(x) || x < 1 || x > 7)) throw new NoValido('«dias» tiene que ser una lista de 1 (lunes) a 7 (domingo).');
  return d;
}
function pideTramo(inicio: unknown, fin: unknown): { inicio: string; fin: string } {
  const t = { inicio: pideHora(inicio, 'inicio'), fin: pideHora(fin, 'fin') };
  if (t.fin <= t.inicio) throw new NoValido(`Tiene que acabar después de empezar (${t.inicio}–${t.fin}); lo que cruza la medianoche, en dos partes.`);
  return t;
}
const corto = (titulo: string) => titulo.replace(/^\[[^\]]+\]\s*/, '');

// Saves the weeks touched with the blocks they already had, minus the ones `fuera` drops: nothing else moves
async function guardarSinMover(b: ControlBackend, antes: PlannerData, ahora: string, limites: Record<string, number> | undefined, fechas: string[],
  fuera: (x: Bloque) => boolean) {
  const esta = weekStart(ahora.slice(0, 10));
  const semanas = [...new Set([esta, ...fechas.map(weekStart)])].sort()
    .filter(s => s === esta || (s > esta && antes.bloques.some(x => weekStart(x.fecha) === s)));
  const bases = semanas.map(s => planActual(antes, s < ahora.slice(0, 10) ? ahora.slice(0, 10) : s, ahora, limites).bloques.filter(x => x.task_uid && !fuera(x)));
  for (const [i, lunes] of semanas.entries()) {
    const { ahora: ya, data } = await b.cargar();
    const domingo = addDays(lunes, 6), desde_local = [ya, `${lunes}T00:00`].sort().at(-1)!;
    // Hours fixed by hand are no longer the app's to place: keep the automatic blocks only up to what is left
    const resto = new Map<string, number>();
    const quedan = bases[i].filter(x => blockStart(x) >= desde_local).sort((x, y) => blockStart(x).localeCompare(blockStart(y))).flatMap(x => {
      const t = data.entregas.find(e => e.uid === x.task_uid);
      if (!t) return [];
      const vence = madridLocal(t.deadline_utc), fijado = minutosFijados(data.eventos, t.uid, vence);
      if (!fijado) return [x];
      if (!resto.has(t.uid)) {
        const hecho = data.bloques.filter(v => v.task_uid === t.uid && blockStart(v) < desde_local).reduce((n, v) => n + minutes(v.fin_local) - minutes(v.inicio_local), 0);
        resto.set(t.uid, Math.ceil(Number(t.horas_est ?? 2) * Number(t.factor_calibracion ?? 1) * 60) - fijado - hecho);
      }
      const dura = Math.min(minutes(x.fin_local) - minutes(x.inicio_local), resto.get(t.uid)!);
      if (dura <= 0) return [];
      resto.set(t.uid, resto.get(t.uid)! - dura);
      return [{ ...x, fin_local: timeString(minutes(x.inicio_local) + dura) }];
    });
    const bloques = [...quedan, ...expandEventos(data.eventos, lunes, domingo).filter(x => blockStart(x) >= desde_local)];
    await b.mutar(data, 'plan', { desde_local, hasta: domingo, bloques, entregas_snapshot: entregaSnapshot(data.entregas) });
  }
  b.avisar();
}

interface BloquePedido { evento: Evento; uid: string | null }

async function ponerEstudio(b: ControlBackend, a: Campos, quitar: (x: Bloque) => boolean = () => false): Promise<Hecho> {
  const { ahora, hoy, data, limites } = await b.cargar();
  const lista = Array.isArray(a.bloques) ? a.bloques : [];
  if (!lista.length || lista.length > MAX_BLOQUES) throw new NoValido(`Pasa entre 1 y ${MAX_BLOQUES} bloques en «bloques».`);
  const nuevos: BloquePedido[] = lista.map((x: Campos) => {
    const t = pideTramo(x?.inicio, x?.fin);
    const uid = texto(x.uid) || null, entrega = uid ? data.entregas.find(e => e.uid === uid) : undefined;
    if (uid && (!entrega || !esCandidata(entrega))) throw new NoValido(`No hay ninguna entrega pendiente con uid=${uid}. Míralo en ver_todo.`);
    const titulo = texto(x.titulo, 180) || (entrega ? `Estudiar: ${corto(entrega.titulo)}`.slice(0, 200) : '');
    if (!titulo) throw new NoValido('Cada bloque necesita «uid» (la entrega) o «titulo».');
    const vence = entrega ? madridLocal(entrega.deadline_utc) : null;
    const base = { id: `estudio:${uid || ''}|${newId()}`, titulo, inicio_local: t.inicio, fin_local: t.fin, tipo: 'fijo' as const, bloqueo: true, area: 'otro' as const };
    if (x.dias !== undefined) {
      const desde = x.desde === undefined ? hoy : pideFecha(x.desde, 'desde', hoy);
      const hasta = x.hasta === undefined ? vence?.slice(0, 10) : pideFecha(x.hasta, 'hasta', desde);
      if (!hasta) throw new NoValido(`«${titulo}» se repite: dime hasta qué día en «hasta».`);
      if (hasta < desde) throw new NoValido(`«${titulo}»: acaba (${hasta}) antes de empezar.`);
      const evento: Evento = { ...base, dias_semana: pideDias(x.dias), fecha_inicio: desde, fecha_fin: hasta };
      if (!expandEventos([evento], desde, hasta).length) throw new NoValido(`«${titulo}» no cae ningún día entre ${desde} y ${hasta}.`);
      return { uid, evento };
    }
    const fecha = pideFecha(x.fecha, 'fecha', hoy);
    if (`${fecha}T${t.inicio}` < ahora) throw new NoValido(`${fecha} ${t.inicio} ya ha pasado.`);
    if (vence && `${fecha}T${t.fin}` > vence) throw new NoValido(`«${titulo}»: ${fecha} ${t.fin} es después de la entrega (${vence.replace('T', ' ')}).`);
    return { uid, evento: { ...base, dias_semana: null, fecha_inicio: fecha, fecha_fin: fecha } };
  });

  // Clashes with the timetable, the agenda or each other
  const ultimo = nuevos.map(x => x.evento.fecha_fin!).sort().at(-1)!;
  const sesiones = nuevos.flatMap(x => expandEventos([x.evento], x.evento.fecha_inicio, x.evento.fecha_fin!));
  const ocupado = [
    ...expandEventos(data.eventos.filter(e => e.tipo !== 'flexible' || e.bloqueo), hoy, ultimo).map(x => ({ fecha: x.fecha, inicio: x.inicio_local, fin: x.fin_local, titulo: x.titulo })),
    ...(await b.tareas(hoy, ultimo)).filter(t => t.time && !t.completed).map(t => ({ fecha: t.date, inicio: t.time.slice(0, 5),
      fin: t.endTime?.slice(0, 5) || timeString(Math.min(1439, minutes(t.time) + (t.durationMinutes || 60))), titulo: t.title })),
  ];
  const choques = new Set<string>();
  sesiones.forEach((s, i) => {
    const tramo = { inicio: s.inicio_local, fin: s.fin_local };
    for (const o of ocupado) if (o.fecha === s.fecha && pisa(tramo, o)) choques.add(`${s.fecha} ${s.inicio_local}–${s.fin_local} con ${o.titulo} (${o.inicio}–${o.fin})`);
    for (const o of sesiones.slice(i + 1)) if (o.fecha === s.fecha && pisa(tramo, { inicio: o.inicio_local, fin: o.fin_local })) choques.add(`${s.fecha}: dos bloques de estudio a la vez (${s.inicio_local} y ${o.inicio_local})`);
  });
  if (choques.size && a.aunque_choque !== true) {
    throw new NoValido(`No he guardado nada: ${choques.size === 1 ? 'choca' : `hay ${choques.size} choques`}: ${[...choques].slice(0, 8).join('; ')}. Cambia esas horas, o repite con aunque_choque:true si el usuario lo quiere así.`);
  }

  const estorba = (x: Bloque) => quitar(x) || sesiones.some(s => s.fecha === x.fecha && pisa({ inicio: s.inicio_local, fin: s.fin_local }, { inicio: x.inicio_local, fin: x.fin_local }));
  const uids = new Set(nuevos.map(x => x.uid).filter(Boolean));
  const deEstaSemana = planActual(data, hoy, ahora, limites).bloques.filter(x => x.task_uid && blockStart(x) >= ahora);
  const recolocar = deEstaSemana.some(x => !quitar(x) && estorba(x) && !uids.has(x.task_uid));
  const puestos: string[] = [];
  const actual = (await b.cargar()).data;
  try {
    for (const { evento } of nuevos) { await guardarEvento((d, x, p) => b.mutar(d, x, p), actual, evento); puestos.push(evento.id); }
  } catch (err) {
    // All or nothing: half a study plan would be worse than none
    for (const id of puestos) { const { data: d } = await b.cargar(); await b.mutar(d, 'eliminar_evento', { id }); }
    throw err;
  }
  if (recolocar) await recalcular(b, limites);
  else await guardarSinMover(b, data, ahora, limites, sesiones.map(s => s.fecha), estorba);
  const total = sesiones.reduce((n, s) => n + minutes(s.fin_local) - minutes(s.inicio_local), 0);
  const frases = [`Puesto en el plan: ${sesiones.length} ${sesiones.length === 1 ? 'sesión' : 'sesiones'}, ${horas(total)} en total, del ${sesiones.map(s => s.fecha).sort()[0]} al ${sesiones.map(s => s.fecha).sort().at(-1)}.`];
  if (choques.size) frases.push(`Se pisa con: ${[...choques].slice(0, 5).join('; ')}.`);
  if (recolocar) frases.push('He recolocado el estudio automático que estaba en esas horas.');
  return { frases, deshacer: [{ tipo: 'eventos', ids: puestos, titulo: 'ese estudio' }] };
}

async function moverEstudio(b: ControlBackend, a: Campos): Promise<Hecho> {
  const { ahora, hoy, data, limites } = await b.cargar();
  const fecha = pideFecha(a.fecha, 'fecha', hoy), inicio = pideHora(a.inicio, 'inicio');
  const bloque = planActual(data, fecha, ahora, limites).bloques.find(x => x.task_uid === a.uid && x.fecha === fecha && x.inicio_local.slice(0, 5) === inicio);
  if (!bloque) throw new NoValido(`No hay estudio automático de uid=${texto(a.uid)} el ${fecha} a las ${inicio}. Míralo en ver_todo; si es «fijado», usa modificar_evento.`);
  const nuevaFecha = a.nueva_fecha === undefined ? fecha : pideFecha(a.nueva_fecha, 'nueva_fecha', hoy), nuevo = pideHora(a.nuevo_inicio, 'nuevo_inicio');
  const dura = minutes(bloque.fin_local) - minutes(bloque.inicio_local);
  if (a.nuevo_fin === undefined && minutes(nuevo) + dura > 1439) throw new NoValido('A esa hora no cabe antes de medianoche.');
  const fin = a.nuevo_fin === undefined ? timeString(minutes(nuevo) + dura) : pideHora(a.nuevo_fin, 'nuevo_fin');
  const r = await ponerEstudio(b, { bloques: [{ uid: bloque.task_uid, fecha: nuevaFecha, inicio: nuevo, fin, titulo: `Estudiar: ${corto(bloque.titulo)}`.slice(0, 180) }], aunque_choque: a.aunque_choque },
    x => x.task_uid === bloque.task_uid && x.fecha === fecha && x.inicio_local.slice(0, 5) === inicio);
  return { ...r, frases: [`He movido ${corto(bloque.titulo)} del ${fecha} a las ${inicio} al ${nuevaFecha}, de ${nuevo} a ${fin}.`, ...r.frases.slice(1)] };
}

async function quitarEstudio(b: ControlBackend, a: Campos): Promise<Hecho> {
  const { ahora, hoy, data, limites } = await b.cargar();
  const fecha = pideFecha(a.fecha, 'fecha', hoy), uid = texto(a.uid), inicio = a.inicio === undefined ? '' : pideHora(a.inicio, 'inicio');
  const toca = (u: string | null, i: string, f: string) => (!uid || u === uid) && (!inicio || i.slice(0, 5) === inicio) && `${fecha}T${f}` > ahora;
  const base = planActual(data, fecha, ahora, limites).bloques;
  const autos = base.filter(x => x.fecha === fecha && x.task_uid && toca(x.task_uid, x.inicio_local, x.fin_local));
  const fijados = data.eventos.filter(e => e.id.startsWith('estudio:') && expandEventos([e], fecha, fecha).length && toca(uidDeEstudio(e.id), e.inicio_local, e.fin_local));
  if (!autos.length && !fijados.length) throw new NoValido(`El ${fecha} no hay estudio que quitar con esos datos. Míralo en ver_todo.`);
  const deshacer: DeshacerControl[] = [];
  for (const e of fijados) {
    if (enSerie(e)) deshacer.push(...(await saltarDia(b, e.id, fecha)).deshacer!);
    else {
      await b.mutar((await b.cargar()).data, 'eliminar_evento', { id: e.id });
      deshacer.push({ tipo: 'evento_previo', evento: eventoLimpio(e), titulo: e.titulo });
    }
  }
  // Today's deliverables also move to tomorrow, so a later replanning does not bring them back tonight
  const suyas = [...new Set(autos.map(x => x.task_uid!))];
  if (fecha === hoy) for (const u of suyas) await b.mutar((await b.cargar()).data, 'aplazar', { uid: u });
  // The days up to that one stay as they were; the hours taken out are shared among the rest of the week
  const fresco = await b.cargar();
  const quitado = new Set(autos.map(x => x.id));
  const antes = base.filter(x => x.task_uid && x.fecha <= fecha && !quitado.has(x.id));
  const semana = entradaSemana(fresco.data, fecha, fresco.ahora, limites);
  const input = { ...semana, corte_local: `${addDays(fecha, 1)}T00:00`, bloques_previos: [
    ...fresco.data.bloques.filter(x => x.fecha < semana.desde || blockStart(x) < fresco.ahora), ...antes.filter(x => blockStart(x) >= fresco.ahora)] };
  const plan = generatePlan(input);
  const desde_local = [fresco.ahora, `${input.desde}T00:00`].sort().at(-1)!;
  const fijos = expandEventos(fresco.data.eventos, input.desde, fecha).filter(x => blockStart(x) >= desde_local);
  const bloques = [...plan.bloques.filter(x => blockStart(x) >= desde_local && !(x.evento_id && x.fecha <= fecha)), ...fijos];
  await b.mutar(fresco.data, 'plan', { desde_local, hasta: input.hasta, bloques, entregas_snapshot: entregaSnapshot(fresco.data.entregas) });
  b.avisar();
  const nombres = [...new Set([...autos.map(x => corto(x.titulo)), ...fijados.map(e => e.titulo)])];
  const frases = [`Quitado del ${fecha}: ${nombres.join(', ')}.`];
  for (const u of suyas) {
    const luego = plan.bloques.find(x => x.task_uid === u && x.fecha > fecha), t = data.entregas.find(e => e.uid === u)!;
    frases.push(luego ? `${corto(t.titulo)} sigue el ${diaLegible(luego.fecha)} a las ${luego.inicio_local}.` : `${corto(t.titulo)} ya no tiene más sitio esta semana.`);
  }
  return { frases, ...(deshacer.length && !autos.length ? { deshacer } : {}) };
}

function eventoPropio(data: PlannerData, id: unknown): Evento {
  const e = data.eventos.find(x => x.id === id);
  if (!e) throw new NoValido(`No hay ningún horario con evento_id=${texto(id)}. Míralo en ver_todo.`);
  if (esDeTarea(e.id)) throw new NoValido(`«${e.titulo}» viene de una tarea de la agenda: cambia la tarea (tarea_id).`);
  return eventoLimpio(e);
}

// One day less of a weekly schedule: the series ends the day before and goes on the day after
async function saltarDia(b: ControlBackend, id: unknown, fecha: string): Promise<Hecho> {
  const { hoy, data } = await b.cargar();
  const e = eventoPropio(data, id);
  if (!enSerie(e)) throw new NoValido(`«${e.titulo}» no se repite: usa eliminar_evento.`);
  pideFecha(fecha, 'fecha', hoy);
  if (!expandEventos([e], fecha, fecha).length) throw new NoValido(`El ${diaLegible(fecha)} no toca «${e.titulo}».`);
  const lejos = e.fecha_fin || addDays(fecha, 7);
  const quedaAntes = fecha > e.fecha_inicio && expandEventos([e], e.fecha_inicio, addDays(fecha, -1)).length > 0;
  const quedaDespues = fecha < lejos && expandEventos([e], addDays(fecha, 1), lejos).length > 0;
  const deshacer: DeshacerControl[] = [];
  if (quedaDespues) {
    const sufijo = newId(), nuevo = e.id.startsWith('estudio:') ? `estudio:${uidDeEstudio(e.id) || ''}|${sufijo}` : `serie:${sufijo}`;
    await guardarEvento((d, x, p) => b.mutar(d, x, p), data, { ...e, id: nuevo, fecha_inicio: addDays(fecha, 1) });
    deshacer.push({ tipo: 'eventos', ids: [nuevo], titulo: `el resto de ${e.titulo}` });
  }
  const { data: d2 } = await b.cargar();
  if (quedaAntes) await guardarEvento((d, x, p) => b.mutar(d, x, p), d2, { ...e, fecha_fin: addDays(fecha, -1) });
  else await b.mutar(d2, 'eliminar_evento', { id: e.id });
  deshacer.push({ tipo: 'evento_previo', evento: e, titulo: e.titulo });
  return { frases: [`El ${diaLegible(fecha)} ya no hay ${e.titulo}; los demás días sigue igual.`], deshacer };
}

async function cambiarHorario(b: ControlBackend, a: Campos, nuevo: boolean): Promise<Hecho> {
  const { hoy, data, limites } = await b.cargar();
  const antes = nuevo ? null : eventoPropio(data, a.evento_id);
  const dias = a.dias === undefined ? antes?.dias_semana ?? null : pideDias(a.dias);
  if (nuevo && !dias) throw new NoValido('Faltan los «dias». Para algo de un solo día, usa anadir_actividad.');
  const titulo = texto(a.titulo) || antes?.titulo || '';
  if (!titulo) throw new NoValido('Falta el «titulo».');
  const inicio = a.inicio === undefined && antes ? antes.inicio_local : pideHora(a.inicio, 'inicio');
  // Only the start changes: it lasts the same
  const finIgual = antes && a.inicio !== undefined ? timeString(Math.min(1439, minutes(inicio) + minutes(antes.fin_local) - minutes(antes.inicio_local))) : antes?.fin_local;
  const t = pideTramo(inicio, a.fin === undefined ? finIgual : a.fin);
  if (a.area !== undefined && !AREAS.includes(a.area as any)) throw new NoValido(`«area» tiene que ser: ${AREAS.join(', ')}.`);
  if (a.fecha !== undefined && dias) throw new NoValido('Es un horario que se repite: para un día suelto usa saltar_dia y anadir_actividad.');
  const fecha = a.fecha === undefined ? null : pideFecha(a.fecha, 'fecha', hoy);
  const evento: Evento = {
    id: antes?.id || `fijo:${newId()}`, titulo, inicio_local: t.inicio, fin_local: t.fin, dias_semana: dias,
    fecha_inicio: fecha || (a.desde === undefined ? antes?.fecha_inicio || hoy : pideFecha(a.desde, 'desde')),
    fecha_fin: fecha || (a.hasta === undefined ? (dias && antes && !enSerie(antes) ? null : antes?.fecha_fin ?? null) : pideFecha(a.hasta, 'hasta')),
    // Written or changed by the assistant: always fixed, the plan goes around it
    tipo: 'fijo', bloqueo: true, area: (a.area as Evento['area']) || antes?.area || areaDe(titulo),
  };
  if (antes && JSON.stringify(evento) === JSON.stringify(antes)) throw new NoValido('No has dicho nada que cambiar.');
  await guardarEvento((d, x, p) => b.mutar(d, x, p), data, evento);
  // Its copy in the agenda follows
  const deshacer: DeshacerControl[] = [nuevo ? { tipo: 'eventos', ids: [evento.id], titulo } : { tipo: 'evento_previo', evento: antes!, titulo: antes!.titulo }];
  if (antes && !enSerie(antes)) {
    const copia = (await b.tareas(antes.fecha_inicio, antes.fecha_inicio)).find(x => gemelo([antes], x));
    if (copia) {
      await b.guardarTarea({ ...copia, title: titulo, date: evento.fecha_inicio, time: t.inicio, endTime: t.fin, durationMinutes: minutes(t.fin) - minutes(t.inicio) });
      deshacer.push({ tipo: 'tarea', anterior: copia, titulo });
    }
  }
  await recalcular(b, limites);
  const cuando = dias ? `${dias.map(d => DIAS[Number(d)]).join(', ')}, de ${t.inicio} a ${t.fin}${evento.fecha_fin ? `, hasta el ${evento.fecha_fin}` : ''}` : `el ${evento.fecha_inicio}, de ${t.inicio} a ${t.fin}`;
  return { frases: [`${nuevo ? 'Añadido' : 'Cambiado'}: ${titulo}, ${cuando}. Plan recalculado.`], deshacer };
}

const buscarTarea = async (b: ControlBackend, hoy: string, id: unknown) => {
  const t = (await b.tareas(addDays(hoy, -60), addDays(hoy, 365))).find(x => x.id === id);
  if (!t) throw new NoValido(`No hay ninguna tarea con tarea_id=${texto(id)}. Míralo en ver_todo.`);
  return t;
};

async function cambiarTarea(b: ControlBackend, a: Campos, tipo: string): Promise<Hecho> {
  const { hoy, data, limites } = await b.cargar();
  if (a.prioridad !== undefined && !PRIORIDADES.includes(a.prioridad as any)) throw new NoValido(`«prioridad» tiene que ser: ${PRIORIDADES.join(', ')}.`);
  if (tipo === 'anadir_tarea') {
    const titulo = texto(a.titulo), date = pideFecha(a.fecha, 'fecha', hoy), inicio = pideHora(a.inicio, 'inicio');
    if (!titulo) throw new NoValido('Falta el «titulo».');
    const t = pideTramo(inicio, a.fin === undefined ? timeString(Math.min(1439, minutes(inicio) + 60)) : a.fin), zona = areaDe(titulo);
    const tarea: TaskItem = { id: `jarvis-${newId()}`, title: titulo, category: zona === 'gym' || zona === 'karate' ? 'Sports/Karate' : zona === 'trabajo' ? 'Work' : 'Personal',
      date, time: t.inicio, endTime: t.fin, durationMinutes: minutes(t.fin) - minutes(t.inicio), priority: (a.prioridad as TaskItem['priority']) || 'media',
      ...(texto(a.notas, 1000) ? { notes: texto(a.notas, 1000) } : {}), sourceType: 'text', completed: false };
    await b.guardarTarea(tarea);
    return { frases: [`Tarea añadida: ${titulo}, el ${date} de ${t.inicio} a ${t.fin}.`], deshacer: [{ tipo: 'tarea_nueva', id: tarea.id, titulo }] };
  }
  const antes = await buscarTarea(b, hoy, a.tarea_id);
  const copia = gemelo(data.eventos, antes);
  const deshacer: DeshacerControl[] = [{ tipo: 'tarea', anterior: antes, titulo: antes.title }];
  if (tipo === 'completar_tarea') {
    await b.guardarTarea({ ...antes, completed: true });
    return { frases: [`Hecho: ${antes.title}.`], deshacer };
  }
  if (copia) deshacer.push({ tipo: 'evento_previo', evento: { ...eventoLimpio(copia), tipo: copia.tipo === 'social' ? 'fijo' : copia.tipo }, titulo: copia.titulo });
  if (tipo === 'borrar_tarea') {
    await b.borrarTarea(antes.id);
    if (copia) { await b.mutar((await b.cargar()).data, 'eliminar_evento', { id: copia.id }); await recalcular(b, limites); }
    return { frases: [`He quitado ${antes.title} de tu agenda.`], deshacer };
  }
  const inicio = a.inicio === undefined ? antes.time.slice(0, 5) : pideHora(a.inicio, 'inicio');
  const dura = antes.endTime ? Math.max(15, minutes(antes.endTime) - minutes(antes.time)) : antes.durationMinutes || 60;
  const t = pideTramo(inicio, a.fin === undefined ? timeString(Math.min(1439, minutes(inicio) + dura)) : a.fin);
  const tarea: TaskItem = { ...antes, title: texto(a.titulo) || antes.title, date: a.fecha === undefined ? antes.date : pideFecha(a.fecha, 'fecha', hoy), time: t.inicio, endTime: t.fin,
    durationMinutes: minutes(t.fin) - minutes(t.inicio), ...(a.notas !== undefined ? { notes: texto(a.notas, 1000) || undefined } : {}), ...(a.prioridad ? { priority: a.prioridad as TaskItem['priority'] } : {}) };
  await b.guardarTarea(tarea);
  if (copia) {
    await guardarEvento((d, x, p) => b.mutar(d, x, p), (await b.cargar()).data, { ...eventoLimpio(copia), tipo: copia.tipo === 'social' ? 'fijo' : copia.tipo, titulo: tarea.title,
      inicio_local: t.inicio, fin_local: t.fin, fecha_inicio: tarea.date, fecha_fin: tarea.date });
    await recalcular(b, limites);
  }
  return { frases: [`Cambiado: ${tarea.title}, el ${tarea.date} de ${t.inicio} a ${t.fin}.`], deshacer };
}

async function cambiarPendiente(b: ControlBackend, a: Campos, tipo: string): Promise<Hecho> {
  if (tipo === 'anadir_pendiente') {
    const titulo = texto(a.titulo, 300);
    if (!titulo) throw new NoValido('Falta el «titulo».');
    const p: Pendiente = { id: `p-${newId()}`, titulo, tema: texto(a.tema, 80) || 'Personal', vence: a.vence === undefined ? null : pideFecha(a.vence, 'vence'), hecho: false, activo: true };
    await b.guardarPendiente(p);
    return { frases: [`Apuntado en pendientes: ${titulo}.`], deshacer: [{ tipo: 'pendiente', anterior: { ...p, activo: false }, titulo }] };
  }
  const p = (await b.pendientes()).find(x => x.id === a.pendiente_id);
  if (!p) throw new NoValido(`No hay ningún pendiente con pendiente_id=${texto(a.pendiente_id)}. Míralo en ver_todo.`);
  await b.guardarPendiente(tipo === 'borrar_pendiente' ? { ...p, activo: false } : { ...p, hecho: true });
  return { frases: [tipo === 'borrar_pendiente' ? `He quitado ${p.titulo} de pendientes.` : `Hecho: ${p.titulo}.`], deshacer: [{ tipo: 'pendiente', anterior: p, titulo: p.titulo }] };
}

const AJUSTES = ['hora_inicio_dia', 'hora_fin_dia', 'margen_min', 'max_horas_profundas_dia', 'franja_profunda_inicio', 'franja_profunda_fin', 'max_deuda_horas'] as const;
async function cambiarAjustes(b: ControlBackend, a: Campos): Promise<Hecho> {
  const { data, limites } = await b.cargar();
  const cambios = Object.fromEntries(AJUSTES.filter(k => a[k] !== undefined).map(k => [k, a[k]])) as Partial<Parametros>;
  if (!Object.keys(cambios).length) throw new NoValido(`Di qué ajuste cambiar: ${AJUSTES.join(', ')}.`);
  for (const k of AJUSTES) if (k in cambios && typeof cambios[k] !== typeof data.parametros[k]) throw new NoValido(`«${k}» no vale así; ahora es ${data.parametros[k]}.`);
  try { validateParametros({ ...data.parametros, ...cambios }); } catch (err: any) { throw new NoValido(err.message); }
  const anterior = Object.fromEntries(Object.keys(cambios).map(k => [k, data.parametros[k as keyof Parametros]])) as Partial<Parametros>;
  await b.mutar(data, 'parametros', cambios);
  await recalcular(b, limites);
  return { frases: [`Ajustes cambiados: ${Object.entries(cambios).map(([k, v]) => `${k} = ${v}`).join(', ')}. Plan recalculado.`], deshacer: [{ tipo: 'ajustes', anterior, titulo: 'los ajustes' }] };
}

// The voice assistant's actions, checked against everything there is (not only the next days)
async function accionDeVoz(b: ControlBackend, a: Campos): Promise<Hecho> {
  const { ahora, hoy, data } = await b.cargar();
  const uni = await b.asignaturasUni().catch(() => []), moodle = await b.asignaturasMoodle().catch(() => []);
  const entregas = data.entregas.filter(esCandidata).map(t => ({ uid: t.uid, titulo: t.titulo, vence_local: madridLocal(t.deadline_utc), horas_est: t.horas_est ?? null, asignatura: t.asignatura_codigo || undefined }));
  const ctx: ContextoAsistente = { ahora_local: ahora, dia_semana: DIAS[diaSemana(hoy)], entregas, bloques: [], agenda: [],
    asignaturas: [...uni.map(s => ({ id: s.id, code: s.code, name: s.name })), ...moodle.map(s => ({ id: s.codigo, code: s.codigo, name: s.nombre }))],
    eventos: data.eventos.map(e => ({ evento_id: e.id, titulo: e.titulo, tipo: e.tipo, dias: enSerie(e) ? e.dias_semana!.map(Number) : null, fecha: enSerie(e) ? null : e.fecha_inicio,
      inicio: e.inicio_local.slice(0, 5), fin: e.fin_local.slice(0, 5) })) };
  if (a.uid !== undefined && !entregas.some(e => e.uid === a.uid)) throw new NoValido(`No hay ninguna entrega pendiente con uid=${texto(a.uid)}. Míralo en ver_todo.`);
  let quien: BackendAsistente = b;
  if (a.tipo === 'eliminar_evento') eventoPropio(data, a.evento_id);
  if (a.tipo === 'anadir_deber') {
    const pedida = texto(a.asignatura, 80);
    if (!pedida) throw new NoValido('Falta la «asignatura».');
    let s: UniversitySubject | undefined = uni.find(x => [x.id, x.code, x.name].some(v => normal(v) === normal(pedida)));
    if (!s) {
      const m = moodle.find(x => normal(x.codigo) === normal(pedida) || normal(x.nombre) === normal(pedida));
      s = { id: newId(), name: m?.nombre || pedida, code: m?.codigo || normal(pedida).replace(/[^a-z0-9]/g, '').slice(0, 3).toUpperCase() || 'UNI', color: 'indigo' };
    }
    ctx.asignaturas = [{ id: s.id, code: s.code, name: s.name }];
    a = { ...a, asignatura_id: s.id };
    quien = { ...b, asignaturasUni: async () => [s!] };
  }
  const accion = validarAccion(a, ctx);
  if (!accion) throw new NoValido('Faltan datos o no valen (¿fecha pasada, hora mal escrita, nada que cambiar?).');
  const evento = accion.tipo === 'eliminar_evento' ? data.eventos.find(e => e.id === accion.evento_id) : undefined;
  const r = await ejecutarAccionCon(quien, accion, [], a.confirmado === true);
  if (r.tareaNueva) await b.guardarTarea(r.tareaNueva);
  const deshacer: DeshacerControl[] = r.deshacer ? [r.deshacer] : [];
  if (evento && !r.confirmar && !enSerie(evento)) {
    const copia = (await b.tareas(evento.fecha_inicio, evento.fecha_inicio)).find(t => gemelo([evento], t));
    if (copia) { await b.borrarTarea(copia.id); deshacer.push({ tipo: 'tarea', anterior: copia, titulo: copia.title }); }
  }
  return { frases: r.frases, confirmar: r.confirmar, deshacer };
}

async function una(b: ControlBackend, a: Campos): Promise<Hecho> {
  const tipo = String(a?.tipo || '');
  switch (tipo) {
    case 'poner_estudio': return ponerEstudio(b, a);
    case 'mover_estudio': return moverEstudio(b, a);
    case 'quitar_estudio': return quitarEstudio(b, a);
    case 'recalcular_plan': await recalcular(b, (await b.cargar()).limites); return { frases: ['Plan de esta semana recalculado.'] };
    case 'anadir_horario': return cambiarHorario(b, a, true);
    case 'modificar_evento': return cambiarHorario(b, a, false);
    case 'saltar_dia': {
      const r = await saltarDia(b, a.evento_id, pideFecha(a.fecha, 'fecha'));
      await recalcular(b, (await b.cargar()).limites);
      return r;
    }
    case 'anadir_tarea': case 'modificar_tarea': case 'completar_tarea': case 'borrar_tarea': return cambiarTarea(b, a, tipo);
    case 'anadir_pendiente': case 'completar_pendiente': case 'borrar_pendiente': return cambiarPendiente(b, a, tipo);
    case 'cambiar_ajustes': return cambiarAjustes(b, a);
    case 'recuperar_entrega': {
      const { data } = await b.cargar();
      const t = data.entregas.find(e => e.uid === a.uid && e.estado !== 'pendiente');
      if (!t) throw new NoValido(`No hay ninguna entrega hecha ni descartada con uid=${texto(a.uid)}.`);
      return { frases: (await deshacerCon(b, { tipo: 'estados', cambios: [{ uid: t.uid, estado: 'pendiente' }], titulo: t.titulo })).frases };
    }
    default:
      if (!(TIPOS_CONTROL as readonly string[]).includes(tipo)) throw new NoValido(`No existe la acción «${tipo}». Las que hay: ${TIPOS_CONTROL.join(', ')}.`);
      return accionDeVoz(b, a);
  }
}

async function deshacerUna(b: ControlBackend, d: DeshacerControl): Promise<string[]> {
  switch (d?.tipo) {
    case 'ajustes': await b.mutar((await b.cargar()).data, 'parametros', d.anterior); await recalcular(b, (await b.cargar()).limites); return ['He dejado los ajustes como estaban.'];
    case 'tarea_nueva': await b.borrarTarea(d.id); return [`He quitado ${d.titulo}.`];
    case 'pendiente': await b.guardarPendiente(d.anterior); return [`He dejado ${d.titulo} como estaba.`];
    case 'eventos': case 'deber': case 'tarea': case 'estados': case 'entrega_moodle': case 'deber_previo': case 'evento_previo': {
      const r = await deshacerCon(b, d);
      if (r.restaurarTarea) await b.guardarTarea(r.restaurarTarea);
      if (r.quitarTarea) await b.borrarTarea(r.quitarTarea);
      return r.frases;
    }
    default: throw new NoValido('Eso no se puede deshacer.');
  }
}

export interface ResultadoControl { texto: string; ok: boolean; deshacer: DeshacerControl[] }

export async function cambiarAgenda(b: ControlBackend, args: Record<string, unknown> = {}): Promise<ResultadoControl> {
  const lista = Array.isArray(args.acciones) ? args.acciones as Campos[] : [], vuelta = Array.isArray(args.deshacer) ? args.deshacer as DeshacerControl[] : [];
  if (!lista.length && !vuelta.length) return { texto: 'Pasa las acciones en «acciones».', ok: false, deshacer: [] };
  if (lista.length > MAX_ACCIONES) return { texto: `Como mucho ${MAX_ACCIONES} acciones por llamada (un plan de estudio entero es una sola: poner_estudio con todos sus bloques). No he hecho nada.`, ok: false, deshacer: [] };
  const lineas: string[] = [], deshacer: DeshacerControl[] = [];
  let bien = 0;
  const intentar = async (nombre: string, f: () => Promise<Hecho>) => {
    try {
      const r = await f();
      if (r.confirmar) { lineas.push(`? ${nombre}: SIN HACER, falta su sí. Pregúntale: ${r.frases.join(' ')}`); return; }
      bien++;
      lineas.push(`✓ ${nombre}: ${r.frases.join(' ')}`);
      deshacer.unshift(...(r.deshacer || []));
    } catch (err: any) {
      lineas.push(`✗ ${nombre}: NO HECHO. ${err?.message || err}`);
    }
  };
  for (const d of vuelta) await intentar('deshacer', async () => ({ frases: await deshacerUna(b, d) }));
  for (const a of lista) await intentar(String(a?.tipo || '¿?'), () => una(b, a));
  // Whatever was written comes before the automatic plan, which only fills the free hours
  if (bien) {
    try { lineas.push(...await apartarEstudio(b)); }
    catch (err: any) { lineas.push(`⚠ Los cambios están guardados, pero no he podido apartar el estudio que caía encima: ${err?.message || err}. Prueba con recalcular_plan.`); }
  }
  return { texto: lineas.join('\n'), ok: bien > 0 || lineas.some(l => l.startsWith('?')), deshacer };
}
