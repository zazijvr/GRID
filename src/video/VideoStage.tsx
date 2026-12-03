import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Maximize, Minimize, Pause, Play, SkipBack, SkipForward, TriangleAlert, Volume2, VolumeX } from 'lucide-react';
import { startDrag } from '../utils/drag';
import type { VideoStatus } from '../hooks/useAudioPlayer';

// Obrazovka videa (počítač) – jako „Teď hraje“ na telefonu: obraz přes celý panel, dole název, čas,
// posuvník a ovládání. Při přehrávání se ovládání (a kurzor) po chvíli bez pohybu myši schová.
// <video> je v DOM pořád (i schovaný) – přehrávač ho drží od startu aplikace.

export const VIDEO_WIDTH = 720; // px – panel videa vedle přehrávače (16 : 9 se vejde i na výšku okna)
const IDLE_MS = 2500;

interface VideoStageProps {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  /** Hraje (nebo je vybrané) video – jinak je panel schovaný */
  active: boolean;
  title: string | null;
  status: VideoStatus;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onSeek: (s: number) => void;
  onVolume: (v: number | ((prev: number) => number)) => void;
  fullscreen: boolean;
  onFullscreen: (on: boolean) => void;
  /** Na které straně je přehrávač (okraj panelu) */
  side: 'left' | 'right';
  /** Přesun okna za horní okraj panelu */
  onDragStart?: () => void;
}

const formatTime = (s: number) => {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(Math.floor(s % 60)).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};

export function VideoStage(p: VideoStageProps) {
  const [idle, setIdle] = useState(false);
  const [scrub, setScrub] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const timer = useRef(0);
  const lastVolume = useRef(p.volume || 1);
  if (p.volume > 0) lastVolume.current = p.volume;

  const wake = useCallback(() => {
    setIdle(false);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setIdle(true), IDLE_MS);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => { if (p.active) wake(); }, [p.active, p.isPlaying, wake]);

  const busy = p.status.state === 'loading' || p.status.state === 'converting';
  const error = p.status.state === 'error' ? p.status.message : null;
  // Pauza, načítání nebo chyba: ovládání zůstane vidět
  const hideUi = idle && p.isPlaying && !busy && !error && scrub === null;

  // ── Klávesy (jen když je video vidět): mezerník, F, Esc, ←/→ ±10 s, ↑/↓ hlasitost ──
  const keys = useRef(p);
  keys.current = p;
  useEffect(() => {
    if (!p.active) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const k = keys.current;
      if (e.key === ' ') k.onTogglePlay();
      else if (e.key === 'f' || e.key === 'F') k.onFullscreen(!k.fullscreen);
      else if (e.key === 'Escape' && k.fullscreen) k.onFullscreen(false);
      else if (e.key === 'ArrowRight' && k.duration > 0) k.onSeek(Math.min(k.duration - 0.5, k.currentTime + 10));
      else if (e.key === 'ArrowLeft') k.onSeek(Math.max(0, k.currentTime - 10));
      else if (e.key === 'ArrowUp') k.onVolume((v) => v + 0.05);
      else if (e.key === 'ArrowDown') k.onVolume((v) => v - 0.05);
      else return;
      e.preventDefault();
      wake();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [p.active, wake]);

  // Klik na obraz = pauza / přehrát, dvojklik = celá obrazovka (klik se při dvojkliku nepočítá dvakrát)
  const clickTimer = useRef(0);
  const onVideoClick = () => {
    clearTimeout(clickTimer.current);
    clickTimer.current = window.setTimeout(() => p.onTogglePlay(), 220);
  };
  const onVideoDouble = () => {
    clearTimeout(clickTimer.current);
    p.onFullscreen(!p.fullscreen);
  };

  const shown = scrub ?? p.currentTime;
  const pct = p.duration > 0 ? Math.min(100, (shown / p.duration) * 100) : 0;
  const btn = 'p-2 text-slate-200 hover:text-cyan-300 hover:drop-shadow-[0_0_8px_rgba(1,218,246,0.8)] transition-all';

  return (
    <div
      className={!p.active ? 'hidden' : p.fullscreen ? 'fixed inset-0 z-50 bg-black' : `relative shrink-0 h-full bg-black ${p.side === 'right' ? 'border-l' : 'border-r'} border-cyan-500/30`}
      style={p.active && !p.fullscreen ? { width: VIDEO_WIDTH } : undefined}
      onPointerMove={wake}
      onPointerDown={wake}
    >
      <video
        ref={p.videoRef}
        crossOrigin="anonymous"
        preload="auto"
        playsInline
        className={`absolute inset-0 w-full h-full object-contain ${hideUi ? 'cursor-none' : 'cursor-pointer'}`}
        onClick={onVideoClick}
        onDoubleClick={onVideoDouble}
      />

      {/* Načítání / převod */}
      {busy && !error && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 pointer-events-none">
          <Loader2 size={40} className="animate-spin text-cyan-400 drop-shadow-[0_0_10px_rgba(1,218,246,0.7)]" />
          {p.status.state === 'converting' && (
            <div className="text-xs uppercase tracking-[0.25em] text-cyan-200/80">Převádím video</div>
          )}
        </div>
      )}
      {error && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 px-10 text-center pointer-events-none">
          <TriangleAlert size={36} className="text-pink-400" />
          <div className="text-sm text-slate-200">{error}</div>
        </div>
      )}

      {/* Horní okraj: přesun okna (v panelu) a celá obrazovka */}
      <div
        className={`absolute top-0 inset-x-0 z-20 flex justify-end p-3 bg-gradient-to-b from-black/60 to-transparent transition-opacity duration-500 ${hideUi ? 'opacity-0 pointer-events-none' : 'opacity-100'} ${!p.fullscreen ? 'cursor-move' : ''}`}
        onPointerDown={(e) => {
          if (!p.fullscreen && e.button === 0 && e.target === e.currentTarget) p.onDragStart?.();
        }}
      >
        <button
          onClick={() => p.onFullscreen(!p.fullscreen)}
          title={p.fullscreen ? 'Ukončit celou obrazovku (F)' : 'Celá obrazovka (F)'}
          className="p-2.5 bg-slate-900/70 rounded-full border border-white/10 text-slate-200 hover:text-cyan-400 hover:border-cyan-400/50 hover:shadow-[0_0_15px_rgba(1,218,246,0.5)] transition-all"
        >
          {p.fullscreen ? <Minimize size={20} /> : <Maximize size={20} />}
        </button>
      </div>

      {/* Dole: název, čas, posuvník, ovládání */}
      <div className={`absolute bottom-0 inset-x-0 z-20 px-5 pb-4 pt-14 bg-gradient-to-t from-black/85 via-black/50 to-transparent transition-opacity duration-500 ${hideUi ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}>
        <div className={p.fullscreen ? 'max-w-5xl mx-auto' : ''}>
          <div className="flex items-end justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[10px] tracking-[0.4em] uppercase text-cyan-300/70">{p.isPlaying ? 'Video' : 'Video · pauza'}</div>
              <div className="truncate text-base md:text-lg font-bold tracking-wide text-white drop-shadow-[0_0_12px_rgba(1,218,246,0.6)]">{p.title ?? ''}</div>
            </div>
            <div className="shrink-0 font-mono text-xs text-slate-300/90 tabular-nums">
              {formatTime(shown)} / {formatTime(p.duration)}
            </div>
          </div>

          <div
            className="mt-2 relative py-2 -my-2 cursor-pointer group"
            style={{ touchAction: 'none' }}
            onPointerMove={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setHover(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
            }}
            onPointerLeave={() => setHover(null)}
            onPointerDown={(e) => {
              if (p.duration <= 0) return;
              const r = e.currentTarget.getBoundingClientRect();
              const at = (x: number) => Math.max(0, Math.min(1, (x - r.left) / r.width)) * p.duration;
              startDrag(e, (x) => setScrub(at(x)), (x, _y, cancelled) => {
                if (!cancelled) p.onSeek(at(x));
                setScrub(null);
              });
            }}
          >
            <div className="h-1.5 group-hover:h-2.5 rounded-full bg-white/15 overflow-hidden transition-all">
              <div className="h-full bg-gradient-to-r from-cyan-400 to-pink-500 shadow-[0_0_10px_rgba(228,37,165,0.8)]" style={{ width: `${pct}%` }} />
            </div>
            {hover !== null && p.duration > 0 && scrub === null && (
              <div
                className="absolute -top-7 -translate-x-1/2 px-1.5 py-0.5 rounded bg-black/80 border border-cyan-400/30 text-[10px] font-mono text-cyan-200 pointer-events-none"
                style={{ left: `${hover * 100}%` }}
              >
                {formatTime(hover * p.duration)}
              </div>
            )}
          </div>

          <div className="mt-3 flex items-center justify-between gap-4">
            <div className="w-36" />
            <div className="flex items-center gap-5">
              <button onClick={p.onPrev} title="Předchozí" className={btn}><SkipBack size={22} fill="currentColor" /></button>
              <button
                onClick={p.onTogglePlay}
                title="Přehrát / pauza (mezerník)"
                className="w-14 h-14 rounded-full border-2 border-cyan-400/60 bg-black/50 text-cyan-300 flex items-center justify-center hover:border-cyan-300 hover:shadow-[0_0_20px_rgba(1,218,246,0.6)] transition-all"
              >
                {p.isPlaying ? <Pause size={24} fill="currentColor" /> : <Play size={24} fill="currentColor" className="ml-1" />}
              </button>
              <button onClick={p.onNext} title="Další" className={btn}><SkipForward size={22} fill="currentColor" /></button>
            </div>
            <div className="w-36 flex items-center gap-2" onWheel={(e) => p.onVolume((v) => v + (e.deltaY < 0 ? 0.05 : -0.05))}>
              <button onClick={() => p.onVolume((v) => (v > 0 ? 0 : lastVolume.current))} title="Ztlumit" className="text-slate-200 hover:text-cyan-300 transition-colors">
                {p.volume === 0 ? <VolumeX size={18} /> : <Volume2 size={18} />}
              </button>
              <input
                type="range" min={0} max={1} step={0.01} value={p.volume}
                onChange={(e) => p.onVolume(Number(e.target.value))}
                aria-label="Hlasitost"
                className="flex-1 accent-cyan-400 cursor-pointer"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
