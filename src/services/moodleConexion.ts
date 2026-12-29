// The Moodle of each account: connect, look at, change group, disconnect and the sync of all of them. The link is a
// secret (it carries the calendar's token): it is saved for the server and never sent back, logged or put in an error.
import { descargarCalendario } from '../asistente/servidor/descarga';
import { clienteServicio, esPropietario } from '../asistente/servidor/supabase';
import { normalizarUrlCalendario } from '../utils/urlCalendario';
import { MoodleStore } from './moodleStore';
import { syncMoodleDeliverables } from './moodleSyncService';
import type { MIS_GRUPOS_CONFIG } from './moodleTypes';

export interface RespuestaConexion { status: number; body: any }
const fallo = (status: number, error: string): RespuestaConexion => ({ status, body: { ok: false, error } });
const tabla = () => clienteServicio().from('conexiones_moodle');
const servidor = (url: string) => { try { return new URL(url).hostname; } catch { return ''; } };
const grupo = (v: unknown, familia: 'T' | 'F') => (v === `${familia}1` || v === `${familia}2` ? v : '');

async function anotar(userId: string, error: string | null) {
  await tabla().update({ ultima_sync: new Date().toISOString(), ultimo_error: error }).eq('user_id', userId);
}

export async function atenderConexion(userId: string, method: string, body: any, descargar = descargarCalendario): Promise<RespuestaConexion> {
  if (esPropietario({ id: userId })) {
    if (method !== 'GET') return fallo(400, 'El Moodle de la cuenta principal se configura en el servidor');
    return { status: 200, body: { ok: true, conectado: Boolean(process.env.MOODLE_ICS_URL), gestionada: true } };
  }
  const { data: fila, error } = await tabla().select('*').eq('user_id', userId).maybeSingle();
  if (error) return fallo(503, 'Conectar Moodle todavía no está activado en el servidor');

  if (method === 'GET') {
    return { status: 200, body: fila
      ? { ok: true, conectado: true, servidor: servidor(fila.url), grupo_t: fila.grupo_t, grupo_f: fila.grupo_f, ultima_sync: fila.ultima_sync, error: fila.ultimo_error }
      : { ok: true, conectado: false } };
  }

  if (method === 'DELETE') {
    const r = await tabla().delete().eq('user_id', userId);
    if (r.error) return fallo(500, 'No se pudo desconectar Moodle');
    await MoodleStore.enCuenta(userId, () => MoodleStore.retirarDeMoodle());
    return { status: 200, body: { ok: true, conectado: false } };
  }

  // PUT { url?, grupo_t?, grupo_f? }: a new link, or only the group
  const url = body?.url ? normalizarUrlCalendario(String(body.url)) : fila?.url;
  if (!url) return fallo(400, 'Ese enlace no es válido. Tiene que ser el del calendario de tu Moodle.');
  const grupos: MIS_GRUPOS_CONFIG = {
    T: grupo(body?.grupo_t ?? fila?.grupo_t, 'T') as any, F: grupo(body?.grupo_f ?? fila?.grupo_f, 'F') as any,
  };
  let ics: string;
  try {
    const d = await descargar(url);
    if (d.statusCode !== 200) return fallo(400, `Moodle no acepta el enlace (error ${d.statusCode}). Crea uno nuevo.`);
    ics = d.body.trim();
  } catch { return fallo(400, 'No se pudo descargar el calendario. Comprueba el enlace e inténtalo otra vez.'); }
  if (!ics.startsWith('BEGIN:VCALENDAR') || !ics.endsWith('END:VCALENDAR')) return fallo(400, 'El enlace no lleva a un calendario de Moodle');

  const g = await tabla().upsert({ user_id: userId, url, grupo_t: grupos.T, grupo_f: grupos.F }, { onConflict: 'user_id' });
  if (g.error) return fallo(500, 'No se pudo guardar la conexión');
  const r = await MoodleStore.enCuenta(userId, () => syncMoodleDeliverables({ icsContentOverride: ics, misGrupos: grupos }));
  await anotar(userId, r.ok ? null : 'No se pudieron guardar las entregas');
  if (!r.ok) return fallo(500, 'Moodle está conectado, pero no se pudieron guardar las entregas. Se volverá a intentar solo.');
  return { status: 200, body: { ok: true, conectado: true, servidor: servidor(url), grupo_t: grupos.T, grupo_f: grupos.F, entregas: r.pasos?.eventos_parseados ?? 0 } };
}

// Sync of one account, asked for by it or scheduled
export async function sincronizarCuenta(userId: string) {
  const r = await MoodleStore.enCuenta(userId, () => syncMoodleDeliverables());
  if (!esPropietario({ id: userId }) && r.error !== 'url_no_configurada') await anotar(userId, r.ok ? null : 'No se pudo leer el calendario de Moodle').then(undefined, () => {});
  return r;
}

// Scheduled: the accounts that have waited longest go first; those left without time go first the next time
export async function sincronizarConexiones(hasta: number): Promise<{ hechas: number; fallos: number; pendientes: number }> {
  const { data, error } = await tabla().select('user_id').order('ultima_sync', { ascending: true, nullsFirst: true });
  const informe = { hechas: 0, fallos: 0, pendientes: 0 };
  if (error) return informe;   // the table doesn't exist yet
  for (const { user_id } of data || []) {
    if (Date.now() > hasta) { informe.pendientes++; continue; }
    try { (await sincronizarCuenta(user_id)).ok ? informe.hechas++ : informe.fallos++; } catch { informe.fallos++; }
  }
  return informe;
}
