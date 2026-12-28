import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cambiarAgenda, TIPOS_CONTROL, verTodo, type ControlBackend, type Pendiente } from '../src/asistente/mcpControl';
import { atenderMcp, llamarHerramienta } from '../src/asistente/mcpGym';
import { ejecutarAccionCon } from '../src/asistente/acciones';
import { planActual } from '../src/asistente/logica';
import { DEFAULT_PARAMETROS, type Bloque, type Evento } from '../src/planner/types';
import { ocupadosDeTareas, type PlannerData } from '../src/planner/data';
import { toDbRow } from '../src/utils/tareasDb';
import { generatePlan } from '../src/planner/engine';
import { blockStart } from '../src/planner/time';
import type { TaskItem } from '../src/types';
import { entrega, evento, input } from './fixtures/planificador/inputs';

// Entirely fictional data. 2030-10-07 is a Monday. The backend behaves like the database: rows, revisions and the
// planner RPC (it refuses an old revision and blocks outside the week), so what is checked is what the app would show.
const LUNES = '2030-10-07', AHORA = `${LUNES}T09:00`;

function cuenta() {
  const s = {
    ahora: AHORA, rev: 1, planRev: 0,
    entregas: [
      entrega('m1', { titulo: '[DEM] Práctica inventada', deadline_utc: '2030-10-11T21:00:00Z', horas_est: 4 }),
      entrega('m2', { titulo: '[DEM] Lectura inventada', deadline_utc: '2030-10-12T21:00:00Z', horas_est: 2 }),
    ],
    eventos: [evento({ id: 'clase', titulo: 'Clase ficticia', dias_semana: [1, 3], fecha_inicio: '2030-09-01', inicio_local: '10:00', fin_local: '12:00', area: 'clase' })] as Evento[],
    bloques: [] as Bloque[], parametros: { ...DEFAULT_PARAMETROS },
    tareas: [{ id: 't1', title: 'Dentista inventado', category: 'Personal', date: '2030-10-08', time: '17:00', endTime: '18:00', durationMinutes: 60, priority: 'media', sourceType: 'manual', completed: false }] as TaskItem[],
    pendientes: [{ id: 'p1', titulo: 'Comprar folios', tema: 'Personal', vence: null, hecho: false, activo: true }] as Pendiente[],
    llamadas: [] as string[],
  };
  const datos = (): PlannerData => structuredClone({ revision: String(s.rev), plan_revision: s.planRev ? String(s.planRev) : '', entregas: s.entregas, eventos: s.eventos,
    parametros: s.parametros, bloques: s.bloques, deuda: [], ocupados: ocupadosDeTareas(s.tareas.map(t => toDbRow(t))) });
  const b: ControlBackend = {
    cargar: async () => ({ ahora: s.ahora, hoy: s.ahora.slice(0, 10), data: datos(), limites: undefined }),
    mutar: async (data, accion, x: any) => {
      if (data.revision !== String(s.rev)) throw new Error('El plan ha cambiado');
      s.llamadas.push(accion);
      if (accion === 'social') { s.eventos = [...s.eventos, structuredClone({ ...x.evento, area: 'social' })]; s.bloques = [...s.bloques.filter(v => blockStart(v) < x.desde_local || v.fecha > x.hasta), ...structuredClone(x.bloques.filter((v: Bloque) => blockStart(v) >= x.desde_local))]; }
      else if (accion === 'evento') s.eventos = [...s.eventos.filter(e => e.id !== x.id), structuredClone(x)];
      else if (accion === 'eliminar_evento') s.eventos = s.eventos.filter(e => e.id !== x.id);
      else if (accion === 'parametros') Object.assign(s.parametros, x);
      else if (accion === 'aplazar') Object.assign(s.entregas.find(e => e.uid === x.uid)!, { plan_no_antes_de: '2030-10-08T00:00' });
      else if (accion === 'entrega') Object.assign(s.entregas.find(e => e.uid === x.uid)!, { estado: x.estado });
      else if (accion === 'plan') {
        assert.ok(x.desde_local >= s.ahora, 'nada en el pasado');
        for (const v of x.bloques) assert.ok(v.fecha <= x.hasta, 'bloque fuera de la semana');
        s.bloques = [...s.bloques.filter(v => blockStart(v) < x.desde_local || v.fecha > x.hasta), ...structuredClone(x.bloques.filter((v: Bloque) => blockStart(v) >= x.desde_local))];
      } else throw new Error(accion);
      s.rev++;
      if (accion === 'plan' || accion === 'social') s.planRev = s.rev;
      data.revision = String(s.rev);
    },
    estadosMoodle: async (uids, estado) => { for (const e of s.entregas) if (uids.includes(e.uid)) e.estado = estado; },
    editarMoodle: async (uid, c) => { Object.assign(s.entregas.find(e => e.uid === uid)!, c); },
    trabajosUni: async () => [], guardarTrabajo: async (t, a) => { s.llamadas.push(`trabajo:${a.name}:${t.title}`); },
    asignaturasUni: async () => [{ id: 'fis', name: 'Física inventada', code: 'FIS', color: 'indigo' }], asignaturasMoodle: async () => [{ codigo: 'DEM', nombre: 'Demostración' }],
    avisar: () => undefined,
    tareas: async (d, h) => structuredClone(s.tareas.filter(t => t.date >= d && t.date <= h)),
    guardarTarea: async t => { s.tareas = [...s.tareas.filter(x => x.id !== t.id), t]; },
    borrarTarea: async id => { s.tareas = s.tareas.filter(t => t.id !== id); },
    pendientes: async () => s.pendientes, guardarPendiente: async p => { s.pendientes = [...s.pendientes.filter(x => x.id !== p.id), p]; },
    estudioHecho: async () => [{ dia: '2030-10-06', minutos: 45, meta: 30 }],
  };
  const estudio = (fecha?: string) => planActual(datos(), fecha || LUNES, s.ahora).bloques.filter(x => x.task_uid && (!fecha || x.fecha === fecha));
  const haz = (...acciones: Record<string, unknown>[]) => cambiarAgenda(b, { acciones });
  return { s, b, haz, estudio };
}

let c: ReturnType<typeof cuenta>;
beforeEach(() => { c = cuenta(); });

describe('Ver todo', () => {
  it('Sale cada cosa con el identificador que luego se pide para cambiarla', async () => {
    const t = await verTodo(c.b);
    for (const trozo of ['evento_id=clase', 'tarea_id=t1', 'uid=m1', 'pendiente_id=p1', 'id=fis', 'max_horas_profundas_dia = 4', '45 min de 30', 'estudio automático', 'libre:']) assert.ok(t.includes(trozo), trozo);
    assert.match(t, /lunes 2030-10-07 \(hoy\):/);
    const solo = await verTodo(c.b, { apartados: ['pendientes'] });
    assert.ok(solo.includes('p1') && !solo.includes('uid=m1'));
    assert.ok((await verTodo(c.b, { desde: '2030-10-14', dias: 99, apartados: ['plan'] })).includes('2030-11-13'));
  });
});

describe('Planes de estudio', () => {
  it('Pone el plan entero, cuenta para la entrega y sigue ahí cuando la app recalcula', async () => {
    const r = await c.haz({ tipo: 'poner_estudio', bloques: [
      { uid: 'm1', fecha: '2030-10-08', inicio: '09:00', fin: '11:00' }, { uid: 'm1', fecha: '2030-10-09', inicio: '18:00', fin: '19:00' },
      { titulo: 'Repasar inventos', dias: [1, 2, 3, 4, 5], desde: LUNES, hasta: '2030-10-18', inicio: '21:30', fin: '22:30' }] });
    assert.ok(r.ok, r.texto);
    assert.match(r.texto, /12 sesiones, 13 h/);
    const minutos = () => c.estudio().filter(x => x.task_uid === 'm1').reduce((n, x) => n + Number(x.fin_local.slice(0, 2)) * 60 + Number(x.fin_local.slice(3)) - Number(x.inicio_local.slice(0, 2)) * 60 - Number(x.inicio_local.slice(3)), 0);
    assert.ok(minutos() <= 60, `la app solo reparte lo que falta (${minutos()})`);
    await c.haz({ tipo: 'recalcular_plan' });
    assert.equal(minutos(), 60);
    assert.equal(c.s.eventos.filter(e => e.id.startsWith('estudio:')).length, 3);
    const t = await verTodo(c.b);
    assert.match(t, /09:00–11:00 Estudiar: Práctica inventada \[estudio fijado · evento_id=estudio:m1\|[^ ]+ · uid=m1\]/);
    assert.ok(t.includes('3 h fijadas'));
    const v = await cambiarAgenda(c.b, { deshacer: r.deshacer });
    assert.ok(v.ok, v.texto);
    assert.deepEqual(c.s.eventos.map(e => e.id), ['clase']);
  });

  it('Si choca con una clase o una tarea no guarda nada y dice con qué; con permiso, sí', async () => {
    const bloques = [{ titulo: 'Repaso', fecha: '2030-10-09', inicio: '11:00', fin: '13:00' }, { titulo: 'Repaso', fecha: '2030-10-08', inicio: '17:30', fin: '18:30' }];
    const r = await c.haz({ tipo: 'poner_estudio', bloques });
    assert.equal(r.ok, false);
    assert.match(r.texto, /Clase ficticia/); assert.match(r.texto, /Dentista inventado/);
    assert.equal(c.s.eventos.length, 1); assert.deepEqual(c.s.llamadas, []);
    assert.ok((await c.haz({ tipo: 'poner_estudio', bloques, aunque_choque: true })).ok);
    assert.equal(c.s.eventos.length, 3);
  });

  it('Rechaza ids inventados, horas pasadas, después de la entrega y repeticiones sin final', async () => {
    for (const [x, motivo] of [
      [{ uid: 'nada', fecha: '2030-10-08', inicio: '09:00', fin: '10:00' }, /uid=nada/], [{ titulo: 'X', fecha: LUNES, inicio: '08:00', fin: '10:00' }, /ya ha pasado/],
      [{ uid: 'm1', fecha: '2030-10-12', inicio: '09:00', fin: '10:00' }, /después de la entrega/], [{ titulo: 'X', dias: [1], inicio: '09:00', fin: '10:00' }, /hasta qué día/],
      [{ titulo: 'X', fecha: '2030-10-08', inicio: '10:00', fin: '9:00' }, /HH:mm/], [{ fecha: '2030-10-08', inicio: '09:00', fin: '10:00' }, /titulo/],
    ] as const) assert.match((await c.haz({ tipo: 'poner_estudio', bloques: [x] })).texto, motivo);
    assert.deepEqual(c.s.llamadas, []);
  });

  it('Mover un bloque cambia ese y solo ese', async () => {
    await c.haz({ tipo: 'recalcular_plan' });
    const antes = c.estudio(), uno = antes[0];
    const r = await c.haz({ tipo: 'mover_estudio', uid: uno.task_uid, fecha: uno.fecha, inicio: uno.inicio_local, nueva_fecha: '2030-10-10', nuevo_inicio: '09:00' });
    assert.ok(r.ok, r.texto);
    const ahora = c.estudio();
    assert.ok(!ahora.some(x => x.fecha === uno.fecha && x.inicio_local === uno.inicio_local), 'ya no está donde estaba');
    assert.deepEqual(ahora.map(blockStart), antes.slice(1).map(blockStart));
    assert.ok(c.s.eventos.some(e => e.id.startsWith(`estudio:${uno.task_uid}|`) && e.fecha_inicio === '2030-10-10' && e.inicio_local === '09:00'));
  });

  it('Lo que falló el 26 de diciembre: quitar el estudio de hoy lo pasa a los días siguientes y no vuelve', async () => {
    await c.haz({ tipo: 'recalcular_plan' });
    assert.ok(c.estudio(LUNES).length);
    const r = await c.haz({ tipo: 'quitar_estudio', fecha: LUNES });
    assert.ok(r.ok, r.texto);
    assert.equal(c.estudio(LUNES).length, 0);
    assert.ok(c.estudio().some(x => x.fecha > LUNES));
    assert.match(r.texto, /sigue el martes 2030-10-08/);
    await c.haz({ tipo: 'recalcular_plan' });
    assert.ok(!c.estudio(LUNES).some(x => x.task_uid === 'm1'), 'ni siquiera al recalcular');
    const libre = await c.haz({ tipo: 'bloquear_franja', fecha: LUNES, inicio: '09:00', fin: '23:00' });
    assert.ok(libre.ok, libre.texto);
    await c.haz({ tipo: 'recalcular_plan' });
    assert.equal(c.estudio(LUNES).length, 0, 'bloqueado, no entra nada');
  });

  it('Quitar solo una entrega de otro día deja lo demás; lo fijado que se repite solo pierde ese día', async () => {
    await c.haz({ tipo: 'poner_estudio', bloques: [{ titulo: 'Repaso', dias: [2, 3, 4], desde: LUNES, hasta: '2030-10-10', inicio: '08:00', fin: '08:45' }] });
    await c.haz({ tipo: 'recalcular_plan' });
    const lunes = c.estudio(LUNES).map(blockStart);
    const r = await c.haz({ tipo: 'quitar_estudio', fecha: '2030-10-09' });
    assert.ok(r.ok, r.texto);
    assert.deepEqual(c.estudio(LUNES).map(blockStart), lunes);
    const texto = await verTodo(c.b, { apartados: ['plan'] });
    const dia = (f: string) => texto.split(`${f}`).slice(1).join(f).split('libre:')[0];
    assert.ok(!dia('miércoles 2030-10-09').includes('Repaso'));
    assert.ok(dia('martes 2030-10-08').includes('Repaso') && dia('jueves 2030-10-10').includes('Repaso'));
  });
});

describe('Lo demás de la agenda', () => {
  it('Horario semanal: añadir, cambiar, saltar un día (y deshacer) y quitar con un «sí»', async () => {
    await c.haz({ tipo: 'anadir_horario', titulo: 'Karate', dias: [2, 4], inicio: '19:00', fin: '20:30' });
    const e = c.s.eventos.find(x => x.titulo === 'Karate')!;
    assert.equal(e.area, 'karate'); assert.deepEqual(e.dias_semana, [2, 4]);
    await c.haz({ tipo: 'modificar_evento', evento_id: e.id, inicio: '18:00' });
    assert.equal(c.s.eventos.find(x => x.id === e.id)!.fin_local, '19:30', 'dura lo mismo');
    const r = await c.haz({ tipo: 'saltar_dia', evento_id: e.id, fecha: '2030-10-10' });
    assert.ok(r.ok, r.texto);
    const t = await verTodo(c.b, { dias: 14, apartados: ['plan'] });
    assert.equal(t.match(/Karate/g)!.length, 3);
    await cambiarAgenda(c.b, { deshacer: r.deshacer });
    assert.equal((await verTodo(c.b, { dias: 14, apartados: ['plan'] })).match(/Karate/g)!.length, 4);
    const p = await c.haz({ tipo: 'eliminar_evento', evento_id: e.id });
    assert.match(p.texto, /^\? .*¿Lo quito de todas las semanas\?/);
    assert.ok(c.s.eventos.some(x => x.id === e.id));
    await c.haz({ tipo: 'eliminar_evento', evento_id: e.id, confirmado: true });
    assert.ok(!c.s.eventos.some(x => x.id === e.id));
  });

  it('Una actividad vive como evento y como tarea: se mueven y se borran a la vez', async () => {
    await c.haz({ tipo: 'anadir_actividad', titulo: 'Cine', fecha: '2030-10-09', inicio: '19:00', fin: '21:00' });
    const t = c.s.tareas.find(x => x.title === 'Cine')!;
    assert.equal((await verTodo(c.b, { apartados: ['plan'] })).match(/Cine/g)!.length, 1);
    await c.haz({ tipo: 'modificar_tarea', tarea_id: t.id, fecha: '2030-10-10', inicio: '20:00' });
    const e = c.s.eventos.find(x => x.titulo === 'Cine')!;
    assert.deepEqual([e.fecha_inicio, e.inicio_local, e.fin_local], ['2030-10-10', '20:00', '22:00']);
    await c.haz({ tipo: 'modificar_evento', evento_id: e.id, inicio: '18:00' });
    assert.equal(c.s.tareas.find(x => x.id === t.id)!.time, '18:00');
    const r = await c.haz({ tipo: 'borrar_tarea', tarea_id: t.id });
    assert.ok(!c.s.eventos.some(x => x.titulo === 'Cine') && !c.s.tareas.some(x => x.title === 'Cine'));
    await cambiarAgenda(c.b, { deshacer: r.deshacer });
    assert.ok(c.s.eventos.some(x => x.titulo === 'Cine') && c.s.tareas.some(x => x.title === 'Cine'));
  });

  it('Entregas, exámenes, pendientes y ajustes', async () => {
    const r = await c.haz({ tipo: 'modificar_entrega', uid: 'm1', horas_est: 6 }, { tipo: 'completar_entrega', uid: 'm2' },
      { tipo: 'anadir_deber', titulo: 'Examen final', asignatura: 'fisica inventada', vence_local: '2030-11-20T09:00', horas_est: 10, tipo_deber: 'examen' },
      { tipo: 'anadir_deber', titulo: 'Trabajo', asignatura: 'Química', vence_local: '2030-11-20' },
      { tipo: 'anadir_pendiente', titulo: 'Llamar al taller' }, { tipo: 'completar_pendiente', pendiente_id: 'p1' }, { tipo: 'cambiar_ajustes', hora_fin_dia: '22:00' });
    assert.ok(!/[✗?]/.test(r.texto.replace(/¿[^?]*\?/g, '')), r.texto);
    assert.equal(c.s.entregas[0].horas_est, 6); assert.equal(c.s.entregas[1].estado, 'hecha');
    assert.ok(c.s.llamadas.includes('trabajo:Física inventada:Examen final')); assert.ok(c.s.llamadas.includes('trabajo:Química:Trabajo'));
    assert.equal(c.s.pendientes.filter(p => !p.hecho).length, 1); assert.equal(c.s.parametros.hora_fin_dia, '22:00');
    await c.haz({ tipo: 'recuperar_entrega', uid: 'm2' });
    assert.equal(c.s.entregas[1].estado, 'pendiente');
    assert.match((await c.haz({ tipo: 'cambiar_ajustes', hora_fin_dia: '07:00' })).texto, /NO HECHO/);
    await cambiarAgenda(c.b, { deshacer: r.deshacer.filter(d => d.tipo === 'ajustes') });
    assert.equal(c.s.parametros.hora_fin_dia, DEFAULT_PARAMETROS.hora_fin_dia);
  });

  it('Un fallo no tumba las demás, y se dice cuál ha sido', async () => {
    const r = await c.haz({ tipo: 'completar_tarea', tarea_id: 'no-existe' }, { tipo: 'volar' }, { tipo: 'completar_tarea', tarea_id: 't1' });
    assert.ok(r.ok);
    assert.deepEqual(r.texto.split('\n').map(l => l[0]), ['✗', '✗', '✓']);
    assert.equal((await c.haz(...Array(9).fill({ tipo: 'recalcular_plan' }))).ok, false);
    assert.equal((await cambiarAgenda(c.b, { deshacer: [{ tipo: 'borrar_todo' }] })).ok, false);
  });
});

it('El estudio fijado cuenta en el reparto y nada cambia si no hay', () => {
  const e = evento({ id: 'estudio:a|1', fecha_inicio: '2026-10-05', inicio_local: '09:00', fin_local: '10:00' });
  const min = (p: ReturnType<typeof generatePlan>) => p.bloques.filter(x => x.task_uid === 'a').reduce((n, x) => n + Number(x.fin_local.slice(0, 2)) * 60 + Number(x.fin_local.slice(3)) - Number(x.inicio_local.slice(0, 2)) * 60 - Number(x.inicio_local.slice(3)), 0);
  const base = input({ entregas: [entrega('a', { horas_est: 2 })] });
  assert.equal(min(generatePlan(base)), 120);
  assert.equal(min(generatePlan({ ...base, eventos: [e] })), 60);
});

it('Por MCP: salen las dos herramientas y sin cuenta conectada no hacen nada', async () => {
  const store = { listar: async () => [], guardar: async () => undefined, borrar: async () => false, reemplazar: async () => undefined };
  const lista = await atenderMcp(store, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, undefined, c.b) as any;
  assert.deepEqual(lista.result.tools.slice(0, 2).map((t: any) => t.name), ['ver_todo', 'cambiar_agenda']);
  for (const t of TIPOS_CONTROL) assert.ok(lista.result.tools[1].description.includes(t), `falta explicar ${t}`);
  assert.equal((await llamarHerramienta(store, 'ver_todo', {}) as any).isError, true);
  const r = await llamarHerramienta(store, 'cambiar_agenda', { acciones: [{ tipo: 'completar_tarea', tarea_id: 't1' }] }, undefined, c.b) as any;
  assert.equal(r.structuredContent.deshacer[0].tipo, 'tarea');
});

describe('Lo que escribe Jarvis manda sobre el plan automático', () => {
  const encima = () => c.s.bloques.filter(x => x.task_uid && (c.s.tareas.some(t => t.date === x.fecha && t.time < x.fin_local && t.endTime! > x.inicio_local)
    || c.s.eventos.some(e => !e.dias_semana && e.fecha_inicio === x.fecha && e.inicio_local < x.fin_local && e.fin_local > x.inicio_local)));
  const minutos = () => c.s.bloques.filter(x => x.task_uid).reduce((n, x) => n + (Date.parse(`${x.fecha}T${x.fin_local}Z`) - Date.parse(`${x.fecha}T${x.inicio_local}Z`)) / 60000, 0);

  it('Una tarea nueva encima del estudio lo aparta, y sigue libre al recalcular', async () => {
    await c.haz({ tipo: 'recalcular_plan' });
    const uno = c.estudio()[0], antes = minutos();
    const r = await c.haz({ tipo: 'anadir_tarea', titulo: 'Trabajo', fecha: uno.fecha, inicio: uno.inicio_local, fin: uno.fin_local });
    assert.ok(r.ok, r.texto);
    assert.match(r.texto, /recolocado el estudio/);
    assert.deepEqual(encima(), []);
    assert.equal(minutos(), antes, 'el estudio va a otro hueco, no se pierde');
    await c.haz({ tipo: 'recalcular_plan' }, { tipo: 'cambiar_ajustes', margen_min: 0 }, { tipo: 'aplazar_entrega', uid: 'm2' });
    assert.deepEqual(encima(), []);
  });
  it('Si no pisa estudio, el plan guardado no se toca', async () => {
    await c.haz({ tipo: 'recalcular_plan' });
    c.s.llamadas.length = 0;
    const r = await c.haz({ tipo: 'anadir_tarea', titulo: 'Trabajo', fecha: '2030-10-13', inicio: '09:00', fin: '10:00' });
    assert.ok(r.ok && !/recolocado/.test(r.texto), r.texto);
    assert.deepEqual(c.s.llamadas, []);
  });
  it('Mover una tarea encima del estudio, o deshacerlo, también lo aparta', async () => {
    await c.haz({ tipo: 'recalcular_plan' });
    const uno = c.estudio()[0];
    const r = await c.haz({ tipo: 'modificar_tarea', tarea_id: 't1', fecha: uno.fecha, inicio: uno.inicio_local, fin: uno.fin_local });
    assert.ok(r.ok, r.texto);
    assert.deepEqual(encima(), []);
    await c.haz({ tipo: 'recalcular_plan' });
    await cambiarAgenda(c.b, { deshacer: r.deshacer });
    assert.deepEqual(encima(), []);
  });
  it('Por voz, mover una tarea aparta el estudio aunque la tarea se guarde después', async () => {
    await c.haz({ tipo: 'recalcular_plan' });
    const uno = c.estudio()[0];
    const r = await ejecutarAccionCon(c.b, { tipo: 'mover_tarea', tarea_id: 't1', titulo: 'Dentista', fecha: uno.fecha, inicio: uno.inicio_local, fin: uno.fin_local }, c.s.tareas);
    await c.b.guardarTarea(r.tareaCambiada!);
    assert.deepEqual(encima(), []);
  });
  it('Un plan ya guardado de la semana que viene también se aparta', async () => {
    const bloque = { ...(await c.haz({ tipo: 'recalcular_plan' }), c.s.bloques.find(x => x.task_uid === 'm1')!), id: 'luego', fecha: '2030-10-15', inicio_local: '17:00', fin_local: '18:00' };
    c.s.entregas.push(entrega('m3', { titulo: 'Para luego', deadline_utc: '2030-10-18T21:00:00Z', horas_est: 1 }));
    c.s.bloques.push({ ...bloque, task_uid: 'm3' });
    await c.haz({ tipo: 'anadir_tarea', titulo: 'Trabajo', fecha: '2030-10-15', inicio: '16:00', fin: '19:00' });
    assert.deepEqual(encima(), []);
    assert.ok(c.s.bloques.some(x => x.task_uid === 'm3' && x.fecha >= '2030-10-14'));
  });
  it('Un horario flexible que cambia Jarvis pasa a fijo', async () => {
    c.s.eventos.push(evento({ id: 'flex', titulo: 'Algo', tipo: 'flexible', bloqueo: false, fecha_inicio: '2030-10-10', fecha_fin: '2030-10-10', inicio_local: '17:00', fin_local: '18:00' }));
    const r = await c.haz({ tipo: 'modificar_evento', evento_id: 'flex', fin: '20:00' });
    assert.ok(r.ok, r.texto);
    const e = c.s.eventos.find(x => x.id === 'flex')!;
    assert.ok(e.tipo === 'fijo' && e.bloqueo);
    assert.deepEqual(encima(), []);
  });
  it('Las tareas hechas, sin hora o de agua no ocupan', () => {
    const t = { title: 'Trabajo', date: LUNES, time: '11:00', end_time: '16:00', duration_minutes: 300, completed: false };
    assert.deepEqual(ocupadosDeTareas([t, { ...t, completed: true }, { ...t, time: '' }, { ...t, title: 'Beber agua' }, { ...t, end_time: null, duration_minutes: 30 }]),
      [{ fecha: LUNES, inicio: '11:00', fin: '16:00' }, { fecha: LUNES, inicio: '11:00', fin: '11:30' }]);
  });
});

describe('Nada de estudio encima de la agenda', () => {
  const pisa = (x: Bloque) => x.inicio_local < '13:00' && x.fin_local > '11:00';
  const trabajo = { titulo: 'Turno inventado', fecha: LUNES, inicio: '11:00', fin: '13:00' };
  beforeEach(async () => {
    c.s.eventos = []; c.s.tareas = []; c.s.ahora = `${LUNES}T00:10`;
    Object.assign(c.s.parametros, { hora_inicio_dia: '09:00', hora_fin_dia: '23:00', franja_profunda_inicio: '08:30', franja_profunda_fin: '12:00' });
    c.s.entregas = [entrega('m1', { titulo: 'Práctica inventada', deadline_utc: '2030-10-10T21:00:00Z', horas_est: 3 })];
    await c.haz({ tipo: 'recalcular_plan' });
    assert.deepEqual(c.estudio(LUNES).map(x => `${x.inicio_local}-${x.fin_local}`), ['09:00-12:00']);
  });
  const minutosDe = () => c.estudio().reduce((n, x) => n + (Date.parse(`2030-01-01T${x.fin_local}Z`) - Date.parse(`2030-01-01T${x.inicio_local}Z`)) / 60000, 0);

  for (const tipo of ['anadir_actividad', 'anadir_tarea']) it(`${tipo} con un bloque ya empezado: se corta y lo que falta va a otro rato`, async () => {
    c.s.ahora = `${LUNES}T09:30`;
    const r = await c.haz({ tipo, ...trabajo });
    assert.ok(r.ok, r.texto);
    assert.equal(c.estudio(LUNES)[0].fin_local, '11:00');
    assert.ok(!c.estudio(LUNES).some(pisa));
    assert.equal(minutosDe(), 180, 'no se pierde estudio');
    assert.doesNotMatch(await verTodo(c.b, { desde: LUNES, dias: 1 }), /09:00–12:00/);
    c.s.ahora = '2030-10-08T08:00';
    assert.doesNotMatch(await verTodo(c.b, { desde: LUNES, dias: 1 }), /09:00–12:00/, 'tampoco al mirar días pasados');
  });

  it('Una tarea apuntada a mano, sin que nadie recalcule, tampoco queda debajo del estudio', () => {
    c.s.ahora = `${LUNES}T08:00`;
    c.s.tareas = [{ id: 'mano', title: 'Turno inventado', category: 'Work', date: LUNES, time: '11:00', endTime: '13:00', durationMinutes: 120, priority: 'media', sourceType: 'manual', completed: false }];
    assert.ok(!c.estudio(LUNES).some(pisa));
    assert.equal(minutosDe(), 180);
  });
});
