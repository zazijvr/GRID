// Videa na počítači (Linux, Windows). Soubor videa se do aplikace nekopíruje – v playlistu je jen cesta
// a přehrává se přes lokální server v nativní části (src-tauri/src/media_server.rs):
//  - url        soubor tak, jak je (přehraje ho přímo prohlížeč v aplikaci),
//  - streamUrl  převod přes FFmpeg (formáty, které prohlížeč neumí) – přeskočení = nový převod od dané sekundy.

export interface MediaInfo {
  url: string;
  streamUrl: string | null;
  duration: number | null;
  hasVideo: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
}

/** Video k přidání do playlistu (cesta ze systému – výběr souborů, správce souborů, přetažení) */
export interface VideoInput {
  path: string;
  name: string;
}

export const VIDEO_EXT = ['mp4', 'm4v', 'mkv', 'webm', 'mov', 'avi', 'wmv', 'asf', 'flv', 'mpg', 'mpeg', 'm2ts', 'mts', 'ts', '3gp', 'ogv', 'vob', 'divx'];
const VIDEO_RE = new RegExp(`\\.(${VIDEO_EXT.join('|')})$`, 'i');

export const isVideoPath = (path: string) => VIDEO_RE.test(path);
const isTauri = () => !!window.__TAURI_INTERNALS__;
/** Videa jen v aplikaci na počítači (telefon je zatím nepřehrává) */
export const videoSupported = () => isTauri() && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;
export const videoInput = (path: string): VideoInput => ({ path, name: fileName(path) });
/** Název do playlistu: bez přípony */
export const displayName = (name: string) => name.replace(/\.[^/.]+$/, '');

const cache = new Map<string, Promise<MediaInfo>>();

export function openVideo(path: string): Promise<MediaInfo> {
  let p = cache.get(path);
  if (!p) {
    p = import('@tauri-apps/api/core').then(({ invoke }) => invoke<MediaInfo>('media_open', { path }));
    p.catch(() => cache.delete(path)); // soubor se může objevit znovu (připojený disk)
    cache.set(path, p);
  }
  return p;
}

/** Systémové okno pro výběr videí; zrušení = prázdný seznam */
export async function pickVideos(): Promise<VideoInput[]> {
  const { invoke } = await import('@tauri-apps/api/core');
  const paths = await invoke<string[]>('pick_videos');
  return paths.map(videoInput);
}

/**
 * Chromium (Windows WebView2) některé formáty určitě nepřehraje – rovnou převod, ať se nečeká na chybu.
 * WebKitGTK (Linux) přehrává přes GStreamer skoro vše – tam se nejdřív zkusí soubor přímo.
 */
const CHROMIUM_CONTAINERS = /\.(mp4|m4v|webm|mov|mkv|ogv)$/i;
const CHROMIUM_VIDEO = ['h264', 'vp8', 'vp9', 'av1', 'theora'];
const CHROMIUM_AUDIO = ['aac', 'mp3', 'opus', 'vorbis', 'flac'];
export function preferStream(path: string, info: MediaInfo, chromium: boolean): boolean {
  if (!chromium || !info.streamUrl) return false;
  if (!CHROMIUM_CONTAINERS.test(path)) return true;
  if (info.videoCodec && !CHROMIUM_VIDEO.includes(info.videoCodec)) return true;
  if (info.audioCodec && !CHROMIUM_AUDIO.includes(info.audioCodec) && !info.audioCodec.startsWith('pcm')) return true;
  return false;
}
