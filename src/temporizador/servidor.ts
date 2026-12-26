import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { alDia, aplicar, leer, type Accion, type Temporizador } from './logica';

// One row per user in parametros (key "temporizador"): no table of its own, and deleted with the account
const CLAVE = 'temporizador';

async function cargar(sb: SupabaseClient, userId: string): Promise<Temporizador> {
  const { data, error } = await sb.from('parametros').select('valor').eq('user_id', userId).eq('clave', CLAVE).maybeSingle();
  if (error) throw new Error(error.message);
  return leer(data?.valor);
}

// The days only when the iPhone asks for them: the circles read this every 20 s
const respuesta = ({ dias, ...t }: Temporizador, ahora: number, todo = false) => ({ ...t, ...(todo ? { dias } : {}), ahora });

export async function verTemporizador(sb: SupabaseClient, userId: string, ahora = Date.now()) {
  return respuesta(alDia(await cargar(sb, userId), ahora), ahora);
}

export async function cambiarTemporizador(sb: SupabaseClient, userId: string, accion: Accion, ahora = Date.now()) {
  const antes = await cargar(sb, userId);
  const t = aplicar(antes, accion, ahora, randomUUID);
  if (t !== antes) {
    const { error } = await sb.from('parametros').upsert({ user_id: userId, clave: CLAVE, valor: t }, { onConflict: 'user_id,clave' });
    if (error) throw new Error(error.message);
  }
  return respuesta(t, ahora, accion.accion === 'poner' && accion.todo);
}
