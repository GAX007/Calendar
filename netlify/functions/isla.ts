import { ejecutarIsla } from '../../src/asistente/servidor/isla';

/**
 * Netlify Scheduled Function: plan en la isla dinámica, cada minuto.
 * Gris cada media hora, verde 10 min antes y fija desde 5 min antes (src/asistente/islaLogica.ts).
 */
export const config = {
  schedule: '* * * * *',
};

export const handler = async () => {
  const informe = await ejecutarIsla();
  if (informe.hechas.length || informe.errores.length) console.log('[Isla]', JSON.stringify(informe));
  return { statusCode: informe.errores.length ? 500 : 200, body: JSON.stringify(informe) };
};
