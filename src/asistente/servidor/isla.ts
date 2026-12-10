// Runs every minute (netlify/functions/isla.ts): for each user with the island on, decides with decidirIsla whether to show
// the plan in the Dynamic Island (push-to-start, or update if one is showing) or hide it (end), and sends that Live
// Activity push. The app sends its push-to-start token and, once an activity is showing, that activity's token
// (POST /api/asistente/isla). Table isla_estado (supabase/migration_fase12_isla.sql).
import type { SupabaseClient } from '@supabase/supabase-js';
import { ahoraMadrid } from '../logica';
import { decidirIsla, type AccionIsla, type EstadoIsla } from '../islaLogica';
import { apnsConfigurado, enviarActividad, tokenCaducado } from './apns';
import { proximosDelUsuario } from './atajo';
import { clienteServicio, comprobar } from './supabase';

interface FilaIsla extends EstadoIsla {
  user_id: string;
  token_inicio: string | null;
  token_actividad: string | null;
  activo: boolean;
}

const TOKEN = /^[0-9a-f]{32,400}$/i;

export async function ejecutarIsla(now = new Date()): Promise<{ ahora: string; hechas: string[]; errores: string[] }> {
  const ahora = ahoraMadrid(now), informe = { ahora, hechas: [] as string[], errores: [] as string[] };
  if (!apnsConfigurado()) { informe.errores.push('APNs sin configurar'); return informe; }
  const sb = clienteServicio();
  const filas: FilaIsla[] = comprobar(await sb.from('isla_estado').select('*').eq('activo', true).not('token_inicio', 'is', null), 'isla_estado') || [];
  for (const fila of filas) {
    try {
      const { actividades } = await proximosDelUsuario(sb, fila.user_id, 1);
      const accion = decidirIsla(fila, actividades, ahora, now.getTime());
      const r = await aplicar(sb, fila, accion, ahora.slice(0, 10), now);
      if (r) informe.hechas.push(`${fila.user_id.slice(0, 8)}: ${r}`);
    } catch (err) {
      informe.errores.push(`${fila.user_id.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return informe;
}

async function aplicar(sb: SupabaseClient, fila: FilaIsla, accion: AccionIsla, hoy: string, now: Date): Promise<string | null> {
  const ts = Math.floor(now.getTime() / 1000);
  const guardar = async (cambios: Partial<FilaIsla>) =>
    comprobar(await sb.from('isla_estado').update({ ...cambios, actualizado_en: now.toISOString() }).eq('user_id', fila.user_id), 'isla_estado');

  if (accion.tipo === 'nada') {
    // The app never sent the token of what is showing: stop waiting to hide it (the app hides it when it next runs)
    if (fila.fase && !fila.token_actividad && fila.cerrar_en && Date.parse(fila.cerrar_en) < now.getTime() - 10 * 60_000) {
      await guardar({ fase: null, cerrar_en: null });
    }
    return null;
  }

  if (accion.tipo === 'cerrar') {
    if (!fila.token_actividad) return null;   // wait for the app's token
    const r = await enviarActividad(fila.token_actividad, { timestamp: ts, event: 'end', 'dismissal-date': ts });
    await guardar({ fase: null, cerrar_en: null, token_actividad: null });
    return `cerrar ${r.status}${r.motivo ? ` ${r.motivo}` : ''}`;
  }

  const { contenido, aviso, clave } = accion;
  const estado = { ...contenido, clave };
  const alerta = { title: aviso.title, body: aviso.body, ...(contenido.fase === 'gris' ? {} : { sound: 'default' }) };
  // Something showing whose token we have: update it in place (it pops up again with the alert)
  if (fila.fase && fila.token_actividad) {
    const r = await enviarActividad(fila.token_actividad, { timestamp: ts, event: 'update', 'content-state': estado, alert: alerta });
    if (r.status === 200) {
      await guardar({ ultimo: clave, fase: contenido.fase, cerrar_en: new Date(contenido.hasta * 1000).toISOString() });
      return `${clave} (actualizar)`;
    }
  }
  const r = await enviarActividad(fila.token_inicio!, {
    timestamp: ts, event: 'start', 'content-state': estado, 'attributes-type': 'PlanAtributos', attributes: { dia: hoy },
    alert: alerta, 'stale-date': contenido.inicio,
  });
  if (r.status === 200) {
    await guardar({ ultimo: clave, fase: contenido.fase, cerrar_en: new Date(contenido.hasta * 1000).toISOString(), token_actividad: null });
    return clave;
  }
  if (tokenCaducado(r)) await guardar({ token_inicio: null });
  return `${clave} no enviado: ${r.status} ${r.motivo || ''}`.trim();
}

// POST /api/asistente/isla from the app: { token_inicio?, token_actividad?, clave?, activo? }
export async function guardarTokensIsla(sb: SupabaseClient, userId: string, cuerpo: any): Promise<void> {
  const cambios: Record<string, unknown> = { user_id: userId, actualizado_en: new Date().toISOString() };
  if (typeof cuerpo?.activo === 'boolean') cambios.activo = cuerpo.activo;
  if (typeof cuerpo?.token_inicio === 'string') {
    if (!TOKEN.test(cuerpo.token_inicio)) throw new Error('Token no válido');
    cambios.token_inicio = cuerpo.token_inicio;
  }
  if (typeof cuerpo?.token_actividad === 'string') {
    if (!TOKEN.test(cuerpo.token_actividad)) throw new Error('Token no válido');
    // Only the token of what is showing now: a late token of an older pop-up is ignored
    const actual = comprobar(await sb.from('isla_estado').select('ultimo').eq('user_id', userId).maybeSingle(), 'isla_estado');
    if (actual?.ultimo && cuerpo.clave === actual.ultimo) cambios.token_actividad = cuerpo.token_actividad;
  }
  comprobar(await sb.from('isla_estado').upsert(cambios, { onConflict: 'user_id' }), 'isla_estado');
}
