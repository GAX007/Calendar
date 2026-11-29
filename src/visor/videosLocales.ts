// Reference videos the user loads from their own phone, kept in IndexedDB so they play offline.
// Keyed by the exercise's visualId: the same video serves every routine that uses that animation.
// Nothing is uploaded: the file never leaves the device.

const DB = 'calendarasist-videos';
const STORE = 'videos';

export interface VideoLocal {
  blob: Blob;
  nombre: string;
  guardado: string; // ISO date
}

function abrir(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB no disponible'));
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function operar<T>(modo: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await abrir();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, modo);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function obtenerVideoLocal(id: string): Promise<VideoLocal | undefined> {
  try {
    return await operar<VideoLocal | undefined>('readonly', (s) => s.get(id));
  } catch {
    return undefined;
  }
}

export async function guardarVideoLocal(id: string, archivo: File): Promise<void> {
  // Ask the browser not to evict it under storage pressure (best effort, iOS may ignore it)
  try {
    await navigator.storage?.persist?.();
  } catch {
    /* not supported */
  }
  const video: VideoLocal = { blob: archivo, nombre: archivo.name, guardado: new Date().toISOString() };
  await operar('readwrite', (s) => s.put(video, id));
}

export async function borrarVideoLocal(id: string): Promise<void> {
  await operar('readwrite', (s) => s.delete(id));
}

export function esVideo(archivo: File): boolean {
  return archivo.type.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/i.test(archivo.name);
}
