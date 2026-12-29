import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { direccionPrivada } from '../src/utils/urlCalendario';
import { hashCodigo } from '../src/asistente/servidor/cuentas';

// Two invented accounts and an owner against a small in-memory copy of Supabase's REST API
const OWNER = 'owner-uuid', ANA = 'ana-uuid', LEO = 'leo-uuid';
const SECRETO = 'authtoken=clave-inventada-123';
const db: Record<string, any[]> = {};
const CLAVES: Record<string, string[]> = { entregas: ['user_id', 'uid'], asignaturas: ['user_id', 'codigo'], conexiones_moodle: ['user_id'], invitaciones: ['email'] };
let migrada = true;
const usuarios: { id: string; email: string; password?: string }[] = [];
let llamadasIA = 0;

function cumple(fila: any, q: URLSearchParams) {
  for (const [k, v] of q) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(k)) continue;
    const [, no, op, valor] = /^(not\.)?(\w+)\.(.*)$/s.exec(v)!;
    const f = fila[k];
    const r = op === 'eq' ? String(f) === valor : op === 'is' ? (f ?? null) === null : op === 'like' ? new RegExp('^' + valor.replace(/[%*]/g, '.*') + '$').test(String(f)) : true;
    if (no ? r : !r) return false;
  }
  return true;
}
const json = (b: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });

async function falso(entrada: any, init: any = {}): Promise<Response> {
  const u = new URL(typeof entrada === 'string' ? entrada : entrada.url ?? String(entrada));
  const metodo = (init.method || 'GET').toUpperCase(), cuerpo = init.body ? JSON.parse(init.body) : undefined;
  if (u.pathname.startsWith('/auth/v1/admin/users')) {
    const id = u.pathname.split('/')[5];
    if (id) { const x = usuarios.find(z => z.id === id)!; Object.assign(x, cuerpo); return json(x); }
    if (!db.registro_permitido?.some(x => x.email === cuerpo.email)) return json({ code: 'unexpected_failure', msg: 'REGISTRO_CERRADO' }, 500);
    const nuevo = { id: `33333333-3333-4333-8333-33333333333${usuarios.length}`, ...cuerpo }; usuarios.push(nuevo); return json(nuevo);
  }
  if (u.pathname === '/auth/v1/user') {
    const id = String(new Headers(init.headers).get('authorization')).replace('Bearer ', '');
    return usuarios.some(z => z.id === id) ? json({ id, email: usuarios.find(z => z.id === id)!.email }) : json({ msg: 'no' }, 401);
  }
  if (u.pathname === '/rest/v1/rpc/contar_uso_ia') return json(++llamadasIA <= cuerpo.p_max);
  if (u.pathname === '/rest/v1/rpc/canjear_invitacion') {
    const i = (db.invitaciones ||= []).find(x => x.email === cuerpo.p_email);
    if (!i || i.usada_en || i.codigo_hash !== cuerpo.p_hash) return json({ ok: false });
    i.usada_en = 'ya';
    const ya = usuarios.find(z => z.email === i.email);
    if (!ya) (db.registro_permitido ||= []).push({ email: i.email });
    return json({ ok: true, user_id: ya?.id ?? null });
  }
  const tabla = u.pathname.replace('/rest/v1/', ''), q = u.searchParams;
  const filas = (db[tabla] ||= []);
  if (metodo === 'GET' || metodo === 'HEAD') {
    const r = filas.filter(f => cumple(f, q));
    return json(String(new Headers(init.headers).get('accept')).includes('pgrst.object') ? r[0] : r);
  }
  if (metodo === 'POST') {
    const conflicto = q.get('on_conflict');
    if (conflicto && !migrada && conflicto.includes(',')) return json({ code: '42P10', message: 'no unique constraint' }, 400);
    const claves = conflicto?.split(',') || CLAVES[tabla] || ['id'];
    const ignora = String(new Headers(init.headers).get('prefer')).includes('ignore-duplicates');
    for (const f of [cuerpo].flat()) {
      const y = filas.find(x => claves.every(k => x[k] === f[k]));
      if (y) { if (!ignora) Object.assign(y, f); } else filas.push({ ...f });
    }
    return json(null, 201);
  }
  const tocadas = filas.filter(f => cumple(f, q));
  if (metodo === 'PATCH') { tocadas.forEach(f => Object.assign(f, cuerpo)); return json(tocadas); }
  db[tabla] = filas.filter(f => !tocadas.includes(f));
  return json(null, 204);
}

const feed = (titulos: Record<string, string>) => ['BEGIN:VCALENDAR', ...Object.entries(titulos).flatMap(([uid, t]) =>
  ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${t}`, 'CATEGORIES:FIS', 'DTSTART:20270115T220000Z', 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');
const baja = (body: string, statusCode = 200) => async () => ({ statusCode, body, bytes: body.length });
const enlace = (n: string) => `https://moodle-${n}.ejemplo.com/calendar/export_execute.php?userid=1&${SECRETO}`;

describe('Varias cuentas', () => {
  const previo = { ...process.env }, fetchReal = globalThis.fetch;
  let con: typeof import('../src/services/moodleConexion'), cue: typeof import('../src/asistente/servidor/cuentas');
  let MoodleStore: (typeof import('../src/services/moodleStore'))['MoodleStore'];
  before(async () => {
    Object.assign(process.env, { SUPABASE_URL: 'https://cuentas-tests.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test-key', MOODLE_OWNER_USER_ID: OWNER });
    delete process.env.MOODLE_ICS_URL;
    globalThis.fetch = falso as any;
    usuarios.push({ id: OWNER, email: 'principal@ejemplo.com' }, { id: ANA, email: 'ana@ejemplo.com' }, { id: LEO, email: 'leo@ejemplo.com' });
    con = await import('../src/services/moodleConexion'); cue = await import('../src/asistente/servidor/cuentas');
    ({ MoodleStore } = await import('../src/services/moodleStore'));
  });
  after(() => {
    globalThis.fetch = fetchReal;
    for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'MOODLE_OWNER_USER_ID', 'MOODLE_ICS_URL', 'IA_LIMITE_DIARIO']) {
      if (previo[k] === undefined) delete process.env[k]; else process.env[k] = previo[k];
    }
  });
  const de = (u: string) => MoodleStore.enCuenta(u, () => MoodleStore.getEntregas());

  it('Cada cuenta conecta su Moodle: el mismo id no pisa a nadie y nadie ve lo ajeno', async () => {
    await MoodleStore.enCuenta(OWNER, () => MoodleStore.upsertEntrega({ uid: 'e1', titulo: 'Del principal', estado: 'pendiente', oculta_por_grupo: false } as any));
    const a = await con.atenderConexion(ANA, 'PUT', { url: enlace('ana') }, baja(feed({ e1: 'Práctica de Ana', e2: 'T1 Taller' })));
    assert.equal(a.status, 200, JSON.stringify(a.body));
    await con.atenderConexion(LEO, 'PUT', { url: enlace('leo') }, baja(feed({ e1: 'Práctica de Leo' })));
    assert.deepEqual((await de(OWNER)).map(e => e.titulo), ['Del principal']);
    assert.deepEqual((await de(ANA)).map(e => e.uid).sort(), ['e1', 'e2']);   // no group chosen: nothing hidden
    assert.deepEqual((await de(LEO)).map(e => e.titulo), ['Práctica de Leo']);
    // The subjects are those of their own feed, not the owner's
    assert.deepEqual(db.asignaturas.filter(x => x.user_id === ANA).map(x => x.codigo), ['FIS']);
    await MoodleStore.enCuenta(ANA, () => MoodleStore.updateEntrega('e1', { estado: 'hecha' }));
    assert.equal((await de(OWNER))[0].estado, 'pendiente');
    assert.equal((await de(LEO))[0].estado, 'pendiente');
  });

  it('Peticiones a la vez de dos cuentas no se mezclan', async () => {
    const r = await Promise.all(Array.from({ length: 20 }, (_, i) => de(i % 2 ? ANA : LEO)));
    r.forEach((l, i) => assert.ok(l.every((e: any) => e.user_id === (i % 2 ? ANA : LEO))));
  });

  it('El enlace nunca vuelve a la app, ni en los errores ni en el registro', async () => {
    const dichos: unknown[] = [];
    dichos.push(await con.atenderConexion(ANA, 'GET', undefined));
    dichos.push(await con.atenderConexion(LEO, 'PUT', { url: enlace('mal') }, async () => { throw new Error(`falla ${enlace('mal')}`); }));
    dichos.push(await con.atenderConexion(LEO, 'PUT', { url: enlace('login') }, baja('<html>Entra</html>')));
    dichos.push(db.sync_log);
    assert.doesNotMatch(JSON.stringify(dichos), /authtoken|clave-inventada/);
    assert.equal(db.conexiones_moodle.find(c => c.user_id === LEO).url, enlace('leo'));   // a bad link doesn't replace the good one
  });

  it('Cambiar de grupo oculta lo de los otros y desconectar retira lo de Moodle sin borrarlo', async () => {
    await con.atenderConexion(ANA, 'PUT', { grupo_t: 'T2' }, baja(feed({ e1: 'Práctica de Ana', e2: 'T1 Taller' })));
    assert.deepEqual((await de(ANA)).map(e => e.uid), ['e1']);
    await con.atenderConexion(ANA, 'DELETE', undefined);
    assert.equal((await con.atenderConexion(ANA, 'GET', undefined)).body.conectado, false);
    assert.ok((await de(ANA)).every(e => e.borrada_en_moodle));
    assert.ok((await de(LEO)).every(e => !e.borrada_en_moodle));
  });

  it('Sin la migración, otra cuenta no puede quedarse una fila de la principal', async () => {
    migrada = false;
    try {
      await MoodleStore.enCuenta(OWNER, () => MoodleStore.upsertEntrega({ uid: 'e9', titulo: 'Principal' } as any));
      await assert.rejects(MoodleStore.enCuenta(LEO, () => MoodleStore.upsertEntrega({ uid: 'e9', titulo: 'Leo' } as any)));
      assert.equal(db.entregas.find(e => e.uid === 'e9').user_id, OWNER);
    } finally { migrada = true; }
  });

  it('La API de Moodle exige sesión y responde con la cuenta de quien pregunta', async () => {
    const { handler } = await import('../netlify/functions/moodle-api');
    const pedir = async (id?: string, path = '/api/moodle/entregas') => handler({ path, httpMethod: 'GET', headers: id ? { authorization: `Bearer ${id}` } : {} });
    assert.equal((await pedir()).statusCode, 401);
    assert.equal((await pedir('inventado')).statusCode, 401);
    assert.deepEqual(JSON.parse((await pedir(LEO)).body).entregas.map((e: any) => e.titulo), ['Práctica de Leo']);
    assert.equal(JSON.parse((await pedir(LEO, '/api/moodle/conexion')).body).conectado, true);
  });

  it('Solo la cuenta principal invita; el código crea la cuenta una vez y no vale para la principal', async () => {
    const sb = (await import('../src/asistente/servidor/supabase')).clienteServicio();
    const jefe = usuarios[0];
    assert.equal((await cue.atenderInvitaciones(sb, usuarios[1], 'POST', { email: 'x@ejemplo.com' })).status, 403);
    assert.equal((await cue.atenderInvitaciones(sb, usuarios[1], 'GET', {})).status, 403);
    assert.equal((await cue.atenderInvitaciones(sb, jefe, 'POST', { email: jefe.email })).status, 400);
    const inv = await cue.atenderInvitaciones(sb, jefe, 'POST', { email: ' Mia@Ejemplo.com ' });
    assert.match(inv.body.codigo, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    assert.ok(!JSON.stringify(db.invitaciones).includes(inv.body.codigo.replace('-', '')));   // only its hash is saved
    assert.equal(db.invitaciones[0].codigo_hash, hashCodigo('mia@ejemplo.com', inv.body.codigo.replace('-', '')));
    const datos = { email: 'mia@ejemplo.com', clave: 'inventada-123' };
    assert.equal((await cue.registrarConCodigo(sb, { ...datos, codigo: 'AAAAA-AAAAA' })).status, 400);
    assert.equal((await cue.registrarConCodigo(sb, { ...datos, clave: 'corta', codigo: inv.body.codigo })).status, 400);
    assert.deepEqual((await cue.registrarConCodigo(sb, { ...datos, codigo: inv.body.codigo.toLowerCase() })).body, { ok: true, nueva: true });
    assert.equal((await cue.registrarConCodigo(sb, { ...datos, codigo: inv.body.codigo })).status, 400);
    assert.deepEqual(db.registro_permitido, []);   // the door closes behind
    // Forgotten password: another code for the same email changes it, without a second account
    const otra = await cue.atenderInvitaciones(sb, jefe, 'POST', { email: 'mia@ejemplo.com' });
    assert.equal((await cue.registrarConCodigo(sb, { ...datos, clave: 'cambiada-456', codigo: otra.body.codigo })).body.nueva, false);
    assert.deepEqual(usuarios.filter(u => u.email === 'mia@ejemplo.com').map(u => u.password), ['cambiada-456']);
  });

  it('IA: la principal sin límite, las demás hasta su máximo diario, y nada si no se puede contar', async () => {
    process.env.IA_LIMITE_DIARIO = '2';
    const { clienteServicio } = await import('../src/asistente/servidor/supabase');
    assert.deepEqual([await cue.permiteIA(clienteServicio, ANA), await cue.permiteIA(clienteServicio, ANA), await cue.permiteIA(clienteServicio, ANA)], [true, true, false]);
    assert.equal(await cue.permiteIA(clienteServicio, OWNER), true);
    assert.equal(await cue.permiteIA(() => { throw new Error('sin base de datos'); }, ANA), false);
  });
});

it('Un nombre que lleva a una dirección privada no se descarga', () => {
  for (const ip of ['127.0.0.1', '10.0.0.4', '192.168.1.2', '169.254.169.254', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '64:ff9b::a00:1']) assert.ok(direccionPrivada(ip), ip);
  for (const ip of ['193.146.78.12', '2606:4700::1111']) assert.ok(!direccionPrivada(ip), ip);
});
