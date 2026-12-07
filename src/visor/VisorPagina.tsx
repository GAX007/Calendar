import React, { useEffect } from 'react';
import VisorEjercicio from './VisorEjercicio';

// /visor?id=back-squat&nombre=…&video=… : only the 3D viewer, full screen. The native iOS app (Gym → "Ver en 3D")
// opens it in a web view; closing tells the app through the "cerrarVisor" message handler.
const cerrar = () => {
  const nativo = (window as any).webkit?.messageHandlers?.cerrarVisor;
  if (nativo) nativo.postMessage(null);
  else if (window.history.length > 1) window.history.back();
  else window.location.href = '/';
};

const VisorPagina: React.FC = () => {
  const p = new URLSearchParams(window.location.search);
  const id = (p.get('id') || '').slice(0, 80);
  const nombre = (p.get('nombre') || 'Ejercicio').slice(0, 160);
  const video = p.get('video') || '';
  const videoUrl = /^https:\/\//.test(video) ? video : '';
  // Tells the app to hide its spinner (Three.js has downloaded and the scene is built)
  useEffect(() => { (window as any).webkit?.messageHandlers?.visorListo?.postMessage(null); }, []);
  return <VisorEjercicio visualId={id} nombre={nombre} videoUrl={videoUrl} onClose={cerrar} pantallaCompleta />;
};

export default VisorPagina;
