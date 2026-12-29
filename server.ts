import express from 'express';
import path from 'path';
import https from 'https';
import { GoogleGenAI, Type } from '@google/genai';
import dotenv from 'dotenv';
import { INITIAL_SUBJECTS } from './src/data/initialSubjects';
import { parseGoogleCalendarFeed } from './src/utils/googleCalendarParser';
import { normalizarUrlCalendario } from './src/utils/urlCalendario';
import { addDays, madridLocal } from './src/planner/time';

const SPANISH_DAY_NAMES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

// Conserva la configuración existente y carga variables adicionales de desarrollo.
dotenv.config({ path: ['.env', '.env.local'] });

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

// Netlify Functions refuse bodies over 6 MB anyway; a smaller limit stops abuse before parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '1mb', extended: true }));

import {
  createManualEntrega,
  updateEntregaUserFields,
  updateEntregasEstado,
} from './src/services/moodleSyncService';
import { MoodleStore } from './src/services/moodleStore';
import { cambiarTemporizador, verTemporizador } from './src/temporizador/servidor';
import { leerAccion } from './src/temporizador/logica';
import { ejecutarAsistente, TAREAS, type Tarea } from './src/asistente/servidor/tareas';
import { atenderConexion, sincronizarCuenta } from './src/services/moodleConexion';
import { atenderInvitaciones, permiteIA, registrarConCodigo, SIN_IA } from './src/asistente/servidor/cuentas';
import { clienteServicio, cuentaMoodle, esCalendarioPropietario, MOODLE_SIN_SESION, usuarioDeToken } from './src/asistente/servidor/supabase';
import { normalizarInterpretacion, promptAsistente, TIPOS_ACCION, type ContextoAsistente } from './src/asistente/interpretar';
import { avisosConfigurados, clavePublica, enviarPush, pushConfigurado } from './src/asistente/servidor/push';
import { registrarDispositivo, borrarDispositivo } from './src/asistente/servidor/apns';
import { guardarTokensIsla } from './src/asistente/servidor/isla';
import { interpretarConOpenAI, MODELO_INTERPRETAR, MODELO_TRANSCRIBIR, openaiDisponible, transcribirConOpenAI } from './src/asistente/servidor/openai';
import { atenderMcp } from './src/asistente/mcpGym';
import { storeRutinas } from './src/asistente/servidor/rutinasGym';
import { controlServidor } from './src/asistente/servidor/control';
import { crearTokenAtajo, listarTokensAtajo, proximosDelUsuario, revocarTokenAtajo, turnoAtajo, usuarioDeTokenAtajo } from './src/asistente/servidor/atajo';

// Normalize Netlify function URLs (/.netlify/functions/api/* -> /api/* or stripped /* -> /api/*)
app.use((req, res, next) => {
  if (req.url.startsWith('/.netlify/functions/api')) {
    req.url = req.url.replace('/.netlify/functions/api', '/api') || '/api';
  } else if (
    !req.url.startsWith('/api') &&
    (req.url.startsWith('/health') ||
      req.url.startsWith('/google-calendar') ||
      req.url.startsWith('/asistente') ||
      req.url.startsWith('/mcp') ||
      req.url.startsWith('/cuenta') ||
      req.url.startsWith('/transcribe-audio') ||
      req.url.startsWith('/parse-multimodal') ||
      req.url.startsWith('/sync-now') ||
      req.url.startsWith('/moodle'))
  ) {
    req.url = '/api' + req.url;
  }
  next();
});

// Lazy Gemini Client Initialization
let geminiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI | null {
  const key = (process.env.GEMINI_API_KEY || '').trim();
  if (!geminiClient && key && key !== 'MY_GEMINI_API_KEY') {
    geminiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return geminiClient;
}

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    hasOpenAIKey: openaiDisponible(),
    timestamp: new Date().toISOString(),
  });
});

// Asistente nocturno: avisos push y ejecución manual de sus tareas (requiere sesión)
async function requireUser(req: express.Request, res: express.Response) {
  try {
    const user = await usuarioDeToken(req.headers.authorization);
    if (!user) res.status(401).json({ error: 'Inicia sesión para usar el asistente' });
    return user;
  } catch (err: any) {
    res.status(503).json({ error: err?.message || 'Asistente no configurado en el servidor' });
    return null;
  }
}

app.get('/api/asistente/push/clave', (req, res) => {
  res.json({ clave: clavePublica() });
});

app.post('/api/asistente/push/suscribir', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const sub = req.body?.suscripcion;
  if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
    return res.status(400).json({ error: 'Suscripción push inválida' });
  }
  const { error } = await clienteServicio().from('push_suscripciones')
    .upsert({ endpoint: sub.endpoint, user_id: user.id, p256dh: sub.keys.p256dh, auth: sub.keys.auth }, { onConflict: 'endpoint' });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true, push_configurado: pushConfigurado() });
});

app.post('/api/asistente/push/baja', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const { error } = await clienteServicio().from('push_suscripciones').delete().eq('user_id', user.id).eq('endpoint', String(req.body?.endpoint || ''));
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// iOS app: the APNs device token of this iPhone
app.post('/api/asistente/push/dispositivo', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  try {
    await registrarDispositivo(clienteServicio(), user.id, String(req.body?.token || ''), 'ios');
    res.json({ ok: true, push_configurado: avisosConfigurados() });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'No se pudo registrar el dispositivo' });
  }
});
app.delete('/api/asistente/push/dispositivo', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  try { await borrarDispositivo(clienteServicio(), user.id, String(req.body?.token || '')); res.json({ ok: true }); }
  catch (err: any) { res.status(500).json({ error: err?.message || 'No se pudo borrar el dispositivo' }); }
});

// iOS app: tokens of the plan in the Dynamic Island (push-to-start and the one showing) and the on/off setting
app.post('/api/asistente/isla', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  try { await guardarTokensIsla(clienteServicio(), user.id, req.body); res.json({ ok: true }); }
  catch (err: any) { res.status(400).json({ error: err?.message || 'No se pudo guardar' }); }
});

app.post('/api/asistente/push/prueba', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  if (!avisosConfigurados()) return res.status(503).json({ error: 'Faltan las claves de notificaciones (APNS_* o VAPID_*) en el servidor' });
  try {
    const r = await enviarPush(clienteServicio(), user.id, { title: 'Avisos activados', body: 'Así te llegarán los avisos de CalendarAsist.', url: '/', tag: 'prueba' });
    res.json(r);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'No se pudo enviar' });
  }
});

app.post('/api/asistente/ejecutar', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const tarea = String(req.body?.tarea || '') as Tarea;
  if (!TAREAS.includes(tarea)) return res.status(400).json({ error: `Tarea desconocida. Usa: ${TAREAS.join(', ')}` });
  const informe = await ejecutarAsistente({ forzar: [tarea], usuario: user.id });
  res.status(informe.errores.length ? 500 : 200).json(informe);
});

// "Hablar": the recorded clip, transcribed by OpenAI with the user's subject and deliverable names as hints
// (the browser's es-ES recognition mangles Basque names). 503 without key: the app keeps the browser's text.
app.post('/api/asistente/transcribir', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  if (!openaiDisponible()) return res.status(503).json({ error: 'La transcripción no está configurada' });
  const base64 = String(req.body?.audioBase64 || '').replace(/^data:[^;]+;base64,/, '');
  const mimeType = String(req.body?.mimeType || 'audio/webm').split(';')[0];
  if (!base64 || !/^audio\/|^video\/webm|^video\/mp4/.test(mimeType)) return res.status(400).json({ error: 'Falta el audio' });
  const audio = Buffer.from(base64, 'base64');
  if (audio.length < 800 || audio.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'Audio vacío o demasiado largo' });
  const palabras = (Array.isArray(req.body?.palabrasClave) ? req.body.palabrasClave : []).map(String);
  const t0 = Date.now();
  try {
    if (!(await permiteIA(clienteServicio, user.id))) return res.status(429).json({ error: SIN_IA });
    const texto = await transcribirConOpenAI(audio, mimeType, palabras);
    res.json({ texto, modelo: MODELO_TRANSCRIBIR, ms: Date.now() - t0 });
  } catch (err: any) {
    console.warn('[asistente/transcribir] OpenAI no transcribió:', err?.message || err);
    res.status(503).json({ error: 'No se pudo transcribir' });
  }
});

// iPhone shortcut on the lock screen: audio (or text) in, the actions run on the account of the token, spoken answer out.
// Body: the recorded audio as is (m4a), or JSON { texto }. ?c=<conversation> continues a conversation.
app.post('/api/asistente/atajo', express.raw({ type: ['audio/*', 'video/*', 'application/octet-stream'], limit: '8mb' }), async (req, res) => {
  try {
    const sb = clienteServicio();
    const userId = await usuarioDeTokenAtajo(sb, req.headers.authorization);
    if (!userId) return res.status(401).json({ texto: 'El atajo no tiene un token válido. Crea uno nuevo en la app, en Cuenta.', seguir: false });
    if (!openaiDisponible()) return res.status(503).json({ texto: 'El asistente no está configurado en el servidor.', seguir: false });
    const audio = Buffer.isBuffer(req.body) && req.body.length > 800 ? req.body : undefined;
    const texto = !audio && typeof req.body?.texto === 'string' ? req.body.texto : undefined;
    if (!audio && !texto) return res.status(400).json({ texto: 'No ha llegado el audio.', seguir: false });
    const conversacion = String(req.query.c || (Buffer.isBuffer(req.body) ? '' : req.body?.conversacion) || '') || undefined;
    if (!(await permiteIA(clienteServicio, userId))) return res.status(429).json({ texto: SIN_IA, seguir: false });
    // "Grabar audio" in Shortcuts produces m4a; a generic content type is treated as that
    const tipo = String(req.headers['content-type'] || '').split(';')[0];
    const r = await turnoAtajo(sb, userId, { audio, mimeType: /^audio\//.test(tipo) ? tipo : 'audio/m4a', texto, conversacion });
    res.json(r);
  } catch (err: any) {
    console.warn('[asistente/atajo]', err?.message || err);
    res.status(500).json({ texto: 'Algo ha fallado en el servidor. Inténtalo otra vez.', seguir: false });
  }
});

// What's next, as data, for an outside assistant (Jarvis on the PC) that reminds the user before each thing.
// Read only, with the same personal token as the shortcut. ?dias=1..7 (2 by default). No AI: no cost per call.
app.get('/api/asistente/proximos', async (req, res) => {
  try {
    const sb = clienteServicio();
    const userId = await usuarioDeTokenAtajo(sb, req.headers.authorization);
    if (!userId) return res.status(401).json({ error: 'Token no válido. Crea uno en la app: Tú → Atajo de iPhone.' });
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.json(await proximosDelUsuario(sb, userId, Number(req.query.dias) || 2));
  } catch (err: any) {
    console.warn('[asistente/proximos]', err?.message || err);
    res.status(500).json({ error: 'No se pudo leer la agenda' });
  }
});

// The study hour, shared by the iPhone and the floating circle of the Mac and Windows (src/temporizador).
// Same personal token as the shortcut.
const temporizador: express.RequestHandler = async (req, res) => {
  try {
    const sb = clienteServicio();
    const userId = await usuarioDeTokenAtajo(sb, req.headers.authorization);
    if (!userId) return res.status(401).json({ error: 'Token no válido. Crea uno en la app: Tú → Atajo de iPhone.' });
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    if (req.method === 'GET') return res.json(await verTemporizador(sb, userId));
    const accion = leerAccion(req.body);
    if (!accion) return res.status(400).json({ error: 'Acción no válida' });
    res.json(await cambiarTemporizador(sb, userId, accion));
  } catch (err: any) {
    console.warn('[asistente/temporizador]', err?.message || err);
    res.status(500).json({ error: 'No se pudo usar el temporizador' });
  }
};
app.get('/api/asistente/temporizador', temporizador);
app.post('/api/asistente/temporizador', temporizador);

// Personal tokens for the shortcut: created and revoked from the app (signed in); shown only once
app.get('/api/asistente/tokens', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  try { res.json({ tokens: await listarTokensAtajo(clienteServicio(), user.id) }); }
  catch (err: any) { res.status(500).json({ error: err?.message || 'No se pudieron cargar los tokens' }); }
});
app.post('/api/asistente/tokens', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  try { res.json(await crearTokenAtajo(clienteServicio(), user.id, String(req.body?.nombre || ''))); }
  catch (err: any) { res.status(500).json({ error: err?.message || 'No se pudo crear el token' }); }
});
app.delete('/api/asistente/tokens/:id', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  try { await revocarTokenAtajo(clienteServicio(), user.id, req.params.id); res.json({ ok: true }); }
  catch (err: any) { res.status(500).json({ error: err?.message || 'No se pudo revocar el token' }); }
});

// Claude connector (MCP), also used by Jarvis: sees and changes the agenda, the study plan and the gym routines (mcpControl.ts, mcpGym.ts). From the user's own Claude: Settings → Connectors → custom connector
// with https://<site>/api/mcp?token=<personal token from the app>. Stateless Streamable HTTP: JSON-RPC in, JSON out.
app.post('/api/mcp', async (req, res) => {
  try {
    const sb = clienteServicio();
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const userId = await usuarioDeTokenAtajo(sb, token ? `Bearer ${token}` : req.headers.authorization);
    if (!userId) {
      return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Token no válido. Crea uno en la app: Cuenta → Atajo de iPhone.' } });
    }
    res.setHeader('Cache-Control', 'no-store');
    const store = storeRutinas(sb, userId);
    const agenda = { proximos: (dias: number) => proximosDelUsuario(sb, userId, dias) };
    const control = controlServidor(sb, userId);
    if (Array.isArray(req.body)) {
      const respuestas = (await Promise.all(req.body.slice(0, 20).map((m: any) => atenderMcp(store, m, agenda, control)))).filter(Boolean);
      return respuestas.length ? res.json(respuestas) : res.status(202).end();
    }
    const respuesta = await atenderMcp(store, req.body, agenda, control);
    return respuesta ? res.json(respuesta) : res.status(202).end();
  } catch (err: any) {
    console.warn('[mcp]', err?.message || err);
    res.status(500).json({ jsonrpc: '2.0', id: req.body?.id ?? null, error: { code: -32603, message: 'Error interno al leer la agenda o las rutinas' } });
  }
});
app.get('/api/mcp', (req, res) => {
  res.set('Allow', 'POST').status(405).json({ error: 'Este conector solo acepta POST (MCP Streamable HTTP).' });
});

// Who is signed in: the app shows what is only the owner's (invitations) without having the owner's email inside
app.get('/api/cuenta', async (req, res) => {
  const user = await requireUser(req, res);
  if (user) res.json({ ok: true, propietario: esCalendarioPropietario(user) });
});

// Subjects of the owner's timetable: only for that account (they used to come inside the app)
app.get('/api/cuenta/asignaturas', async (req, res) => {
  const user = await requireUser(req, res);
  if (user) res.json({ ok: true, asignaturas: esCalendarioPropietario(user) ? INITIAL_SUBJECTS : [] });
});

app.all('/api/cuenta/invitaciones', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  try {
    const r = await atenderInvitaciones(clienteServicio(), user, req.method, req.body);
    res.status(r.status).json(r.body);
  } catch { res.status(500).json({ ok: false, error: 'No se pudo cambiar la invitación' }); }
});

// Sign up, or set a new password, with an invitation code. The body has a password: never logged
app.post('/api/cuenta/registro', async (req, res) => {
  try {
    const r = await registrarConCodigo(clienteServicio(), req.body);
    res.status(r.status).json(r.body);
  } catch { res.status(500).json({ ok: false, error: 'No se pudo crear la cuenta. Inténtalo más tarde.' }); }
});

// Delete the signed-in account. Every table references auth.users with "on delete cascade",
// so removing the user removes all of its data (tasks, plan, logs, push, tokens...).
app.delete('/api/cuenta', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  if (req.body?.confirmacion !== 'ELIMINAR') return res.status(400).json({ error: 'Falta la confirmación' });
  try {
    const { error } = await clienteServicio().auth.admin.deleteUser(user.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err: any) {
    console.warn('[cuenta] No se pudo eliminar:', err?.message || err);
    res.status(500).json({ error: 'No se pudo eliminar la cuenta. Inténtalo más tarde.' });
  }
});

// Voice assistant: GPT-6 Luna (Gemini only without OPENAI_API_KEY) turns a free sentence into checked actions.
// The app runs them with the user's own session. 503 when no model answers: the app then uses its local parser.
app.post('/api/asistente/interpretar', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const texto = String(req.body?.texto || '').trim().slice(0, 600);
  const contexto = req.body?.contexto as ContextoAsistente | undefined;
  if (!texto || !contexto || typeof contexto.ahora_local !== 'string' || !Array.isArray(contexto.entregas)) {
    return res.status(400).json({ error: 'Faltan el texto o el contexto' });
  }
  const ctx: ContextoAsistente = {
    ahora_local: contexto.ahora_local, dia_semana: String(contexto.dia_semana || ''),
    entregas: contexto.entregas.slice(0, 60), bloques: (contexto.bloques || []).slice(0, 40),
    agenda: (contexto.agenda || []).slice(0, 40), asignaturas: (contexto.asignaturas || []).slice(0, 30),
  };
  // Last turns, so a short answer to a question ("de Física", "sí") keeps its meaning
  const historial = (Array.isArray(req.body?.historial) ? req.body.historial : []).slice(-3)
    .map((t: any) => `Usuario: ${String(t?.usuario || '').slice(0, 300)}\nAsistente: ${String(t?.asistente || '').slice(0, 300)}`).join('\n');
  const entrada = `Contexto: ${JSON.stringify(ctx)}\n\n${historial ? `Conversación reciente:\n${historial}\n\n` : ''}Ha dicho: "${texto.replace(/"/g, "'")}"`;

  if (!(await permiteIA(clienteServicio, user.id))) return res.status(429).json({ error: SIN_IA });
  if (openaiDisponible()) {
    const t0 = Date.now();
    try {
      const { texto: json, uso } = await interpretarConOpenAI(promptAsistente(), entrada);
      const interpretacion = normalizarInterpretacion(json, ctx, texto);
      if (interpretacion.descartadas) console.warn('[asistente/interpretar] Acciones descartadas por inválidas:', json);
      return res.json({ ...interpretacion, modelo: MODELO_INTERPRETAR, ms: Date.now() - t0, uso });
    } catch (err: any) {
      console.warn('[asistente/interpretar] OpenAI no respondió:', err?.message || err);
      return res.status(503).json({ error: 'El asistente no está disponible ahora' });
    }
  }

  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'El asistente inteligente no está configurado' });
  try {
    const { result, modelUsed } = await executeWithGeminiFallback(
      ['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-flash-latest', 'gemini-3.1-flash-lite'],
      (model) => ai.models.generateContent({
        model,
        contents: [entrada],
        config: {
          systemInstruction: promptAsistente(),
          temperature: 0.2,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              respuesta: { type: Type.STRING },
              acciones: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    tipo: { type: Type.STRING, enum: [...TIPOS_ACCION] },
                    fecha: { type: Type.STRING, description: 'YYYY-MM-DD' },
                    inicio: { type: Type.STRING, description: 'HH:mm' },
                    fin: { type: Type.STRING, description: 'HH:mm' },
                    titulo: { type: Type.STRING },
                    motivo: { type: Type.STRING },
                    uid: { type: Type.STRING },
                    tarea_id: { type: Type.STRING },
                    asignatura_id: { type: Type.STRING },
                    vence_local: { type: Type.STRING, description: 'YYYY-MM-DDTHH:mm' },
                    horas_est: { type: Type.NUMBER },
                    tipo_deber: { type: Type.STRING },
                    dias: { type: Type.INTEGER },
                    pregunta: { type: Type.STRING },
                    asignatura: { type: Type.STRING },
                    imprevisto: { type: Type.BOOLEAN },
                    confirmado: { type: Type.BOOLEAN },
                    evento_id: { type: Type.STRING },
                    detalle: { type: Type.BOOLEAN },
                  },
                  required: ['tipo'],
                },
              },
            },
            required: ['respuesta', 'acciones'],
          },
        },
      }),
      12000,
      15000
    );
    const interpretacion = normalizarInterpretacion(result.text || '', ctx, texto);
    if (interpretacion.descartadas) console.warn('[asistente/interpretar] Acciones descartadas por inválidas:', result.text);
    res.json({ ...interpretacion, modelo: modelUsed });
  } catch (err: any) {
    console.warn('[asistente/interpretar] Gemini no respondió:', err?.message || err);
    res.status(503).json({ error: 'El asistente no está disponible ahora' });
  }
});

// Live Google Calendar Sync Endpoint
const GOOGLE_CALENDAR_DEFAULT_ICAL_URL =
  'https://calendar.google.com/calendar/ical/c_188e38oiac67aguujcmmlujtorkrq%40resource.calendar.google.com/public/basic.ics';

const MAX_ICS_CHARS = 8 * 1024 * 1024;

function fetchUrlText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'Cache-Control': 'no-cache' }, timeout: 20000 }, (res) => {
        if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} fetching iCal URL`));
        }
        let data = '';
        res.setEncoding('utf8');
        res.on('error', reject);
        res.on('aborted', () => reject(new Error('La descarga del calendario se interrumpió')));
        res.on('data', (chunk) => {
          data += chunk;
          // A calendar feed is a few hundred KB; anything far bigger is not one
          if (data.length > MAX_ICS_CHARS) res.destroy(new Error('El calendario es demasiado grande'));
        });
        res.on('end', () => resolve(data));
      })
      .on('timeout', function () { this.destroy(new Error('Tiempo de espera agotado al descargar el calendario')); })
      .on('error', reject);
  });
}

app.get('/api/google-calendar/sync-live', async (req, res) => {
  try {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    // webcal:// and http:// links work (https only on the wire); private addresses are refused
    const customUrl = rawUrl ? normalizarUrlCalendario(rawUrl) : '';
    if (customUrl === null) {
      return res.status(400).json({
        success: false,
        error: 'El enlace del calendario no es válido. Usa la dirección iCal pública (https:// o webcal://).',
        tasks: [],
      });
    }

    // Privacy: the default university schedule is only for Xavier's account, proven by the
    // session token (an email in the URL proves nothing). Guests and other users bring their own iCal URL.
    const isAuthorizedForDefault = !customUrl && esCalendarioPropietario(await usuarioDeToken(req.headers.authorization).catch(() => null));

    if (!customUrl && !isAuthorizedForDefault) {
      return res.status(403).json({
        success: false,
        error: 'Esta cuenta no tiene un calendario universitario vinculado.',
        tasks: [],
      });
    }

    const targetUrl = customUrl || GOOGLE_CALENDAR_DEFAULT_ICAL_URL;
    const isCustom = targetUrl !== GOOGLE_CALENDAR_DEFAULT_ICAL_URL;
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const icsContent = await fetchUrlText(targetUrl);
    const parsedTasks = parseGoogleCalendarFeed(icsContent, isCustom);

    let calName = '(Ordutegia)-M2GI12E';
    if (isCustom) {
      const match = icsContent.match(/X-WR-CALNAME:(.+)/i);
      calName = match ? match[1].replace(/\\,/g, ',').trim() : 'Mi Google Calendar';
    }

    res.json({
      success: true,
      calName,
      embedUrl: isCustom
        ? ''
        : 'https://calendar.google.com/calendar/embed?src=c_188e38oiac67aguujcmmlujtorkrq%40resource.calendar.google.com&ctz=Europe%2FMadrid',
      icalUrl: targetUrl,
      count: parsedTasks.length,
      tasks: parsedTasks,
      syncedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('Error syncing Google Calendar:', err);
    res.status(500).json({
      success: false,
      error: err.message || 'Error al conectar con Google Calendar',
    });
  }
});

// -------------------------------------------------------------------------
// MOODLE ICS SYNC ENDPOINTS (Fase 1)
// -------------------------------------------------------------------------
// Each account works with its own Moodle (same as netlify/functions/moodle-api.ts)
app.use(['/api/moodle', '/api/sync-now'], async (req, res, next) => {
  try {
    const userId = await cuentaMoodle(req.headers.authorization);
    if (!userId) return res.status(401).json(MOODLE_SIN_SESION);
    res.locals.userId = userId;
    MoodleStore.enCuenta(userId, next);
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || 'No se pudo comprobar la sesión' });
  }
});

app.all('/api/moodle/conexion', async (req, res) => {
  try {
    const r = await atenderConexion(res.locals.userId, req.method, req.body);
    res.status(r.status).json(r.body);
  } catch { res.status(500).json({ ok: false, error: 'No se pudo cambiar la conexión con Moodle' }); }
});

app.all(['/api/sync-now', '/api/moodle/sync-now'], async (req, res) => {
  try {
    const result = await sincronizarCuenta(res.locals.userId);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message || 'Error en sincronización' });
  }
});

app.get('/api/moodle/entregas', async (req, res) => {
  try {
    const includeOcultas = req.query.includeOcultas === 'true';
    const asignatura = req.query.asignatura ? String(req.query.asignatura) : undefined;
    const estado = req.query.estado ? String(req.query.estado) : undefined;

    const entregas = await MoodleStore.getEntregas({
      includeOcultas,
      asignatura,
      estado,
    });
    res.json({ ok: true, entregas });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/moodle/entregas', async (req, res) => {
  try {
    const { titulo, asignatura_codigo, deadline_madrid, descripcion } = req.body;
    if (!titulo || !asignatura_codigo || !deadline_madrid) {
      return res.status(400).json({ ok: false, error: 'Faltan campos obligatorios' });
    }
    const entrega = await createManualEntrega({
      titulo,
      asignatura_codigo,
      deadline_madrid,
      descripcion,
    });
    res.json({ ok: true, entrega });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Discard or restore several deliverables at once
app.post('/api/moodle/entregas/estado', async (req, res) => {
  try {
    const uids = Array.isArray(req.body?.uids) ? req.body.uids : [];
    const entregas = await updateEntregasEstado(uids, req.body?.estado);
    res.json({ ok: true, entregas });
  } catch (err: any) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.patch('/api/moodle/entregas/:uid', async (req, res) => {
  try {
    const { uid } = req.params;
    const { estado, dificultad, horas_est, horas_reales, min_viable_min, titulo, deadline_utc } = req.body;
    const updated = await updateEntregaUserFields(uid, {
      estado,
      dificultad,
      horas_est,
      horas_reales,
      min_viable_min,
      titulo,
      deadline_utc,
    });
    if (!updated) {
      return res.status(404).json({ ok: false, error: 'Entrega no encontrada' });
    }
    res.json({ ok: true, entrega: updated });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/moodle/asignaturas', async (req, res) => {
  try {
    const asignaturas = await MoodleStore.getAsignaturas();
    res.json({ ok: true, asignaturas });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.put('/api/moodle/asignaturas/:codigo', async (req, res) => {
  try {
    const { codigo } = req.params;
    const { nombre, cuatrimestre, activa } = req.body;
    const updated = await MoodleStore.updateAsignatura(codigo, {
      nombre,
      cuatrimestre,
      activa,
    });
    res.json({ ok: true, asignatura: updated });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/moodle/cambios', async (req, res) => {
  try {
    const onlyUnseen = req.query.onlyUnseen === 'true';
    const cambios = await MoodleStore.getCambios(onlyUnseen);
    res.json({ ok: true, cambios });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/moodle/cambios/marcar-vistos', async (req, res) => {
  try {
    await MoodleStore.marcarCambiosVistos();
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/moodle/sync-log', async (req, res) => {
  try {
    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 20;
    const logs = await MoodleStore.getSyncLogs(limit);
    res.json({ ok: true, logs });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Helper to detect transient / retryable Gemini errors (503 High Demand, 429 Rate Limits, UNAVAILABLE)
function isRetryableGeminiError(error: any): boolean {
  if (!error) return false;
  const status = error.status || error.code || error.error?.code || error.error?.status;
  const msg = (error.message || (typeof error === 'string' ? error : JSON.stringify(error))).toLowerCase();
  return (
    status === 503 ||
    status === 429 ||
    status === 'UNAVAILABLE' ||
    status === 'RESOURCE_EXHAUSTED' ||
    msg.includes('503') ||
    msg.includes('429') ||
    msg.includes('high demand') ||
    msg.includes('unavailable') ||
    msg.includes('rate limit') ||
    msg.includes('spikes in demand') ||
    msg.includes('please try again later') ||
    msg.includes('overloaded')
  );
}

// Executes an async Gemini operation with automatic retry on transient errors and multi-model failover.
// totalBudgetMs caps the whole cascade so the request ends (and the caller falls back) before the
// serverless function or the phone gives up waiting.
const MIN_ATTEMPT_MS = 1500;

async function executeWithGeminiFallback<T>(
  modelCandidates: string[],
  operation: (model: string) => Promise<T>,
  timeoutMs = 35000,
  totalBudgetMs = 25000
): Promise<{ result: T; modelUsed: string }> {
  let lastError: any = null;
  const deadline = Date.now() + totalBudgetMs;
  const remaining = () => deadline - Date.now();

  for (let mIdx = 0; mIdx < modelCandidates.length; mIdx++) {
    const model = modelCandidates[mIdx];
    const maxAttempts = 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (remaining() < MIN_ATTEMPT_MS) {
        throw lastError || new Error(`Presupuesto de ${totalBudgetMs}ms agotado antes de llamar a Gemini`);
      }
      const attemptTimeoutMs = Math.min(timeoutMs, remaining());
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Timeout de ${attemptTimeoutMs}ms para modelo ${model}`)),
            attemptTimeoutMs
          );
        });
        const result = await Promise.race([operation(model), timeoutPromise]);
        return { result, modelUsed: model };
      } catch (err: any) {
        lastError = err;
        const retryable = isRetryableGeminiError(err);
        const status = err?.status || err?.code || err?.error?.code;
        const msg = (err?.message || JSON.stringify(err)).toLowerCase();
        const isHighDemand =
          status === 503 ||
          msg.includes('503') ||
          msg.includes('high demand') ||
          msg.includes('spikes in demand') ||
          msg.includes('unavailable');

        // If the model is experiencing high demand (503), retry once or failover
        if (isHighDemand) {
          console.info(`[Gemini Failover] Modelo ${model} intento ${attempt}/${maxAttempts} experimenta alta demanda temporal (503).`);
          if (attempt < maxAttempts && remaining() > 600 + MIN_ATTEMPT_MS) {
            await new Promise((resolve) => setTimeout(resolve, 600));
            continue;
          }
          break;
        }

        console.info(
          `[Gemini Call] Modelo ${model} intento ${attempt}/${maxAttempts} no respondió (retryable=${retryable}):`,
          err?.message || 'Error transitorio'
        );

        if (retryable && attempt < maxAttempts && remaining() > 800 + MIN_ATTEMPT_MS) {
          // Exponential backoff with random jitter: 400ms - 800ms
          const backoffMs = 400 + Math.floor(Math.random() * 400);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }

        // Move to next candidate model if exhausted attempts on this model
        break;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }

  throw lastError;
}

// Helper to normalize any time string (e.g. "19.30", "19:30", "7:30pm") into HH:mm format
function normalizeTimeString(raw: string | undefined, defaultTime = '12:00'): string {
  if (!raw) return defaultTime;
  const clean = raw.trim().replace('.', ':');
  const m = clean.match(/(\d{1,2}):(\d{2})/);
  if (m) {
    return `${m[1].padStart(2, '0')}:${m[2]}`;
  }
  const mSingle = clean.match(/^(\d{1,2})$/);
  if (mSingle) {
    return `${mSingle[1].padStart(2, '0')}:00`;
  }
  return defaultTime;
}

function getTodayInfo(): {
  dateStr: string;
  dayName: string;
  todayStr: string;
  year: number;
  monthIndex: number;
  dayOfMonth: number;
  dayOfWeek: number;
} {
  // Netlify runs in UTC: "today" must be the Madrid date, also between 00:00 and 02:00
  const dateStr = madridLocal(new Date()).slice(0, 10);
  const [y, m, d] = dateStr.split('-').map(Number);
  const dayOfWeek = new Date(`${dateStr}T12:00:00Z`).getUTCDay();
  const dayName = SPANISH_DAY_NAMES[dayOfWeek];
  return {
    dateStr,
    dayName,
    todayStr: `${dateStr} (${dayName})`,
    year: y,
    monthIndex: m - 1,
    dayOfMonth: d,
    dayOfWeek,
  };
}

// Helper to normalize any date string into YYYY-MM-DD
function normalizeDateString(rawDate: string | undefined, defaultDate?: string): string {
  const fallback = defaultDate || getTodayInfo().dateStr;
  if (!rawDate) return fallback;
  const clean = rawDate.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
  const dmy = clean.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) {
    const day = dmy[1].padStart(2, '0');
    const month = dmy[2].padStart(2, '0');
    const year = dmy[3];
    return `${year}-${month}-${day}`;
  }
  const ymd = clean.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
  if (ymd) {
    return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
  }
  return fallback;
}

// Helper to compute end time given start time and duration
function computeEndTime(startTime: string, durationMinutes: number): string {
  const parts = startTime.split(':');
  const h = parseInt(parts[0], 10) || 0;
  const m = parseInt(parts[1], 10) || 0;
  const totalMins = h * 60 + m + durationMinutes;
  const endH = Math.floor(totalMins / 60) % 24;
  const endM = totalMins % 60;
  return `${endH.toString().padStart(2, '0')}:${endM.toString().padStart(2, '0')}`;
}

interface MonthTarget {
  year: number;
  monthIndex: number;
  shortName: string;
  fullName: string;
}

const SPANISH_MONTH_DICTIONARY: Record<string, { index: number; shortName: string; fullName: string }> = {
  enero: { index: 0, shortName: 'Ene', fullName: 'Enero' },
  febrero: { index: 1, shortName: 'Feb', fullName: 'Febrero' },
  marzo: { index: 2, shortName: 'Mar', fullName: 'Marzo' },
  abril: { index: 3, shortName: 'Abr', fullName: 'Abril' },
  mayo: { index: 4, shortName: 'May', fullName: 'Mayo' },
  junio: { index: 5, shortName: 'Jun', fullName: 'Junio' },
  julio: { index: 6, shortName: 'Jul', fullName: 'Julio' },
  agosto: { index: 7, shortName: 'Ago', fullName: 'Agosto' },
  septiembre: { index: 8, shortName: 'Sep', fullName: 'Septiembre' },
  setiembre: { index: 8, shortName: 'Sep', fullName: 'Septiembre' },
  octubre: { index: 9, shortName: 'Oct', fullName: 'Octubre' },
  noviembre: { index: 10, shortName: 'Nov', fullName: 'Noviembre' },
  diciembre: { index: 11, shortName: 'Dic', fullName: 'Diciembre' },
};

function extractTargetMonths(textLower: string, defaultYear?: number, defaultMonthIndex?: number): MonthTarget[] {
  const todayInfo = getTodayInfo();
  const baseYear = defaultYear ?? todayInfo.year;
  const baseMonthIndex = defaultMonthIndex ?? todayInfo.monthIndex;
  const mentioned = new Map<number, MonthTarget>();

  // Check explicit range: "de [mes1] a [mes2]" e.g. "de septiembre a diciembre"
  const rangeMatch = textLower.match(/de\s+([a-záéíóú]+)\s+a\s+([a-záéíóú]+)/i);
  if (
    rangeMatch &&
    SPANISH_MONTH_DICTIONARY[rangeMatch[1].toLowerCase()] &&
    SPANISH_MONTH_DICTIONARY[rangeMatch[2].toLowerCase()]
  ) {
    const startM = SPANISH_MONTH_DICTIONARY[rangeMatch[1].toLowerCase()].index;
    const endM = SPANISH_MONTH_DICTIONARY[rangeMatch[2].toLowerCase()].index;
    let cur = startM;
    while (true) {
      const info = Object.values(SPANISH_MONTH_DICTIONARY).find((m) => m.index === cur)!;
      mentioned.set(cur, {
        year: baseYear,
        monthIndex: cur,
        shortName: info.shortName,
        fullName: info.fullName,
      });
      if (cur === endM) break;
      cur = (cur + 1) % 12;
    }
  }

  // Check "hasta [mes]" e.g. "hasta diciembre", "hasta finales de octubre"
  const hastaMatch = textLower.match(/hasta\s+(?:finales\s+de\s+|mediados\s+de\s+|principios\s+de\s+|el\s+mes\s+de\s+)?([a-záéíóú]+)/i);
  if (hastaMatch && SPANISH_MONTH_DICTIONARY[hastaMatch[1].toLowerCase()]) {
    const endM = SPANISH_MONTH_DICTIONARY[hastaMatch[1].toLowerCase()].index;
    if (endM >= baseMonthIndex) {
      for (let m = baseMonthIndex; m <= endM; m++) {
        const info = Object.values(SPANISH_MONTH_DICTIONARY).find((item) => item.index === m)!;
        mentioned.set(m, {
          year: baseYear,
          monthIndex: m,
          shortName: info.shortName,
          fullName: info.fullName,
        });
      }
    }
  }

  // Check individual mentioned months e.g. "septiembre y octubre", "en octubre"
  for (const [name, meta] of Object.entries(SPANISH_MONTH_DICTIONARY)) {
    const regex = new RegExp(`\\b${name}\\b`, 'i');
    if (regex.test(textLower)) {
      if (!mentioned.has(meta.index)) {
        mentioned.set(meta.index, {
          year: baseYear,
          monthIndex: meta.index,
          shortName: meta.shortName,
          fullName: meta.fullName,
        });
      }
    }
  }

  if (mentioned.size > 0) {
    return Array.from(mentioned.values()).sort((a, b) => a.monthIndex - b.monthIndex);
  }

  // Default: current month
  const defInfo = Object.values(SPANISH_MONTH_DICTIONARY).find((m) => m.index === baseMonthIndex) || SPANISH_MONTH_DICTIONARY['septiembre'];
  return [
    {
      year: baseYear,
      monthIndex: baseMonthIndex,
      shortName: defInfo.shortName,
      fullName: defInfo.fullName,
    },
  ];
}

// Automatically expands daily routines or recurring tasks across all days of the target period (month/range)
function expandRecurrenceTasks(
  tasks: any[],
  input: string,
  todayInfo = getTodayInfo()
): any[] {
  if (!tasks || tasks.length === 0) return tasks;

  const textLower = (input || '').toLowerCase();
  const spanishDayNamesFull = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

  const dayMap: Record<string, number> = {
    domingo: 0,
    lunes: 1,
    martes: 2,
    miércoles: 3,
    miercoles: 3,
    jueves: 4,
    viernes: 5,
    sábado: 6,
    sabado: 6,
  };

  const isDaily = /(?:todos\s+los\s+d[ií]as|cada\s+d[ií]a|diariamente|a\s+diario|rutina\s+diaria|rutina\s+de\s+todos\s+los\s+d[ií]as|rutina\s+de\s+hidrataci[oó]n|todas\s+las\s+mañanas|todas\s+las\s+tardes|todas\s+las\s+noches)/i.test(textLower);
  const isWeekly = /(?:todas\s+las\s+semanas|cada\s+semana|semanalmente|plan\s+semanal|rutina\s+semanal|plan\s+de\s+comidas)/i.test(textLower);

  const uniqueDates = new Set(tasks.map((t) => t.date).filter(Boolean));

  // If already expanded across many dates (e.g. > 14 dates across multiple weeks), no need to expand again
  if (uniqueDates.size > 14) {
    return tasks;
  }

  // If not weekly and already has multiple distinct dates, return as is
  if (!isWeekly && uniqueDates.size > 1) {
    return tasks;
  }

  // Weekly plan expansion across the month:
  if (isWeekly) {
    const targetMonths = extractTargetMonths(textLower, todayInfo.year, todayInfo.monthIndex);
    const templatesByDOW = new Map<number, any[]>();

    for (const t of tasks) {
      let dow = (t as any).dayOfWeek;
      if (dow === undefined && t.date) {
        const [y, m, d] = t.date.split('-').map(Number);
        const dObj = new Date(Date.UTC(y, m - 1, d));
        dow = dObj.getUTCDay();
      }
      if (dow !== undefined) {
        if (!templatesByDOW.has(dow)) {
          templatesByDOW.set(dow, []);
        }
        templatesByDOW.get(dow)!.push(t);
      }
    }

    if (templatesByDOW.size > 0) {
      const expandedWeekly: any[] = [];
      for (const target of targetMonths) {
        const daysInMonth = new Date(Date.UTC(target.year, target.monthIndex + 1, 0)).getUTCDate();
        for (let day = 1; day <= daysInMonth; day++) {
          const d = new Date(Date.UTC(target.year, target.monthIndex, day));
          const dayDOW = d.getUTCDay();
          const dayName = spanishDayNamesFull[dayDOW];
          const monthNum = (target.monthIndex + 1).toString().padStart(2, '0');
          const dayNum = day.toString().padStart(2, '0');
          const dateStr = `${target.year}-${monthNum}-${dayNum}`;

          const dayTemplates = templatesByDOW.get(dayDOW) || [];
          dayTemplates.forEach((tmpl, tmplIdx) => {
            const timeClean = tmpl.time || '12:00';
            const endTimeClean = tmpl.endTime || computeEndTime(timeClean, tmpl.durationMinutes || 30);
            const deadlineLabel = `${dayName} ${day} ${target.shortName}, ${timeClean} - ${endTimeClean}`;

            expandedWeekly.push({
              ...tmpl,
              id: `task-recur-${dateStr}-${timeClean.replace(':', '')}-${tmplIdx}`,
              date: dateStr,
              time: timeClean,
              endTime: endTimeClean,
              extractedFields: {
                ...(tmpl.extractedFields || {}),
                deadlineLabel,
                detectedTag: tmpl.extractedFields?.detectedTag || tmpl.category,
              },
            });
          });
        }
      }
      if (expandedWeekly.length > 0) {
        return expandedWeekly;
      }
    }
  }

  // Check weekday range e.g. "de lunes a jueves", "de lunes a viernes"
  let weekdayRange: number[] | null = null;
  const dayRangeMatch = textLower.match(/de\s+([a-záéíóú]+)\s+a\s+([a-záéíóú]+)/i);
  if (
    dayRangeMatch &&
    dayMap[dayRangeMatch[1].toLowerCase()] !== undefined &&
    dayMap[dayRangeMatch[2].toLowerCase()] !== undefined
  ) {
    const sDay = dayMap[dayRangeMatch[1].toLowerCase()];
    const eDay = dayMap[dayRangeMatch[2].toLowerCase()];
    weekdayRange = [];
    let cur = sDay;
    while (true) {
      weekdayRange.push(cur);
      if (cur === eDay) break;
      cur = (cur + 1) % 7;
    }
  }

  // Check weekend / workdays
  const isWeekend = /(?:los\s+)?fines?\s+de\s+semana/i.test(textLower);
  const isWorkday = /(?:d[ií]as\s+laborables|entre\s+semana)/i.test(textLower);

  // Check specific days: e.g. "cada martes y jueves", "los lunes y miércoles", "todos los viernes"
  const specificDays = new Set<number>();
  const cadaDayRegex = /(?:cada|todos\s+los|los)\s+([a-záéíóú]+(?:\s*(?:,|y)\s*[a-záéíóú]+)*)/gi;
  let match: RegExpExecArray | null;
  while ((match = cadaDayRegex.exec(textLower)) !== null) {
    const matchedPart = match[1].toLowerCase();
    for (const [name, dNum] of Object.entries(dayMap)) {
      const regex = new RegExp(`\\b${name}s?\\b`, 'i');
      if (regex.test(matchedPart)) {
        specificDays.add(dNum);
      }
    }
  }

  // Determine eligible days of the week
  let eligibleDays: Set<number> | null = null;
  if (weekdayRange && weekdayRange.length > 0) {
    eligibleDays = new Set(weekdayRange);
  } else if (isWeekend) {
    eligibleDays = new Set([0, 6]);
  } else if (isWorkday) {
    eligibleDays = new Set([1, 2, 3, 4, 5]);
  } else if (specificDays.size > 0) {
    eligibleDays = specificDays;
  } else if (isDaily) {
    eligibleDays = new Set([0, 1, 2, 3, 4, 5, 6]);
  }

  // If no recurrence pattern was matched, return tasks as-is
  if (!eligibleDays) {
    return tasks;
  }

  // 2. Determine target months
  const targetMonths = extractTargetMonths(textLower, todayInfo.year, todayInfo.monthIndex);

  // 3. Determine start day within current month
  const isStartingFromToday = /(?:desde\s+hoy|a\s+partir\s+de\s+hoy|el\s+resto\s+del\s+mes|lo\s+que\s+queda\s+de\s+mes)/i.test(textLower);
  const isStartingFromTomorrow = /(?:desde\s+mañana|a\s+partir\s+de\s+mañana)/i.test(textLower);

  const expanded: any[] = [];

  for (const target of targetMonths) {
    const daysInMonth = new Date(Date.UTC(target.year, target.monthIndex + 1, 0)).getUTCDate();
    const isCurrentMonth = target.year === todayInfo.year && target.monthIndex === todayInfo.monthIndex;

    let startDay = 1;
    if (isCurrentMonth) {
      if (isStartingFromTomorrow) {
        startDay = Math.min(todayInfo.dayOfMonth + 1, daysInMonth);
      } else if (isStartingFromToday) {
        startDay = todayInfo.dayOfMonth;
      } else {
        startDay = 1;
      }
    }

    for (let day = startDay; day <= daysInMonth; day++) {
      const d = new Date(Date.UTC(target.year, target.monthIndex, day));
      const dayOfWeek = d.getUTCDay(); // 0 = Sunday, 1 = Monday, ...
      if (!eligibleDays.has(dayOfWeek)) continue;

      const monthNum = (target.monthIndex + 1).toString().padStart(2, '0');
      const dayNum = day.toString().padStart(2, '0');
      const dateStr = `${target.year}-${monthNum}-${dayNum}`;
      const dayName = spanishDayNamesFull[dayOfWeek];

      tasks.forEach((tmpl, tmplIdx) => {
        const timeClean = tmpl.time || '12:00';
        const endTimeClean = tmpl.endTime || computeEndTime(timeClean, tmpl.durationMinutes || 30);
        const deadlineLabel = `${dayName} ${day} ${target.shortName}, ${timeClean} - ${endTimeClean}`;

        expanded.push({
          ...tmpl,
          id: `task-recur-${dateStr}-${timeClean.replace(':', '')}-${tmplIdx}`,
          date: dateStr,
          time: timeClean,
          endTime: endTimeClean,
          extractedFields: {
            ...(tmpl.extractedFields || {}),
            deadlineLabel,
            detectedTag: tmpl.extractedFields?.detectedTag || tmpl.category,
          },
        });
      });
    }
  }

  return expanded.length > 0 ? expanded : tasks;
}

// Resilient heuristic parser in Spanish when Gemini API key is missing or offline
function fallbackParseSpanish(input: string, sourceType: 'voice' | 'text' | 'vision') {
  const textClean = input.trim();
  const textLower = textClean.toLowerCase();
  const tasks: any[] = [];

  const dayNames: { [key: string]: number } = {
    'lunes': 1,
    'martes': 2,
    'miércoles': 3,
    'miercoles': 3,
    'jueves': 4,
    'viernes': 5,
    'sábado': 6,
    'sabado': 6,
    'domingo': 0,
  };

  const spanishDayNamesByIndex = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

  // Check for time range pattern like "19.30-21.00", "19:30 a 21:00", "de 19.30 a 21.00"
  let extractedStartTime = '12:00';
  let extractedEndTime: string | undefined = undefined;
  let extractedDuration = 60;

  const timeRangeMatch = textLower.match(/(?:de\s+)?(\d{1,2})[.:](\d{2})\s*(?:-|a|hasta)\s*(\d{1,2})[.:](\d{2})/i);
  if (timeRangeMatch) {
    const sH = parseInt(timeRangeMatch[1], 10);
    const sM = parseInt(timeRangeMatch[2], 10);
    const eH = parseInt(timeRangeMatch[3], 10);
    const eM = parseInt(timeRangeMatch[4], 10);

    extractedStartTime = `${sH.toString().padStart(2, '0')}:${sM.toString().padStart(2, '0')}`;
    extractedEndTime = `${eH.toString().padStart(2, '0')}:${eM.toString().padStart(2, '0')}`;
    const diff = (eH * 60 + eM) - (sH * 60 + sM);
    extractedDuration = diff > 0 ? diff : 60;
  } else {
    // Single time match e.g. "a las 19.30", "a las 19:30", "10:00"
    const singleTimeMatch = textLower.match(/(?:a las|a la|alas)?\s*(\d{1,2})[.:](\d{2})\s*(h|horas|hrs|am|pm)?/);
    if (singleTimeMatch) {
      let hours = parseInt(singleTimeMatch[1], 10);
      const minutes = singleTimeMatch[2];
      const modifier = singleTimeMatch[3];
      if (modifier === 'pm' && hours < 12) hours += 12;
      if (modifier === 'am' && hours === 12) hours = 0;
      if (hours >= 0 && hours <= 23) {
        extractedStartTime = `${hours.toString().padStart(2, '0')}:${minutes}`;
      }
    }
    const durationMatch = textLower.match(/(\d+)\s*(?:hora|horas|h)/);
    if (durationMatch) {
      extractedDuration = parseInt(durationMatch[1], 10) * 60;
    } else if (textLower.includes('30 min') || textLower.includes('media hora')) {
      extractedDuration = 30;
    }
    extractedEndTime = computeEndTime(extractedStartTime, extractedDuration);
  }

  // Check for weekday range: e.g. "de lunes a jueves", "de lunes a viernes"
  let recurringDays: number[] = [];
  const dayRangeMatch = textLower.match(/de\s+([a-záéíóú]+)\s+a\s+([a-záéíóú]+)/i);
  if (dayRangeMatch && dayNames[dayRangeMatch[1]] !== undefined && dayNames[dayRangeMatch[2]] !== undefined) {
    const startDay = dayNames[dayRangeMatch[1]];
    const endDay = dayNames[dayRangeMatch[2]];
    let curr = startDay;
    while (true) {
      recurringDays.push(curr);
      if (curr === endDay) break;
      curr = (curr + 1) % 7;
    }
  }

  // Check if text starts with an overall topic/routine header, e.g. "Debo seguir esta rutina de hidratación todos los días: ..."
  let routineTheme = '';
  const headerMatch = textClean.match(/^([^:\n]+):\s*(.+)$/s);
  let contentToSplit = textClean;
  if (headerMatch && /(?:de\s+\d{1,2}|a\s+las\s+\d{1,2}|\d{1,2}[.:]\d{2})/i.test(headerMatch[2])) {
    const rawHeader = headerMatch[1].trim();
    contentToSplit = headerMatch[2];
    if (/hidrataci[oó]n|agua|beber/i.test(rawHeader)) {
      routineTheme = 'Hidratación';
    } else if (/estudio|clases|universidad/i.test(rawHeader)) {
      routineTheme = 'Estudio';
    } else if (/entrenamiento|gimnasio|ejercicio/i.test(rawHeader)) {
      routineTheme = 'Entrenamiento';
    }
  }

  // If recurring across days (e.g. "de lunes a jueves de 19:30 a 21:00")
  if (recurringDays.length > 0 && !textClean.includes(';') && !routineTheme) {
    let category = 'Sports/Karate';
    let detectedTag = 'Sports/Karate (Tag: Red)';
    let baseTitle = 'Entrenamiento de Karate';

    if (textLower.includes('karate')) {
      category = 'Sports/Karate';
      detectedTag = 'Sports/Karate (Tag: Red)';
      baseTitle = 'Entrenamiento de Karate';
    } else if (textLower.includes('matlab') || textLower.includes('clase') || textLower.includes('universidad') || textLower.includes('estudi')) {
      category = 'Academics';
      detectedTag = 'Académico (Tag: Blue)';
      baseTitle = 'Clase / Estudio';
    } else if (textLower.includes('trabaj') || textLower.includes('turno') || textLower.includes('bar')) {
      category = 'Work';
      detectedTag = 'Trabajo (Tag: Amber)';
      baseTitle = 'Turno de Trabajo';
    } else if (textLower.includes('gym') || textLower.includes('gimnasio') || textLower.includes('pesas') || textLower.includes('hipertrofia') || textLower.includes('entren')) {
      category = 'Sports/Karate';
      detectedTag = 'Sports/Karate (Tag: Red)';
      baseTitle = 'Entrenamiento Físico';
    } else {
      const cleanTitle = textClean
        .replace(/de\s+[a-záéíóú]+\s+a\s+[a-záéíóú]+/gi, '')
        .replace(/(?:de\s+)?\d{1,2}[.:]\d{2}\s*(?:a|-|hasta)\s*\d{1,2}[.:]\d{2}/gi, '')
        .replace(/(?:a las|a la)\s+\d{1,2}[.:]\d{2}/gi, '')
        .replace(/durante\s+(?:todo\s+)?(?:el\s+mes(?:\s+de\s+[a-z]+)?|[a-záéíóú]+(?:\s+y\s+[a-záéíóú]+)?)/gi, '')
        .replace(/\b(?:hasta|desde|durante|todo|todos|toda|todas)\s+(?:el\s+)?(?:mes\s+de\s+)?[a-záéíóú]+\b/gi, '')
        .trim();
      if (cleanTitle.length > 2) {
        baseTitle = cleanTitle.charAt(0).toUpperCase() + cleanTitle.slice(1);
      }
    }

    // Determine target months (e.g. "todo septiembre y octubre", "de septiembre a diciembre", etc.)
    const targetMonths = extractTargetMonths(textLower);

    for (const target of targetMonths) {
      const daysInMonth = new Date(Date.UTC(target.year, target.monthIndex + 1, 0)).getUTCDate();
      for (let day = 1; day <= daysInMonth; day++) {
        const d = new Date(Date.UTC(target.year, target.monthIndex, day));
        const dayOfWeek = d.getUTCDay();
        if (recurringDays.includes(dayOfWeek)) {
          const monthNum = (target.monthIndex + 1).toString().padStart(2, '0');
          const dayNum = day.toString().padStart(2, '0');
          const dateStr = `${target.year}-${monthNum}-${dayNum}`;
          const dayName = spanishDayNamesByIndex[dayOfWeek];
          const finalEndTime = extractedEndTime || computeEndTime(extractedStartTime, extractedDuration);
          const deadlineLabel = `${dayName} ${day} ${target.shortName}, ${extractedStartTime} - ${finalEndTime}`;

          tasks.push({
            id: `task-recur-${dateStr}-${tasks.length}`,
            title: baseTitle,
            category,
            date: dateStr,
            time: extractedStartTime,
            endTime: finalEndTime,
            durationMinutes: extractedDuration,
            priority: 'media',
            notes: `Sesión regular: ${extractedStartTime} a ${finalEndTime}`,
            sourceType,
            confidence: 0.98,
            extractedFields: {
              deadlineLabel,
              detectedTag,
            },
          });
        }
      }
    }

    if (tasks.length > 0) {
      return tasks;
    }
  }

  // Determine base dates relative to current live date
  const todayInfo = getTodayInfo();

  // Split multi-task compound sentences: ";", ".", "y además", "y finalmente", etc.
  const rawSegments = contentToSplit
    .split(/(?:;|\.|\by además\b|\by también\b|\by recuérdame\b|\by luego\b|\by tengo que\b|\by finalmente\b|\by por último\b|\by por ultimo\b)/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 3);

  const segmentsToProcess = rawSegments.length > 0 ? rawSegments : [textClean];

  // Current week's Monday-anchored dates (e.g. Monday Sep 14 to Sunday Sep 20 for Friday Sep 18)
  const baseCurrentDate = new Date(Date.UTC(todayInfo.year, todayInfo.monthIndex, todayInfo.dayOfMonth));
  const currentDOW = todayInfo.dayOfWeek; // 5 = Friday
  const diffToMonday = currentDOW === 0 ? -6 : 1 - currentDOW;
  const mondayDate = new Date(baseCurrentDate.getTime() + diffToMonday * 24 * 60 * 60 * 1000);

  const referenceWeekDates: Record<number, string> = {};
  for (let i = 0; i < 7; i++) {
    const d = new Date(mondayDate.getTime() + i * 24 * 60 * 60 * 1000);
    const y = d.getUTCFullYear();
    const m = (d.getUTCMonth() + 1).toString().padStart(2, '0');
    const day = d.getUTCDate().toString().padStart(2, '0');
    const dow = d.getUTCDay(); // 1=Mon, 2=Tue, ..., 6=Sat, 0=Sun
    referenceWeekDates[dow] = `${y}-${m}-${day}`;
  }

  let activeDayNum: number | null = null;
  let activeDayName = '';

  segmentsToProcess.forEach((segment, idx) => {
    const segLower = segment.toLowerCase();

    // Skip pure non-actionable introductory header (e.g. "Debo seguir este plan de comidas todas las semanas")
    const hasAnyTime = /(?:\d{1,2}[.:]\d{2}|a\s+las\s+\d{1,2}|de\s+\d{1,2})/i.test(segLower);
    if (!hasAnyTime && /^(?:debo seguir|plan de|rutina de|este plan|mi rutina)/i.test(segLower)) {
      return;
    }

    // Check if segment introduces or changes the active day of the week
    for (const [dName, dNum] of Object.entries(dayNames)) {
      const dRegex = new RegExp(`\\b(?:el\\s+)?${dName}\\b`, 'i');
      if (dRegex.test(segLower)) {
        activeDayNum = dNum;
        activeDayName = spanishDayNamesByIndex[dNum];
        break;
      }
    }

    // 1. Detect Category
    let category = 'Personal';
    let detectedTag = 'Personal';
    if (
      segLower.includes('matlab') ||
      segLower.includes('examen') ||
      segLower.includes('estudiar') ||
      segLower.includes('clase') ||
      segLower.includes('código') ||
      segLower.includes('codigo') ||
      segLower.includes('proyecto') ||
      segLower.includes('álgebra') ||
      segLower.includes('algebra') ||
      segLower.includes('universidad') ||
      segLower.includes('asignatura')
    ) {
      category = 'Academics';
      detectedTag = 'Académico (Tag: Blue)';
    } else if (
      segLower.includes('hipertrofia') ||
      segLower.includes('gym') ||
      segLower.includes('gimnasio') ||
      segLower.includes('karate') ||
      segLower.includes('kumite') ||
      segLower.includes('kata') ||
      segLower.includes('entren') ||
      segLower.includes('pesas') ||
      segLower.includes('fuerza') ||
      segLower.includes('correr')
    ) {
      category = 'Sports/Karate';
      detectedTag = 'Sports/Karate (Tag: Red)';
    } else if (
      segLower.includes('bar') ||
      segLower.includes('turno') ||
      segLower.includes('trabaj') ||
      segLower.includes('cliente') ||
      segLower.includes('reunión') ||
      segLower.includes('reunion') ||
      segLower.includes('oficina')
    ) {
      category = 'Work';
      detectedTag = 'Trabajo (Tag: Amber)';
    } else if (
      segLower.includes('médico') ||
      segLower.includes('medico') ||
      segLower.includes('doctor') ||
      segLower.includes('fisio') ||
      segLower.includes('salud') ||
      segLower.includes('hidratac') ||
      segLower.includes('agua') ||
      segLower.includes('beber') ||
      segLower.includes('tomaré') ||
      segLower.includes('tomare') ||
      segLower.includes('ml') ||
      segLower.includes('litro') ||
      segLower.includes('desayun') ||
      segLower.includes('cena') ||
      segLower.includes('merienda') ||
      segLower.includes('comida') ||
      segLower.includes('almuerzo') ||
      segLower.includes('comer') ||
      segLower.includes('batido') ||
      segLower.includes('proteína') ||
      segLower.includes('proteina') ||
      segLower.includes('avena') ||
      segLower.includes('plátano') ||
      segLower.includes('platano') ||
      segLower.includes('creatina') ||
      segLower.includes('arroz') ||
      segLower.includes('pollo') ||
      segLower.includes('carne') ||
      segLower.includes('pasta') ||
      segLower.includes('macarrones') ||
      segLower.includes('patata') ||
      segLower.includes('chocolate') ||
      segLower.includes('tortilla') ||
      segLower.includes('salmón') ||
      segLower.includes('salmon') ||
      segLower.includes('pescado') ||
      segLower.includes('huevo') ||
      segLower.includes('sándwich') ||
      segLower.includes('sandwich') ||
      segLower.includes('pan') ||
      segLower.includes('fruta') ||
      segLower.includes('manzana') ||
      routineTheme === 'Hidratación'
    ) {
      category = 'Health';
      detectedTag = 'Salud (Tag: Emerald)';
    }

    // 2. Extract Date dynamically (inheriting active weekday if set)
    let taskDate = todayInfo.dateStr;
    let deadlineLabel = `Hoy (${todayInfo.dayName})`;
    let dayOfWeekForTask = activeDayNum !== null ? activeDayNum : todayInfo.dayOfWeek;

    if (activeDayNum !== null) {
      taskDate = referenceWeekDates[activeDayNum] || todayInfo.dateStr;
      deadlineLabel = activeDayName;
    } else if (segLower.includes('hoy')) {
      taskDate = todayInfo.dateStr;
      deadlineLabel = `Hoy (${todayInfo.dayName})`;
      dayOfWeekForTask = todayInfo.dayOfWeek;
    } else if (segLower.includes('pasado mañana')) {
      taskDate = addDays(todayInfo.dateStr, 2);
      dayOfWeekForTask = new Date(`${taskDate}T12:00:00Z`).getUTCDay();
      deadlineLabel = SPANISH_DAY_NAMES[dayOfWeekForTask];
    } else if (segLower.includes('mañana')) {
      taskDate = addDays(todayInfo.dateStr, 1);
      dayOfWeekForTask = new Date(`${taskDate}T12:00:00Z`).getUTCDay();
      deadlineLabel = `Mañana (${SPANISH_DAY_NAMES[dayOfWeekForTask]})`;
    }

    // 3. Extract Time & Duration for this segment
    let taskTime = '12:00';
    let endTime: string | undefined = undefined;
    let durationMinutes = 30;

    const segTimeRange = segLower.match(/(?:de\s+)?(\d{1,2})[.:](\d{2})\s*(?:-|a|hasta)\s*(\d{1,2})[.:](\d{2})/i);
    if (segTimeRange) {
      const sH = parseInt(segTimeRange[1], 10);
      const sM = parseInt(segTimeRange[2], 10);
      const eH = parseInt(segTimeRange[3], 10);
      const eM = parseInt(segTimeRange[4], 10);
      taskTime = `${sH.toString().padStart(2, '0')}:${sM.toString().padStart(2, '0')}`;
      endTime = `${eH.toString().padStart(2, '0')}:${eM.toString().padStart(2, '0')}`;
      const diff = (eH * 60 + eM) - (sH * 60 + sM);
      durationMinutes = diff > 0 ? diff : 30;
    } else {
      const timeMatch = segLower.match(/(?:a las|a la|alas|de|a)?\s*(\d{1,2})[.:](\d{2})\s*(h|horas|hrs|am|pm)?/);
      if (timeMatch) {
        let hours = parseInt(timeMatch[1], 10);
        const minutes = timeMatch[2];
        const modifier = timeMatch[3];
        if (modifier === 'pm' && hours < 12) hours += 12;
        if (modifier === 'am' && hours === 12) hours = 0;
        if (hours >= 0 && hours <= 23) {
          taskTime = `${hours.toString().padStart(2, '0')}:${minutes}`;
        }
      } else {
        taskTime = extractedStartTime;
      }
      const durMatch = segLower.match(/(\d+)\s*(?:hora|horas|h)/);
      if (durMatch) {
        durationMinutes = parseInt(durMatch[1], 10) * 60;
      } else if (segLower.includes('30 min') || segLower.includes('media hora')) {
        durationMinutes = 30;
      } else {
        durationMinutes = 30;
      }
      endTime = computeEndTime(taskTime, durationMinutes);
    }

    if (!endTime) {
      endTime = computeEndTime(taskTime, durationMinutes);
    }

    deadlineLabel += `, ${taskTime} - ${endTime}`;

    // 4. Generate Clean Title
    let title = segment
      .replace(/^(?:debo seguir[^\n:;]+:?|rutina de[^\n:;]+:?|este plan[^\n:;]+:?)\s*/gi, '')
      .replace(/^(?:el\s+)?(?:lunes|martes|miércoles|miercoles|jueves|viernes|sábado|sabado|domingo)\s+/gi, '')
      .replace(/^(?:añadir|crear|programar|recuérdame|recuerdame|tengo que|tengo)\s+/gi, '')
      .replace(/\b(?:a las|a la|alas)\s+\d{1,2}[.:]\d{2}(?:\s*hrs?|\s*horas)?\b/gi, '')
      .replace(/\bde\s+\d{1,2}[.:]\d{2}\s*(?:-|a|hasta)\s*\d{1,2}[.:]\d{2}\b/gi, '')
      .replace(/\bde \d+ horas?\b/gi, '')
      .replace(/^(?:,\s*)+/, '')
      .trim();

    if (title.length < 3) {
      title = segment.length > 50 ? segment.slice(0, 48) + '...' : segment;
    } else {
      title = title.charAt(0).toUpperCase() + title.slice(1);
    }

    if (routineTheme && !title.toLowerCase().includes(routineTheme.toLowerCase())) {
      title = `${routineTheme}: ${title}`;
    }

    tasks.push({
      id: `task-fallback-${Date.now()}-${idx}`,
      title,
      category,
      date: taskDate,
      time: taskTime,
      endTime,
      durationMinutes,
      priority: segLower.includes('urgente') || segLower.includes('examen') || segLower.includes('doble') ? 'alta' : 'media',
      notes: `Registrado automáticamente: "${segment}"`,
      sourceType,
      confidence: 0.95,
      dayOfWeek: dayOfWeekForTask,
      extractedFields: {
        deadlineLabel,
        detectedTag,
      },
    });
  });

  return expandRecurrenceTasks(tasks, input, todayInfo);
}

// Audio-to-Text Transcription Endpoint using Gemini with multi-model failover
// Signed in only: every call spends paid AI credits
app.post('/api/transcribe-audio', async (req, res) => {
  const startTime = Date.now();
  const user = await requireUser(req, res);
  if (!user) return;
  try {
    const { audioBase64, mimeType = 'audio/webm' } = req.body;

    if (!audioBase64) {
      return res.status(400).json({ error: 'Se requiere el audio codificado en Base64' });
    }

    const cleanBase64 = audioBase64.replace(/^data:[^;]+;base64,/, '');
    if (!(await permiteIA(clienteServicio, user.id))) return res.status(429).json({ error: SIN_IA, fallback: true });
    const ai = getGeminiClient();

    if (ai) {
      const audioPart = {
        inlineData: {
          mimeType: mimeType || 'audio/webm',
          data: cleanBase64,
        },
      };

      // Model candidate cascade for transcription:
      const transcriptionModels = [
        'gemini-3.1-flash-lite',
        'gemini-3.6-flash',
        'gemini-3.8-flash',
        'gemini-flash-latest',
      ];

      try {
        const { result: response, modelUsed } = await executeWithGeminiFallback(
          transcriptionModels,
          async (model) => {
            const promptText =
              model === 'gemini-3.5-transcribe'
                ? 'Transcribe este audio en español palabra por palabra con máxima precisión ortográfica y puntuación. Devuelve estrictamente el texto transcrito sin introducciones, sin explicaciones ni notas adicionales.'
                : 'Transcribe con absoluta fidelidad este audio en español. Si el usuario menciona tareas, materias, fechas, horarios o notas, transcribe exactamente sus palabras con puntuación adecuada. Devuelve únicamente el texto transcrito.';

            return await ai.models.generateContent({
              model,
              contents: {
                parts: [audioPart, { text: promptText }],
              },
            });
          },
          15000,
          20000
        );

        const transcript = response.text?.trim() || '';
        return res.json({
          transcript: transcript || 'No se detectó voz clara en el audio proporcionado.',
          modelUsed,
          processingTimeMs: Date.now() - startTime,
        });
      } catch (geminiError: any) {
        console.warn('[transcribe-audio] Todos los modelos de Gemini reportaron error o alta demanda:', geminiError?.message || geminiError);
      }
    }

    // No model answered: say so instead of returning an invented sentence
    return res.status(503).json({
      error: 'No se pudo transcribir el audio',
      fallback: true,
      processingTimeMs: Date.now() - startTime,
    });
  } catch (error: any) {
    console.error('Error general en /api/transcribe-audio:', error);
    res.status(500).json({ error: 'Error al transcribir el audio', details: error.message });
  }
});

// Multimodal AI Parsing Endpoint with retry and multi-model cascade
// Signed in only: every call spends paid AI credits (guests use the local parser in the app)
app.post('/api/parse-multimodal', async (req, res) => {
  const startTime = Date.now();
  const user = await requireUser(req, res);
  if (!user) return;
  try {
    const { type, text, imageBase64, audioBase64, mimeType } = req.body;

    if (!type) {
      return res.status(400).json({ error: 'Se requiere el tipo de entrada (voice, vision o text)' });
    }

    // Over the daily limit, text still goes through the local parser below
    const ai = (await permiteIA(clienteServicio, user.id)) ? getGeminiClient() : null;
    const todayInfo = getTodayInfo();
    const todayStr = todayInfo.todayStr;
    // Monday..Sunday of the current Madrid week, for weekly plans
    const lunes = addDays(todayInfo.dateStr, -((todayInfo.dayOfWeek + 6) % 7));
    const semanaActual = [1, 2, 3, 4, 5, 6, 0].map((dow, i) => {
      const fecha = addDays(lunes, i);
      return `${SPANISH_DAY_NAMES[dow]}: '${fecha}'${fecha === todayInfo.dateStr ? ' (hoy)' : ''}`;
    });

    // If Gemini client is available, invoke with multi-model cascade:
    // gemini-3.8-flash -> gemini-flash-latest -> gemini-3.1-flash-lite
    if (ai) {
      try {
        const systemPrompt = `Eres un asistente de productividad y parsing de calendario multimodal en español de élite.
Hoy es ${todayStr}.
Tu labor es extraer eventos y tareas de datos no estructurados (transcripciones de notas de voz, imágenes de pizarras/horarios, o texto libre).
Para cada tarea extraída, clasifica rigurosamente en una de estas categorías:
- 'Academics' (para universidad, asignaturas, MATLAB, exámenes, código, clases)
- 'Sports/Karate' (para artes marciales, karate, sesiones de gimnasio, hipertrofia, pesas, torneos)
- 'Work' (para turnos de trabajo, bares, empleo, reuniones de negocio)
- 'Personal' (para ocio, comidas, trámites, compras)
- 'Health' (para médico, fisio, salud, hidratación, agua, nutrición, hábitos de bienestar, descanso)

REGLAS CRÍTICAS DE HORARIOS, RUTINAS Y RECURRENCIA:
1. DESGLOSE DE RUTINAS, HÁBITOS O HORARIOS CON MÚLTIPLES FRANJAS (ej. "rutina de hidratación", "mi rutina diaria", horarios con múltiples horas separadas por ';' o comas):
   - Si el texto describe una rutina o lista con múltiples franjas horarias (por ejemplo: "de 07:30 a 08:00 tomaré 400 ml...; de 09:00 a 13:00 beberé...; a las 17:30 tomaré..."):
   - DEBES GENERAR UNA TAREA INDEPENDIENTE PARA CADA FRANJA HORARIA O MOMENTO ESPECIFICADO. NUNCA las combines en una sola tarea.
   - Extrae para cada una:
     * 'title': Título claro, corto y muy descriptivo (ej. "Hidratación: 400 ml al despertar y desayunar", "Hidratación: 750 ml - 1L en universidad", "Hidratación: 300 ml con comida", "Hidratación: 400 ml clases y merienda", "Hidratación: 250 ml pre-entrenamiento", "Hidratación: 750 ml - 1L entrenamiento", "Hidratación: 300 - 400 ml con la cena").
     * 'category': 'Health' si es de hidratación/nutrición/salud, 'Academics' si es universidad/estudio, 'Sports/Karate' si es entrenamiento.
     * 'detectedTag': 'Salud (Tag: Emerald)', 'Académico (Tag: Blue)', 'Sports/Karate (Tag: Red)', etc.
     * 'time': hora de inicio en formato HH:mm 24 horas (ej. "07:30", "17:30").
     * 'endTime': hora de finalización en formato HH:mm 24 horas (ej. "08:00", "13:00"). Si solo se menciona una hora (ej. "a las 17:30 tomaré..."), calcula un fin razonable de 15 o 30 minutos (ej. "18:00" o "17:45").
     * 'durationMinutes': diferencia exacta en minutos entre inicio y fin.
     * 'date': Para la extracción de plantillas de rutinas diarias o periódicas ("todos los días", "diariamente", "rutina diaria"), asigna la fecha base de hoy (${todayInfo.dateStr}). El servidor expandirá automáticamente la rutina a todos los días del calendario según el rango solicitado (septiembre, octubre, etc.).

2. RANGOS HORARIOS GENERALES (ej. "19.30-21.00", "19:30 a 21:00", "de 19.30 a 21.00"):
   - 'time': hora de inicio en formato 'HH:mm' de 24 horas (ej. "19:30"). Si tiene punto como "19.30", normalízalo siempre a dos puntos "19:30".
   - 'endTime': hora de finalización en formato 'HH:mm' de 24 horas (ej. "21:00").
   - 'durationMinutes': diferencia exacta en minutos entre inicio y fin (ej. de 19:30 a 21:00 son 90 minutos).

3. RECURRENCIA, RANGOS DE DÍAS Y MESES SOLICITADOS:
   - Si el usuario indica un rango de días o recurrencia (ej. "de lunes a jueves de 19:30 a 21:00", "cada martes y jueves", "todos los viernes"):
     * COMPRUEBA SI EL USUARIO ESPECIFICA UNO O VARIOS MESES O UN RANGO TEMPORAL (ej. "durante todo septiembre y octubre", "en octubre y noviembre", "de septiembre a diciembre", "hasta finales de año", "las próximas semanas", "en octubre", etc.).
     * DEBES GENERAR UNA ENTRADA INDIVIDUAL PARA CADA DÍA QUE CUMPLA EL CRITERIO EN TODOS LOS MESES O RANGOS SOLICITADOS.
       - Por ejemplo, si el usuario dice: "Entrenamiento de karate de lunes a jueves de 19:30 a 21:00 durante todo septiembre y octubre", DEBES generar un evento para cada lunes, martes, miércoles y jueves de septiembre de ${todayInfo.year} ('${todayInfo.year}-09-XX') Y ADEMÁS un evento para cada lunes, martes, miércoles y jueves de octubre de ${todayInfo.year} ('${todayInfo.year}-10-XX').
       - Si el usuario dice "hasta diciembre", genera los eventos para cada uno de los meses desde el actual hasta diciembre de ${todayInfo.year}.
       - Si el usuario solo menciona un mes (ej. "en octubre"), genera los eventos para ese mes solicitado ('${todayInfo.year}-10-XX').
       - Si el usuario NO menciona ningún mes ni periodo explícito, asume por defecto el mes en curso (${todayInfo.todayStr}).
     * Cada fecha en 'date' DEBE tener el formato ISO exacto 'YYYY-MM-DD' (ej. "${todayInfo.dateStr}", "${todayInfo.year}-10-01").
     * 'deadlineLabel' debe describir el día y horario legible con su mes correcto (ej. "Jueves 1 Oct, 19:30 - 21:00", "Lunes 19 Oct, 19:30 - 21:00").
     * 'detectedTag': ej. "Sports/Karate (Tag: Red)" o "Académico (Tag: Blue)".

4. PLANES SEMANALES RECURRENTES O MENÚS SEMANALES (ej. "plan de comidas todas las semanas", "todas las semanas", "menú semanal", planes con "El lunes... El martes... El miércoles..."):
   - Si el usuario define un plan o menú semanal con actividades para diferentes días de la semana:
     * DEBES EXTRAER ABSOLUTAMENTE TODAS LAS ACTIVIDADES DE LOS 7 DÍAS DE LA SEMANA (Lunes, Martes, Miércoles, Jueves, Viernes, Sábado y Domingo). NUNCA omitas ningún día de la semana.
     * Asigna cada día a su fecha de la semana actual (de lunes a domingo):
${semanaActual.map((s) => `       - ${s}`).join('\n')}
     * Clasifica comidas, nutrición, dietas, desayunos, almuerzos, meriendas o cenas en la categoría 'Health' con 'Salud (Tag: Emerald)'.
     * 'durationMinutes': asigna 30 minutos si solo se menciona la hora de inicio (ej. '08:30' -> endTime: '09:00').
     * El servidor se encargará de replicar automáticamente el plan semanal a todas las semanas del mes o periodo solicitado.

5. Devuelve estrictamente un array JSON con las tareas encontradas.`;

        let contents: any[] = [];
        let systemPromptToUse = systemPrompt;

        if (type === 'vision' && imageBase64) {
          // Detect MIME type from base64 data URL header if present
          let detectedMime = mimeType || 'image/jpeg';
          const mimeMatch = String(imageBase64).match(/^data:([^;]+);base64,/);
          if (mimeMatch && mimeMatch[1]) {
            detectedMime = mimeMatch[1];
          }
          const cleanBase64 = String(imageBase64).replace(/^data:[^;]+;base64,/, '');

          contents = [
            {
              inlineData: {
                data: cleanBase64,
                mimeType: detectedMime,
              },
            },
            `Esta imagen es una captura de pantalla o foto de un calendario (Google Calendar, Apple Calendar, Outlook, planificador semanal, agenda diaria, syllabus o matriz de horarios).
Analiza detalladamente toda la imagen y extrae absolutamente TODOS los eventos, bloques de actividades, citas o clases que aparecen en ella.

INSTRUCCIONES CLAVE DE EXTRACCIÓN DE CALENDARIO:
1. BLOQUES Y ACTIVIDADES:
   - Identifica cada bloque de color, tarjeta, franja de hora o fila de evento.
   - Extrae el título exacto de la actividad (ej. "Reunión de proyecto", "Clase de Matemáticas", "Gimnasio", "Dentista", "Almuerzo", "Karate").
2. FECHAS (formato YYYY-MM-DD):
   - Localiza las cabeceras de los días o columnas (ej. "LUN 15", "MAR 16", "MIÉ 17", "JUE 18", "VIE 19", "SÁB 20", "DOM 21", o nombres de meses como Septiembre, Octubre).
   - Asigna cada evento a su fecha correspondiente 'YYYY-MM-DD' (usando el año ${todayInfo.year} si no se especifica otro).
   - Si se muestran días de la semana sin número, asócialos a los días de la semana de hoy (${todayInfo.todayStr}).
   - Si no hay fecha visible, asígnalo a hoy: ${todayInfo.dateStr}.
3. HORAS (formato HH:mm 24 horas):
   - Extrae la hora de inicio ('time') y hora de fin ('endTime') basándote en la escala horaria vertical a la izquierda o en el texto del bloque.
   - 'durationMinutes': calcula los minutos entre inicio y fin (ej. 60 min, 90 min, 120 min).
4. CATEGORÍA:
   - 'Academics': universidad, clases, asignaturas, exámenes, estudio.
   - 'Sports/Karate': gimnasio, pesas, karate, deporte, entrenamiento, fitness.
   - 'Work': trabajo, oficina, reuniones, clientes, turnos.
   - 'Health': médico, dentista, fisioterapia, consultas.
   - 'Personal': ocio, comidas, compras, recados, personal.
5. NO OMITAS NINGÚN EVENTO: Extrae cada uno de los eventos legibles en el calendario.`
          ];

          systemPromptToUse = `Eres un asistente experto en reconocimiento óptico y extracción de datos de calendarios y agendas (Google Calendar, Outlook, Apple Calendar).
Hoy es ${todayStr}.
Devuelve un array JSON con todos los eventos encontrados en la imagen de calendario.`;
        } else if (type === 'voice' && audioBase64) {
          const cleanBase64 = audioBase64.replace(/^data:[^;]+;base64,/, '');
          contents = [
            {
              inlineData: {
                data: cleanBase64,
                mimeType: mimeType || 'audio/webm',
              },
            },
            `Escucha atentamente este audio en español y extrae de forma estructurada todas las tareas y eventos mencionados: ${text || ''}`,
          ];
        } else {
          contents = [
            `Analiza la siguiente entrada (${type}): "${text}". Extrae de forma estructurada todas las tareas y eventos mencionados.`
          ];
        }

        // Model candidate cascade: official production models first
        const parseModelCandidates = [
          'gemini-3.1-flash-lite',
          'gemini-3.6-flash',
          'gemini-3.8-flash',
          'gemini-flash-latest',
        ];

        const { result: response, modelUsed } = await executeWithGeminiFallback(
          parseModelCandidates,
          async (model) => {
            return await ai.models.generateContent({
              model,
              contents,
              config: {
                systemInstruction: systemPromptToUse,
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      title: { type: Type.STRING },
                      category: {
                        type: Type.STRING,
                        description: 'Academics | Sports/Karate | Work | Personal | Health',
                      },
                      date: { type: Type.STRING, description: 'YYYY-MM-DD' },
                      time: { type: Type.STRING, description: 'HH:mm hora de inicio (ej. 19:30)' },
                      endTime: { type: Type.STRING, description: 'HH:mm hora de finalización (ej. 21:00)' },
                      durationMinutes: { type: Type.INTEGER },
                      priority: { type: Type.STRING, description: 'alta | media | baja' },
                      notes: { type: Type.STRING },
                      deadlineLabel: { type: Type.STRING },
                      detectedTag: { type: Type.STRING },
                      confidence: { type: Type.NUMBER },
                    },
                    required: ['title', 'category', 'date', 'time', 'durationMinutes', 'priority'],
                  },
                },
              },
            });
          },
          // Images need more time; text answers late are worse than the local parser
          type === 'vision' ? 22000 : 9000,
          type === 'vision' ? 26000 : 12000
        );

        const rawText = response.text || '[]';
        const parsed = JSON.parse(rawText);

        const extractedTasks = parsed.map((item: any, idx: number) => {
          const rawTime = item.time || '12:00';
          let taskTime = normalizeTimeString(rawTime, '12:00');
          let endTime = item.endTime ? normalizeTimeString(item.endTime) : undefined;
          let durationMinutes = Number(item.durationMinutes) || 60;

          // Check if time itself had a range e.g. "19.30-21.00"
          const rangeMatch = String(rawTime).match(/(\d{1,2})[.:](\d{2})\s*(?:-|a)\s*(\d{1,2})[.:](\d{2})/);
          if (rangeMatch) {
            taskTime = `${rangeMatch[1].padStart(2, '0')}:${rangeMatch[2]}`;
            endTime = `${rangeMatch[3].padStart(2, '0')}:${rangeMatch[4]}`;
            const sH = parseInt(rangeMatch[1], 10);
            const sM = parseInt(rangeMatch[2], 10);
            const eH = parseInt(rangeMatch[3], 10);
            const eM = parseInt(rangeMatch[4], 10);
            const diff = (eH * 60 + eM) - (sH * 60 + sM);
            if (diff > 0) durationMinutes = diff;
          } else if (!endTime && durationMinutes > 0) {
            endTime = computeEndTime(taskTime, durationMinutes);
          } else if (endTime && !item.durationMinutes) {
            const [sH, sM] = taskTime.split(':').map(Number);
            const [eH, eM] = endTime.split(':').map(Number);
            const diff = (eH * 60 + eM) - (sH * 60 + sM);
            if (diff > 0) durationMinutes = diff;
          }

          let deadlineLabel = item.deadlineLabel;
          if (!deadlineLabel || !deadlineLabel.includes('-')) {
            deadlineLabel = `${item.date} ${taskTime}${endTime ? ` - ${endTime}` : ''}`;
          }

          return {
            id: `ai-${Date.now()}-${idx}`,
            title: item.title,
            category: item.category || 'Academics',
            date: normalizeDateString(item.date, todayInfo.dateStr),
            time: taskTime,
            endTime: endTime || computeEndTime(taskTime, durationMinutes),
            durationMinutes,
            priority: item.priority || 'media',
            notes: item.notes || '',
            sourceType: type,
            confidence: item.confidence || 0.97,
            extractedFields: {
              deadlineLabel,
              detectedTag: item.detectedTag || item.category,
            },
          };
        });

        const finalTasks = expandRecurrenceTasks(extractedTasks, text || '', todayInfo);

        return res.json({
          sourceType: type,
          originalInput: text || 'Imagen escaneada',
          extractedTasks: finalTasks,
          modelUsed,
          processingTimeMs: Date.now() - startTime,
        });
      } catch (geminiError: any) {
        console.warn(
          '[parse-multimodal] Fallback a motor heurístico tras agotar modelos de Gemini:',
          geminiError?.message || geminiError
        );
      }
    }

    if (type === 'vision') {
      const hasKey = Boolean(
        process.env.GEMINI_API_KEY &&
        process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY' &&
        process.env.GEMINI_API_KEY.trim().length > 15
      );
      const errorMsg = hasKey
        ? 'No se pudieron detectar actividades legibles en la imagen. Asegúrate de que la captura de tu calendario sea nítida y muestra claramente los bloques con sus nombres y horarios.'
        : 'Para escanear fotos de calendarios con IA debes configurar tu GEMINI_API_KEY en Netlify (o en el archivo .env). Consíguela gratis en https://aistudio.google.com/app/apikey';

      return res.status(422).json({
        error: errorMsg,
        extractedTasks: [],
        sourceType: type,
      });
    }

    // Local heuristic engine for text/voice
    const heuristicTasks = fallbackParseSpanish(text || 'Horario escaneado', type);
    return res.json({
      sourceType: type,
      originalInput: text || 'Imagen escaneada',
      extractedTasks: heuristicTasks,
      modelUsed: 'gemini-multimodal-heuristic (local fallback)',
      processingTimeMs: Date.now() - startTime,
      fallback: true,
    });
  } catch (error: any) {
    console.error('Error in /api/parse-multimodal:', error);
    res.status(500).json({ error: 'Error procesando la entrada multimodal', details: error.message });
  }
});

// Catch-all guard for unmatched /api/* requests: prevents falling through to Vite index.html
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: `Ruta de API no encontrada: ${req.method} ${req.originalUrl}` });
});

// Express JSON error handler middleware (converts PayloadTooLarge or syntax errors into clean JSON, preventing HTML error pages)
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('Express request error:', err);
  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({
      error: 'El audio o archivo enviado es demasiado grande (límite 10 MB). Por favor, graba un audio más corto o sube un archivo menor.',
    });
  }
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ error: 'Cuerpo de la petición JSON inválido o malformado.' });
  }
  return res.status(err.status || 500).json({ error: err.message || 'Error interno en el servidor' });
});

// Vite middleware / static serving
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

// Only start the HTTP listener if not running in a serverless environment (Netlify Functions / AWS Lambda)
if (process.env.NETLIFY !== 'true' && !process.env.AWS_LAMBDA_FUNCTION_NAME) {
  startServer();
}

export default app;
