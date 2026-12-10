// Native notifications for the iOS app: Apple Push Notification service (APNs) over HTTP/2 with a
// token-based key (.p8). No SDK. Server variables:
//   APNS_KEY        contents of AuthKey_XXXX.p8 (PEM; "\n" escapes are accepted)
//   APNS_KEY_ID     Key ID of that key
//   APNS_TEAM_ID    Apple Developer Team ID
//   APNS_BUNDLE_ID  bundle id of the native app (com.euken.calendarasist)
//   APNS_ENTORNO    'produccion' for TestFlight / App Store builds; anything else uses the sandbox (Xcode builds)
import http2 from 'node:http2';
import { createSign } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { comprobar } from './supabase';

export interface NotificacionApns { title: string; body: string; url?: string; tag?: string; badge?: number }

const env = (k: string) => (process.env[k] || '').trim().replace(/^["'`]+|["'`]+$/g, '');

export function apnsConfigurado(): boolean {
  return Boolean(env('APNS_KEY') && env('APNS_KEY_ID') && env('APNS_TEAM_ID') && env('APNS_BUNDLE_ID'));
}

const base64url = (b: Buffer | string) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

// Apple accepts the same provider token for up to an hour; it is renewed every 50 minutes
let cache: { jwt: string; hasta: number } | null = null;
export function tokenProveedor(ahora = Date.now(), clave = env('APNS_KEY').replace(/\\n/g, '\n'), keyId = env('APNS_KEY_ID'), teamId = env('APNS_TEAM_ID')): string {
  if (cache && cache.hasta > ahora) return cache.jwt;
  const cabecera = base64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const cuerpo = base64url(JSON.stringify({ iss: teamId, iat: Math.floor(ahora / 1000) }));
  const firma = createSign('SHA256').update(`${cabecera}.${cuerpo}`).sign({ key: clave, dsaEncoding: 'ieee-p1363' });
  const jwt = `${cabecera}.${cuerpo}.${base64url(firma)}`;
  cache = { jwt, hasta: ahora + 50 * 60 * 1000 };
  return jwt;
}

export function cargaApns(n: NotificacionApns): Record<string, unknown> {
  return {
    aps: {
      alert: { title: n.title, body: n.body },
      sound: 'default',
      ...(typeof n.badge === 'number' ? { badge: n.badge } : {}),
      ...(n.tag ? { 'thread-id': n.tag } : {}),
    },
    url: n.url || '/',
  };
}

const hostApns = () => env('APNS_ENTORNO') === 'produccion' ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com';

function enviarUno(sesion: http2.ClientHttp2Session, token: string, carga: string, tag?: string, tipo: 'alert' | 'liveactivity' = 'alert'): Promise<{ status: number; motivo?: string }> {
  return new Promise((resolve, reject) => {
    const req = sesion.request({
      ':method': 'POST',
      ':path': `/3/device/${token}`,
      authorization: `bearer ${tokenProveedor()}`,
      'apns-topic': tipo === 'liveactivity' ? `${env('APNS_BUNDLE_ID')}.push-type.liveactivity` : env('APNS_BUNDLE_ID'),
      'apns-push-type': tipo,
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(Date.now() / 1000) + 6 * 3600),
      ...(tag ? { 'apns-collapse-id': tag.slice(0, 64) } : {}),
      'content-type': 'application/json',
    });
    let status = 0, datos = '';
    req.setTimeout(10000, () => req.close(http2.constants.NGHTTP2_CANCEL));
    req.on('response', (h) => { status = Number(h[':status']) || 0; });
    req.setEncoding('utf8');
    req.on('data', (c) => { datos += c; });
    req.on('end', () => {
      let motivo: string | undefined;
      try { motivo = datos ? JSON.parse(datos).reason : undefined; } catch { /* empty body */ }
      resolve({ status, motivo });
    });
    req.on('error', reject);
    req.end(carga);
  });
}

// Sends to every iOS device of the user; forgets tokens Apple no longer accepts
export async function enviarApns(sb: SupabaseClient, userId: string, n: NotificacionApns): Promise<{ enviados: number; fallidos: number }> {
  if (!apnsConfigurado()) return { enviados: 0, fallidos: 0 };
  const filas = comprobar(await sb.from('push_dispositivos').select('token').eq('user_id', userId), 'push_dispositivos') || [];
  if (!filas.length) return { enviados: 0, fallidos: 0 };
  const sesion = http2.connect(hostApns());
  sesion.on('error', (err) => console.warn('[APNs] Conexión:', err.message));
  const carga = JSON.stringify(cargaApns(n));
  let enviados = 0, fallidos = 0;
  try {
    await Promise.all(filas.map(async ({ token }: { token: string }) => {
      try {
        const r = await enviarUno(sesion, token, carga, n.tag);
        if (r.status === 200) { enviados++; return; }
        fallidos++;
        if (r.status === 410 || r.motivo === 'BadDeviceToken' || r.motivo === 'Unregistered') {
          await sb.from('push_dispositivos').delete().eq('token', token);
        } else console.warn('[APNs] No enviado:', r.status, r.motivo);
      } catch (err: any) {
        fallidos++;
        console.warn('[APNs] Error:', err?.message || err);
      }
    }));
  } finally {
    sesion.close();
  }
  return { enviados, fallidos };
}

// Live Activity push (start, update or end) to one token. Returns Apple's status: 200 sent; 410 / BadDeviceToken the
// token is no longer valid.
export async function enviarActividad(token: string, aps: Record<string, unknown>): Promise<{ status: number; motivo?: string }> {
  if (!apnsConfigurado()) return { status: 0, motivo: 'APNs sin configurar' };
  const sesion = http2.connect(hostApns());
  sesion.on('error', (err) => console.warn('[APNs] Conexión:', err.message));
  try { return await enviarUno(sesion, token, JSON.stringify({ aps }), undefined, 'liveactivity'); }
  finally { sesion.close(); }
}

export const tokenCaducado = (r: { status: number; motivo?: string }) =>
  r.status === 410 || r.motivo === 'BadDeviceToken' || r.motivo === 'Unregistered' || r.motivo === 'ExpiredToken';

const TOKEN_VALIDO = /^[0-9a-f]{64,200}$/i;

export async function registrarDispositivo(sb: SupabaseClient, userId: string, token: string, plataforma = 'ios'): Promise<void> {
  if (!TOKEN_VALIDO.test(token)) throw new Error('Token de dispositivo no válido');
  comprobar(await sb.from('push_dispositivos').upsert({ token, user_id: userId, plataforma, actualizado_en: new Date().toISOString() },
    { onConflict: 'token' }), 'push_dispositivos');
}

export async function borrarDispositivo(sb: SupabaseClient, userId: string, token: string): Promise<void> {
  comprobar(await sb.from('push_dispositivos').delete().eq('user_id', userId).eq('token', token), 'push_dispositivos');
}
