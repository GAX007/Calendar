import React, { useEffect, useRef, useState } from 'react';
import { X, Pause, Play, Video, Gauge, Download, Box, Trash2 } from 'lucide-react';
import { EJERCICIOS_VISOR } from './ejercicios';
import { crearVisor, type EstadoVisor, type Visor } from './escena';
import { GuiaRespiracion } from '../components/GuiaRespiracion';
import { borrarVideoLocal, esVideo, guardarVideoLocal, obtenerVideoLocal } from './videosLocales';

interface Props {
  visualId: string;
  nombre: string;
  videoUrl: string;
  onClose: () => void;
  // Whole screen, no backdrop: the /visor page that the iOS app opens in a web view
  pantallaCompleta?: boolean;
}

// 3D viewer of an exercise (loaded on demand: Three.js only downloads when it opens)
const VisorEjercicio: React.FC<Props> = ({ visualId, nombre, videoUrl, onClose, pantallaCompleta = false }) => {
  const ejercicio = EJERCICIOS_VISOR[visualId];
  const lienzo = useRef<HTMLDivElement>(null);
  const visor = useRef<Visor | null>(null);
  const [estado, setEstado] = useState<EstadoVisor>({ etiqueta: '', fase: 0, enHold: false, progreso: 0 });
  const [pausa, setPausa] = useState(false);
  const [lento, setLento] = useState(false);
  const [error, setError] = useState(false);
  // Video saved on this phone (plays offline) and which of the two is on screen
  const [videoLocal, setVideoLocal] = useState<string | null>(null);
  const [verVideo, setVerVideo] = useState(false);
  const [avisoVideo, setAvisoVideo] = useState('');
  const selector = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let url: string | null = null;
    let vivo = true;
    obtenerVideoLocal(visualId).then((v) => {
      if (!vivo || !v) return;
      url = URL.createObjectURL(v.blob);
      setVideoLocal(url);
    });
    return () => {
      vivo = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [visualId]);

  const elegirVideo = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const archivo = e.target.files?.[0];
    e.target.value = '';
    if (!archivo) return;
    if (!esVideo(archivo)) {
      setAvisoVideo('Ese archivo no es un vídeo.');
      return;
    }
    try {
      await guardarVideoLocal(visualId, archivo);
      if (videoLocal) URL.revokeObjectURL(videoLocal);
      setVideoLocal(URL.createObjectURL(archivo));
      setVerVideo(true);
      setAvisoVideo('Vídeo guardado en este móvil. Se ve sin conexión.');
    } catch (err) {
      console.warn('No se pudo guardar el vídeo:', err);
      setAvisoVideo('No se pudo guardar: puede que no quede espacio en el móvil.');
    }
  };

  const quitarVideo = async () => {
    await borrarVideoLocal(visualId).catch(() => {});
    if (videoLocal) URL.revokeObjectURL(videoLocal);
    setVideoLocal(null);
    setVerVideo(false);
    setAvisoVideo('Vídeo borrado de este móvil.');
  };

  useEffect(() => {
    if (!lienzo.current || !ejercicio) return;
    try {
      visor.current = crearVisor(lienzo.current, ejercicio, setEstado);
    } catch (err) {
      console.warn('Visor 3D no disponible:', err);
      setError(true);
    }
    return () => {
      visor.current?.destruir();
      visor.current = null;
    };
  }, [ejercicio]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => visor.current?.setPausa(pausa || verVideo), [pausa, verVideo]);
  useEffect(() => visor.current?.setVelocidad(lento ? 0.35 : 1), [lento]);

  // Progress bar of the long isometric holds (neck 10 s, Pallof)
  const conProgreso = Boolean(ejercicio?.progreso && !estado.enHold && (ejercicio.keyframes[estado.fase]?.dur || 0) >= 5);

  return (
    <div className={`fixed inset-0 z-[60] flex items-end sm:items-center justify-center ${pantallaCompleta ? 'bg-[#0B1220]' : 'bg-ink/50'}`} onClick={pantallaCompleta ? undefined : onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Visor 3D: ${nombre}`}
        onClick={(e) => e.stopPropagation()}
        className={pantallaCompleta
          ? 'w-full h-[100dvh] bg-[#0B1220] text-white overflow-hidden flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]'
          : 'w-full sm:max-w-xl h-[88dvh] sm:h-[680px] bg-[#0B1220] text-white rounded-t-[24px] sm:rounded-[24px] overflow-hidden flex flex-col animate-subir'}
      >
        <header className="flex items-start justify-between gap-3 px-4 pt-4 pb-2">
          <div className="min-w-0 flex flex-col gap-0.5">
            <span className="text-[13px] text-white/55">Biomecánica · arrastra para girar</span>
            <h2 className="text-[17px] leading-[1.25] font-semibold">{nombre}</h2>
          </div>
          <button type="button" onClick={onClose} aria-label="Cerrar el visor" className="flex-none w-11 h-11 -mr-2 -mt-1 rounded-full flex items-center justify-center hover:bg-white/10">
            <X className="w-5 h-5" strokeWidth={1.75} />
          </button>
        </header>

        <div className="relative flex-1 min-h-0">
          <div ref={lienzo} className="absolute inset-0" />
          {(!ejercicio || error) && (
            <div className="absolute inset-0 flex items-center justify-center px-8 text-center text-white/70 text-sm">
              {error ? 'Este dispositivo no puede mostrar gráficos 3D.' : 'Este ejercicio aún no tiene animación.'} Abre el vídeo de YouTube o guarda el tuyo.
            </div>
          )}
          {verVideo && videoLocal && (
            <video key={videoLocal} src={videoLocal} controls loop playsInline autoPlay className="absolute inset-0 w-full h-full object-contain bg-black" />
          )}
          {ejercicio && !error && !verVideo && (
            <>
              <div className="absolute left-3 top-2 flex flex-col gap-1.5 pointer-events-none">
                <span className="self-start px-2.5 py-1 rounded-full bg-white/10 backdrop-blur text-[13px] font-medium">{estado.etiqueta || ' '}</span>
                {conProgreso && (
                  <div className="w-40 h-1.5 rounded-full bg-white/15 overflow-hidden">
                    <div className="h-full bg-[#00F5D4]" style={{ width: `${Math.round(estado.progreso * 100)}%` }} />
                  </div>
                )}
                {ejercicio.alerta && <span className="self-start max-w-[260px] px-2.5 py-1 rounded-lg bg-[#FF3B30]/20 text-[#FFB4AE] text-[12.5px] font-medium">{ejercicio.alerta}</span>}
              </div>
              <ul className="absolute right-3 top-2 flex flex-col gap-1 text-[12px] text-white/75 pointer-events-none" aria-label="Leyenda">
                <li className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-[#FF3B30]" /> Foco</li>
                {ejercicio.estabilizadores.length > 0 && <li className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-[#00F5D4]" /> Estabiliza</li>}
                <li className="flex items-center gap-1.5"><span className="w-2.5 h-[2px] bg-[#34C759]" /> Alineación</li>
                <li className="flex items-center gap-1.5"><span className="w-2.5 h-[2px] bg-[#FFD60A]" /> Fuerza</li>
              </ul>
              {ejercicio.respiracion && (
                <div className="absolute left-3 bottom-3 rounded-2xl bg-black/35 backdrop-blur px-3 py-2">
                  <GuiaRespiracion oscuro compacta />
                </div>
              )}
            </>
          )}
        </div>

        {avisoVideo && (
          <p role="status" className="px-4 pt-2 text-[12.5px] text-white/70">{avisoVideo}</p>
        )}
        <input ref={selector} type="file" accept="video/*" className="hidden" onChange={elegirVideo} />
        <footer className="flex items-center gap-1 px-3 py-3 border-t border-white/10">
          {ejercicio && !error && !verVideo && (
            <>
              <button type="button" onClick={() => setPausa((p) => !p)} aria-label={pausa ? 'Reanudar la animación' : 'Pausar la animación'} className="w-11 h-11 rounded-full flex items-center justify-center hover:bg-white/10">
                {pausa ? <Play className="w-5 h-5" strokeWidth={1.75} /> : <Pause className="w-5 h-5" strokeWidth={1.75} />}
              </button>
              <button type="button" onClick={() => setLento((l) => !l)} aria-pressed={lento} className={`h-11 px-3 rounded-full text-sm font-semibold flex items-center gap-2 ${lento ? 'bg-white/15' : 'hover:bg-white/10'}`}>
                <Gauge className="w-4 h-4" strokeWidth={1.75} /> Lento
              </button>
            </>
          )}
          {videoLocal ? (
            <>
              <button type="button" onClick={() => setVerVideo((v) => !v)} className="h-11 px-3 rounded-full text-sm font-semibold flex items-center gap-2 bg-white/15">
                {verVideo ? <Box className="w-4 h-4" strokeWidth={1.75} /> : <Video className="w-4 h-4" strokeWidth={1.75} />} {verVideo ? 'Animación' : 'Mi vídeo'}
              </button>
              {verVideo && (
                <button type="button" onClick={quitarVideo} aria-label="Borrar el vídeo de este móvil" className="w-11 h-11 rounded-full flex items-center justify-center hover:bg-white/10">
                  <Trash2 className="w-4 h-4" strokeWidth={1.75} />
                </button>
              )}
            </>
          ) : (
            <button type="button" onClick={() => selector.current?.click()} className="h-11 px-3 rounded-full text-sm font-semibold whitespace-nowrap flex items-center gap-2 hover:bg-white/10">
              <Download className="w-4 h-4" strokeWidth={1.75} /> Guardar vídeo
            </button>
          )}
          <span className="flex-1" />
          <a href={videoUrl} target="_blank" rel="noopener noreferrer" className="h-11 px-4 rounded-full bg-white text-ink text-sm font-semibold flex items-center gap-2 active:scale-95 transition">
            <Video className="w-4 h-4" strokeWidth={1.75} /> YouTube
          </a>
        </footer>
      </div>
    </div>
  );
};

export default VisorEjercicio;
