// The user's data for the full-control tools (../mcpControl.ts): the assistant's backend plus the agenda tasks, the
// checklist and the study timer. Service key, always filtered by user.
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ControlBackend, Pendiente } from '../mcpControl';
import { leer } from '../../temporizador/logica';
import { fromDbRow, toDbRow } from '../../utils/tareasDb';
import { backendServidor } from './atajo';
import { mutarComoUsuario } from './datos';
import { comprobar } from './supabase';

export function controlServidor(sb: SupabaseClient, userId: string): ControlBackend {
  return {
    ...backendServidor(sb, userId),
    // The new revision stays in the data, so several changes in a row need no reload
    mutar: async (data, accion, datos) => { data.revision = await mutarComoUsuario(sb, userId, data.revision, accion, datos); },
    tareas: async (desde, hasta) => ((comprobar(await sb.from('tasks').select('*').eq('user_id', userId)
      .gte('date', desde).lte('date', hasta).order('date').limit(1000), 'tasks') || []) as any[]).map(fromDbRow),
    guardarTarea: async t => {
      // The id is the primary key of everybody's tasks: never write over another account's row
      const { data, error } = await sb.from('tasks').select('user_id').eq('id', t.id).maybeSingle();
      if (error) throw new Error(error.message);
      if (data && data.user_id !== userId) throw new Error('Esa tarea no es de esta cuenta.');
      comprobar(await sb.from('tasks').upsert(toDbRow(t, userId)), 'tasks');
    },
    borrarTarea: async id => { comprobar(await sb.from('tasks').delete().eq('id', id).eq('user_id', userId), 'tasks'); },
    pendientes: async () => ((comprobar(await sb.from('pendientes').select('id, titulo, tema, vence, hecho, activo')
      .eq('user_id', userId).eq('activo', true).order('creado_en').limit(500), 'pendientes') || []) as Pendiente[]),
    guardarPendiente: async p => {
      const campos = { titulo: p.titulo, tema: p.tema, vence: p.vence, hecho: p.hecho, hecho_en: p.hecho ? new Date().toISOString() : null, activo: p.activo };
      const cambiadas = comprobar(await sb.from('pendientes').update(campos).eq('id', p.id).eq('user_id', userId).select('id'), 'pendientes') as any[] | null;
      if (!cambiadas?.length) comprobar(await sb.from('pendientes').insert({ id: p.id, user_id: userId, ...campos }), 'pendientes');
    },
    estudioHecho: async () => {
      const { data, error } = await sb.from('parametros').select('valor').eq('user_id', userId).eq('clave', 'temporizador').maybeSingle();
      if (error) throw new Error(error.message);
      // The timer keeps the seconds studied and the goal in minutes
      return leer(data?.valor).dias.map(d => ({ dia: d.dia, minutos: Math.round(d.estudio / 60), meta: d.meta }));
    },
  };
}
