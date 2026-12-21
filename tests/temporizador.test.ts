import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { alDia, aplicar, HORA_MS, leer, leerAccion, VACIO, type Accion, type Temporizador } from '../src/temporizador/logica';
import { cambiarTemporizador, verTemporizador } from '../src/temporizador/servidor';

const T0 = 1_790_000_000_000, MIN = 60_000;
const id = () => 'hora-de-prueba-1';
const haz = (t: Temporizador, a: Accion, ahora: number) => aplicar(t, a, ahora, id);

describe('Temporizador compartido', () => {
  const corre = haz(VACIO, { accion: 'empezar', tipo: 'leer' }, T0);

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
