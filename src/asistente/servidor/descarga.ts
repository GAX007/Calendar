// Downloads a calendar from an address a user typed. The server makes the request, so every hop has to be a public
// https address, also after resolving its name: nobody can use it to reach local or private machines.
import dns from 'dns';
import https from 'https';
import { direccionPrivada, normalizarUrlCalendario } from '../../utils/urlCalendario';

const MAX_BYTES = 8 * 1024 * 1024;

function soloPublicas(host: string, opciones: any, cb: any): void {
  dns.lookup(host, opciones, (err: any, direccion: any, familia: any) => {
    if (err) return cb(err);
    const lista = Array.isArray(direccion) ? direccion.map((d: any) => d.address) : [direccion];
    if (!lista.length || lista.some(direccionPrivada)) return cb(new Error('dirección no permitida'));
    cb(null, direccion, familia);
  });
}

export function descargarCalendario(direccion: string, saltos = 3): Promise<{ statusCode: number; body: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    const url = normalizarUrlCalendario(direccion);
    if (!url) return reject(new Error('url_invalida'));
    const req = https.get(url, { lookup: soloPublicas, timeout: 8000 }, res => {
      const estado = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(estado) && res.headers.location) {
        res.resume();
        if (saltos <= 0) return reject(new Error('demasiadas redirecciones'));
        let siguiente: string;
        try { siguiente = new URL(res.headers.location, url).toString(); } catch { return reject(new Error('redirección inválida')); }
        return resolve(descargarCalendario(siguiente, saltos - 1));
      }
      const partes: Buffer[] = [];
      let bytes = 0;
      res.on('data', (p: Buffer) => {
        bytes += p.length;
        if (bytes > MAX_BYTES) { req.destroy(new Error('El calendario supera el tamaño permitido')); return; }
        partes.push(p);
      });
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('La descarga del calendario se interrumpió')));
      res.on('end', () => resolve({ statusCode: estado, body: Buffer.concat(partes).toString('utf8'), bytes }));
    });
    req.on('timeout', () => req.destroy(new Error('Tiempo de espera agotado')));
    req.on('error', reject);
  });
}
