import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decidirIsla, type EstadoIsla } from '../src/asistente/islaLogica';
import type { ActividadProxima } from '../src/asistente/proximos';

// Entirely fictional data
const hoy = '2026-10-05';
const act = (id: string, inicio: string, titulo = `Cosa ${id}`, fin: string | null = null): ActividadProxima =>
  ({ id, clase: 'evento', fecha: hoy, inicio, fin, titulo });
const lista = [act('a', '11:00', 'Clase ficticia', '12:00'), act('b', '13:30'), act('c', '18:00')];
const vacio: EstadoIsla = { ultimo: null, fase: null, cerrar_en: null };
const ms = (hhmm: string) => Date.parse(`${hoy}T${hhmm}:00+02:00`);
const en = (hhmm: string, estado = vacio, acts = lista) => decidirIsla(estado, acts, `${hoy}T${hhmm}`, ms(hhmm));

describe('Plan en la isla', () => {
  it('Gris a la media hora, con lo siguiente y cuántas quedan', () => {
    const r = en('09:30');
    assert.equal(r.tipo, 'mostrar');
    if (r.tipo !== 'mostrar') return;
    assert.equal(r.contenido.fase, 'gris');
    assert.equal(r.clave, `gris:${hoy}:570`);
    assert.equal(r.contenido.titulo, 'Clase ficticia');
    assert.equal(r.contenido.pendientes, 3);
    assert.equal(r.contenido.franja, '11:00–12:00');
    assert.equal(r.contenido.inicio, ms('11:00') / 1000);
    assert.equal(r.aviso.title, 'Siguiente: Clase ficticia');
  });

  it('Entre medias no sale nada; tampoco repite la misma media hora', () => {
    assert.equal(en('09:40').tipo, 'nada');
    assert.equal(en('09:31', { ...vacio, ultimo: `gris:${hoy}:570` }).tipo, 'nada');
    assert.equal(en('09:32').tipo, 'mostrar');   // the cron arrived late
    assert.equal(en('09:33').tipo, 'nada');
  });

  it('Ni de noche ni sin nada pendiente', () => {
    assert.equal(en('07:30').tipo, 'nada');
    assert.equal(en('23:00', vacio, [act('z', '23:50')]).tipo, 'nada');
    assert.equal(en('19:00').tipo, 'nada');
  });

  it('Verde 10 min antes, una vez', () => {
    const r = en('10:50');
    assert.equal(r.tipo === 'mostrar' && r.contenido.fase, 'verde');
    assert.equal(r.tipo === 'mostrar' && r.aviso.body, 'En 10 min · 11:00');
    assert.equal(en('10:52', { ultimo: 'verde:a', fase: 'verde', cerrar_en: null }).tipo, 'nada');
  });

  it('Fija desde 5 min antes hasta que empieza, y luego se esconde', () => {
    const r = en('10:55', { ultimo: 'verde:a', fase: null, cerrar_en: null });
    assert.equal(r.tipo === 'mostrar' && r.contenido.fase, 'fijo');
    assert.equal(r.tipo === 'mostrar' && r.contenido.hasta, ms('11:01') / 1000);
    const fija: EstadoIsla = { ultimo: 'fijo:a', fase: 'fijo', cerrar_en: new Date(ms('11:01')).toISOString() };
    assert.equal(en('10:58', fija).tipo, 'nada');
    assert.equal(en('11:00', fija).tipo, 'nada');
    assert.equal(en('11:01', fija).tipo, 'cerrar');
  });

  it('El vistazo gris se esconde a su hora', () => {
    const gris: EstadoIsla = { ultimo: `gris:${hoy}:570`, fase: 'gris', cerrar_en: new Date(ms('09:31')).toISOString() };
    assert.equal(en('09:31', gris).tipo, 'cerrar');
  });

  it('Lo último del día: al empezar ya no queda nada y se cierra', () => {
    const fija: EstadoIsla = { ultimo: 'fijo:c', fase: 'fijo', cerrar_en: new Date(ms('18:01')).toISOString() };
    assert.equal(en('18:01', fija).tipo, 'cerrar');
  });
});
