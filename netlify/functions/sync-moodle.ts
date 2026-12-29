import { syncMoodleDeliverables } from '../../src/services/moodleSyncService';
import { sincronizarConexiones } from '../../src/services/moodleConexion';

/**
 * Netlify Scheduled Function: ejecuta cada 2 horas (0 cada 2 horas)
 */
export const config = {
  schedule: '0 */2 * * *',
};

export const handler = async () => {
  console.log('[Scheduled] Ejecutando sincronización de Moodle (cada 2 horas)...');
  // Netlify stops scheduled functions at 30 s: the other accounts use what the first one leaves
  const empieza = Date.now();
  try {
    const result = await syncMoodleDeliverables();
    console.log('[Scheduled] Sincronización completada:', {
      ok: result.ok,
      nuevos: result.nuevos,
      actualizados: result.actualizados,
      borrados: result.borrados,
    });
    console.log('[Scheduled] Otras cuentas:', await sincronizarConexiones(empieza + 20000));
    return {
      statusCode: result.ok ? 200 : 500,
      body: JSON.stringify({
        message: result.ok ? 'Sincronización periódica completada con éxito' : 'No se pudo completar la sincronización periódica',
        result,
      }),
    };
  } catch (err: any) {
    console.error('[Scheduled] Error en sincronización periódica');
    return {
      statusCode: 500,
      body: JSON.stringify({
        ok: false,
        error: 'Fallo en la sincronización programada',
      }),
    };
  }
};
