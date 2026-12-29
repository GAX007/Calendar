import { sincronizarCuenta } from '../../src/services/moodleConexion';
import { cuentaMoodle, MOODLE_SIN_SESION } from '../../src/asistente/servidor/supabase';

/**
 * Netlify Function directa para el endpoint /sync-now y /api/moodle/sync-now
 * Devuelve siempre un JSON estructurado según las especificaciones de la Fase 1 / Paso 3.
 */
export const handler = async (event: { httpMethod?: string; headers?: Record<string, string> }) => {
  try {
    // Each account syncs its own Moodle
    const userId = await cuentaMoodle(event?.headers?.authorization || event?.headers?.Authorization);
    if (!userId) {
      return { statusCode: 401, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache, no-store, must-revalidate' }, body: JSON.stringify(MOODLE_SIN_SESION) };
    }
    const result = await sincronizarCuenta(userId);
    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      },
      body: JSON.stringify(result),
    };
  } catch (err: any) {
    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      },
      body: JSON.stringify({
        ok: false,
        error: err?.message || 'Error inesperado al sincronizar feed de Moodle',
        pasos: {
          url_configurada: Boolean(process.env.MOODLE_ICS_URL),
          descarga: { bytes: 0, empieza_por_vcalendar: false },
          eventos_parseados: 0,
          ocultos_por_grupo: 0,
          upsert: { nuevos: 0, actualizados: 0, errores: 1 },
        },
        nuevos: 0,
        actualizados: 0,
        borrados: 0,
        cambiosCount: 0,
        fecha: new Date().toISOString(),
      }),
    };
  }
};

