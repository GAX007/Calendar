// Accounts other than the owner's (supabase/migration_fase15_cuentas.sql): invitation codes made in the app, sign-up
// and password without leaving it, and a daily limit on the paid AI.
import crypto from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isOwnerEmail } from '../../lib/cuenta';
import { esCalendarioPropietario, esPropietario } from './supabase';

export interface Respuesta { status: number; body: any }
const fallo = (status: number, error: string): Respuesta => ({ status, body: { ok: false, error } });

const DIAS_INVITACION = 7;
const LETRAS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // none that look alike
const limpiarEmail = (v: unknown) => String(v || '').trim().toLowerCase();
const emailValido = (e: string) => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const limpiarCodigo = (v: unknown) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const hashCodigo = (email: string, codigo: string) => crypto.createHash('sha256').update(`${email}:${codigo}`).digest('hex');

type Usuario = { id: string; email?: string };

export async function atenderInvitaciones(sb: SupabaseClient, user: Usuario, method: string, body: any): Promise<Respuesta> {
  if (!esCalendarioPropietario(user)) return fallo(403, 'Solo la cuenta principal puede invitar');
  if (method === 'GET') {
    const { data, error } = await sb.from('invitaciones').select('email, caduca_en, usada_en').order('creado_en', { ascending: false });
    if (error) return fallo(500, 'Las invitaciones aún no están activadas en el servidor');
    return { status: 200, body: { ok: true, invitaciones: data } };
  }
  const email = limpiarEmail(body?.email);
  if (!emailValido(email)) return fallo(400, 'Escribe un correo válido');
  if (method === 'DELETE') {
    const { error } = await sb.from('invitaciones').delete().eq('email', email);
    return error ? fallo(500, 'No se pudo quitar la invitación') : { status: 200, body: { ok: true } };
  }
  // A code can set the password of an account: never the owner's
  if (isOwnerEmail(email) || email === limpiarEmail(user.email)) return fallo(400, 'Esa es la cuenta principal');
  const codigo = Array.from({ length: 10 }, () => LETRAS[crypto.randomInt(LETRAS.length)]).join('');
  const { error } = await sb.from('invitaciones').upsert({
    email, codigo_hash: hashCodigo(email, codigo), intentos: 0, usada_en: null, creado_en: new Date().toISOString(),
    caduca_en: new Date(Date.now() + DIAS_INVITACION * 86400000).toISOString(),
  }, { onConflict: 'email' });
  if (error) return fallo(500, 'Las invitaciones aún no están activadas en el servidor');
  return { status: 200, body: { ok: true, email, codigo: `${codigo.slice(0, 5)}-${codigo.slice(5)}`, dias: DIAS_INVITACION } };
}

// Without a session: email + invitation code + the password chosen. The code proves the invitation, so no email has to
// be confirmed on a web page. With an account already there, it sets a new password (forgotten password).
export async function registrarConCodigo(sb: SupabaseClient, body: any): Promise<Respuesta> {
  const email = limpiarEmail(body?.email), codigo = limpiarCodigo(body?.codigo);
  const clave = typeof body?.clave === 'string' ? body.clave : '';
  if (!emailValido(email)) return fallo(400, 'Escribe un correo válido');
  if (clave.length < 8 || clave.length > 72) return fallo(400, 'La contraseña tiene que tener entre 8 y 72 caracteres');
  const { data, error } = await sb.rpc('canjear_invitacion', { p_email: email, p_hash: hashCodigo(email, codigo) });
  if (error) return fallo(503, 'El registro no está disponible ahora. Inténtalo más tarde.');
  if (!data?.ok) return fallo(400, 'El código no es válido o ha caducado. Comprueba el correo y el código, o pide otro.');
  let r;
  if (data.user_id) {
    if (esPropietario({ id: data.user_id }) || isOwnerEmail(email)) return fallo(403, 'Esa es la cuenta principal');
    r = await sb.auth.admin.updateUserById(data.user_id, { password: clave, email_confirm: true });
  } else {
    r = await sb.auth.admin.createUser({ email, password: clave, email_confirm: true });
    await sb.from('registro_permitido').delete().eq('email', email);
  }
  if (r.error) {
    // The code can be used again: nothing was created
    await sb.from('invitaciones').update({ usada_en: null }).eq('email', email);
    const debil = /weak|password/i.test(`${(r.error as any).code || ''} ${r.error.message}`);
    return debil ? fallo(400, 'Elige una contraseña más segura') : fallo(500, 'No se pudo crear la cuenta. Inténtalo otra vez.');
  }
  return { status: 200, body: { ok: true, nueva: !data.user_id } };
}

// The owner has no limit; for the others every request to the AI counts, and without the counter there is no AI
export const LIMITE_IA = () => Number(process.env.IA_LIMITE_DIARIO) || 80;
export const SIN_IA = 'Has llegado al límite de hoy del asistente. Mañana vuelve a funcionar.';
export async function permiteIA(sb: () => SupabaseClient, userId: string): Promise<boolean> {
  if (esPropietario({ id: userId })) return true;
  try {
    const { data, error } = await sb().rpc('contar_uso_ia', { p_user: userId, p_max: LIMITE_IA() });
    return !error && data === true;
  } catch { return false; }
}
