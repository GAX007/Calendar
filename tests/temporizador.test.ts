import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { alDia, aplicar, HORA_MS, SIN_FIN_MS, leer, leerAccion, VACIO, type Accion, type Temporizador } from '../src/temporizador/logica';
import { cambiarTemporizador, verTemporizador } from '../src/temporizador/servidor';

const T0 = 1_790_000_000_000, MIN = 60_000;
const id = () => 'hora-de-prueba-1';
const haz = (t: Temporizador, a: Accion, ahora: number) => aplicar(t, a, ahora, id);

describe('Temporizador compartido', () => {
  const corre = haz(VACIO, { accion: 'empezar', tipo: 'leer' }, T0);      // a closed hour, as the versions before start it

  it('Empieza, se pausa y sigue sin perder ni ganar tiempo', () => {
    assert.equal(corre.hora?.desde, T0);
    const p = haz(corre, { accion: 'pausar' }, T0 + 20 * MIN);
    assert.deepEqual([p.hora?.acumulado, p.hora?.desde], [20 * MIN, null]);
    assert.equal(alDia(p, T0 + 500 * MIN).hora?.acumulado, 20 * MIN);
    const s = haz(p, { accion: 'seguir' }, T0 + 100 * MIN);
    assert.ok(alDia(s, T0 + 140 * MIN - 1).hora);
    const fin = alDia(s, T0 + 300 * MIN);
    assert.equal(fin.hora, null);
    assert.deepEqual(fin.hechas, [{ id: id(), tipo: 'leer', fin: T0 + 140 * MIN }]);
  });
  it('Lo repetido no cambia nada', () => {
    assert.equal(haz(corre, { accion: 'empezar', tipo: 'estudiar' }, T0 + 1), corre);
    assert.equal(haz(corre, { accion: 'seguir' }, T0 + 1), corre);
    assert.equal(haz(VACIO, { accion: 'pausar' }, T0), VACIO);
    assert.equal(haz(VACIO, { accion: 'dejar' }, T0), VACIO);
  });
  it('Dejarla no cuenta como hecha; pausar tarde sí', () => {
    assert.deepEqual(haz(corre, { accion: 'dejar' }, T0 + MIN).hechas, []);
    assert.equal(haz(corre, { accion: 'pausar' }, T0 + HORA_MS + 5).hechas.length, 1);
  });
  it('El iPhone gana solo si su cambio es más nuevo', () => {
    const hora = { ...corre.hora!, id: 'hora-del-iphone' };
    assert.equal(haz(corre, { accion: 'poner', hora, cambio: T0 }, T0 + MIN), corre);
    assert.equal(haz(corre, { accion: 'poner', hora, cambio: T0 + 1 }, T0 + MIN).hora?.id, 'hora-del-iphone');
    assert.equal(haz(corre, { accion: 'poner', hora: null, cambio: T0 + 9 * MIN }, T0 + MIN).cambio, T0 + MIN); // reloj adelantado
  });
  it('Una hora hecha no se cuenta dos veces', () => {
    const f = alDia(corre, T0 + HORA_MS);
    const otra = haz(f, { accion: 'poner', hora: corre.hora, cambio: T0 + HORA_MS }, T0 + HORA_MS + 1);
    assert.equal(otra.hechas.length, 1);
  });
  it('Rechaza lo que no entiende', () => {
    for (const b of [null, {}, { accion: 'empezar' }, { accion: 'poner', hora: {}, cambio: 1 }, { accion: 'poner', hora: null },
      { accion: 'poner', cambio: 1, hora: { ...corre.hora, duracion: 1e12 } }]) assert.equal(leerAccion(b), null);
    assert.deepEqual(leer('basura'), VACIO);
    assert.deepEqual(leer(JSON.parse(JSON.stringify(corre))), corre);
  });
  it('Sin final: cada rato cuenta, se pause o se termine', () => {
    let n = 0; const ids = () => `rato-numero-${++n}`;
    const va = (t: Temporizador, a: Accion, min: number) => aplicar(t, a, T0 + min * MIN, ids);
    let t = va(VACIO, { accion: 'empezar', tipo: 'estudiar', libre: true }, 0);
    assert.equal(t.hora?.duracion, SIN_FIN_MS);
    t = va(t, { accion: 'pausar' }, 50);
    assert.deepEqual([t.hora?.desde, t.hora?.acumulado, t.tramos.map(x => x.hecho / MIN)], [null, 0, [50]]);
    assert.equal(va(t, { accion: 'pausar' }, 55), t);
    t = va(t, { accion: 'seguir' }, 60);
    t = va(t, { accion: 'dejar' }, 80);
    assert.equal(t.hora, null);
    assert.deepEqual(t.tramos.map(x => [x.id, x.hecho / MIN]), [['rato-numero-1', 50], ['rato-numero-2', 20]]);
    assert.deepEqual(t.hechas, []);           // an iPhone not updated must not pay these as whole hours
  });
  it('No se para sola: cuenta hasta que se para a mano', () => {
    const t = haz(VACIO, { accion: 'empezar', tipo: 'leer', libre: true }, T0);
    assert.equal(alDia(t, T0 + 30 * HORA_MS), t);
    const fin = leer(haz(t, { accion: 'dejar' }, T0 + 30 * HORA_MS));
    assert.deepEqual([fin.hora, fin.tramos.map(x => x.hecho / HORA_MS)], [null, [30]]);
  });
  it('La hora cerrada de antes también suma, entera o dejada a medias', () => {
    assert.equal(alDia(corre, T0 + HORA_MS).tramos[0].hecho, HORA_MS);
    assert.equal(haz(corre, { accion: 'dejar' }, T0 + 50 * MIN).tramos[0].hecho, 50 * MIN);
  });
  it('Del iPhone se cogen los ratos y lo gastado aunque su hora sea vieja', () => {
    const hoy = '2026-12-26', rato = { id: 'rato-sin-red', tipo: 'leer' as const, fin: T0 - MIN, hecho: 10 * MIN };
    const pon = (x: any) => leerAccion({ accion: 'poner', hora: null, cambio: 0, ...x })!;
    const t = haz(corre, pon({ tramos: [rato], gasto: { dia: hoy, min: 5, cambio: T0 } }), T0 + MIN);
    assert.deepEqual([t.hora, t.tramos, t.gasto?.min], [corre.hora, [rato], 5]);
    assert.equal(haz(t, pon({ tramos: [rato], gasto: { dia: hoy, min: 9, cambio: T0 - 1 } }), T0 + MIN), t);
    assert.equal(haz(t, pon({ tramos: [{ ...rato, hecho: 8 * MIN }] }), T0 + MIN).tramos[0].hecho, 8 * MIN); // stopped before somewhere else
    assert.equal(haz(t, pon({ tramos: [{ ...rato, hecho: 12 * MIN }] }), T0 + MIN), t);
    assert.equal(haz(corre, pon({ cambio: T0 + 9 * MIN }), T0 + 10 * MIN).tramos[0].hecho, 9 * MIN);   // the one it takes away
    assert.equal(haz(t, pon({ tramos: [{ ...rato, id: 'rato-de-hace-un-mes', fin: T0 - 700 * HORA_MS }] }), T0 + MIN), t);
    assert.equal(haz(t, pon({ tramos: [{ ...rato, id: 'x' }, { ...rato, id: 'rato-imposible', hecho: 1e12 }], gasto: { dia: 'ayer', min: -1, cambio: 9e14 } }), T0 + MIN), t);
  });
  it('Los días de la racha: se guardan, se juntan y no se repiten', () => {
    const pon = (dias: any) => leerAccion({ accion: 'poner', hora: null, cambio: 0, dias })!;
    const lunes = { dia: '2026-12-21', estudio: 1800, ahorrado: 7200, meta: 30 }, martes = { ...lunes, dia: '2026-12-22' };
    const t = haz(haz(VACIO, pon([martes]), T0), pon([lunes]), T0);
    assert.deepEqual(leer(JSON.parse(JSON.stringify(t))).dias, [lunes, martes]);
    assert.equal(haz(t, pon([lunes, { ...martes, estudio: 5, ahorrado: 0 }]), T0), t);        // just reinstalled
    assert.equal(haz(t, pon([{ ...martes, meta: 60 }]), T0).dias[1].meta, 60);
    assert.equal(haz(t, pon([{ ...lunes, dia: 'ayer' }, { ...lunes, dia: '2026-12-20', estudio: -1 }, null]), T0), t);
  });
  it('Guarda solo al cambiar y siempre en la fila de su dueño', async () => {
    const filas = new Map<string, any>(); let escrituras = 0;
    const sb = { from: () => { const f: any = {}; const q: any = {
      select: () => q, eq: (c: string, v: string) => { f[c] = v; return q; },
      maybeSingle: async () => ({ data: filas.has(f.user_id) ? { valor: filas.get(f.user_id) } : null, error: null }),
      upsert: async (x: any) => { escrituras++; assert.equal(x.clave, 'temporizador'); filas.set(x.user_id, x.valor); return { error: null }; } }; return q; } } as any;
    await cambiarTemporizador(sb, 'ana', { accion: 'empezar', tipo: 'estudiar' }, T0);
    await cambiarTemporizador(sb, 'ana', { accion: 'empezar', tipo: 'estudiar' }, T0 + 1);
    assert.equal(escrituras, 1);
    assert.equal((await verTemporizador(sb, 'ana', T0 + 2)).hora?.tipo, 'estudiar');
    assert.equal((await verTemporizador(sb, 'luis', T0 + 2)).hora, null);
  });
});
