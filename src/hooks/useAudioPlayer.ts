import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { ensureAudioGraph, fadeOut, getAudioGraph, muteNow, restoreVolume, setGraphVolume, waitForDrain } from '../audio/audioGraph';
import {
  BUILTIN_PLAYLIST_NAME, BUILTIN_TRACKS, LEGACY_PLAYLIST_NAME, deleteBlobs, getBlob, loadPlaylist, loadSavedPlaylists, playableUrl, putBlobs, releaseUrl, saveOrder, trackMeta, usesDataUrl, writeSavedPlaylists,
  type SavedPlaylist, type TrackMeta,
} from '../audio/trackStore';
import { displayName, openVideo, preferStream, type MediaInfo, type VideoInput } from '../video/media';

export type Track = TrackMeta;
export type RepeatMode = 'none' | 'all' | 'one';
/** Soubor (zvuk – uloží se do aplikace) nebo video (jen cesta) */
export type MediaInput = File | VideoInput;
/** Stav videa pro obrazovku přehrávače */
export type VideoStatus = { state: 'idle' | 'loading' | 'converting' } | { state: 'error'; message: string };

/**
 * Video a ekvalizér: WebKitGTK (Linux) posílá zvuk do Web Audio ~1 s napřed před obrazem – s ekvalizérem
 * by zvuk zaostával za obrazem. Video na Linuxu proto hraje mimo ekvalizér (hlasitost přímo na prvku).
 * Chromium (Windows) zpoždění nemá → video jde přes ekvalizér jako hudba.
 */
const VIDEO_GRAPH = !usesDataUrl;

// Jen zvukové soubory (playlisty .m3u/.pls nejsou zvuk – přehrát je nejde)
const AUDIO_EXT = /\.(wav|mp3|flac|ogg|oga|opus|m4a|aac|wma|weba|webm)$/i;
const PLAYLIST_EXT = /\.(m3u8?|pls|xspf|cue)$/i;
const isAudioFile = (f: File) =>
  !PLAYLIST_EXT.test(f.name) && !/mpegurl|scpls|xspf/i.test(f.type) && (f.type.startsWith('audio/') || AUDIO_EXT.test(f.name));

const VOLUME_KEY = 'zvr-grid-volume';
/** Přibalené skladby už byly jednou přidané (uživatel je pak může smazat a nevrátí se) */
const BUILTIN_SEEDED_KEY = 'zvr-grid-builtin-seeded';
/** Telefon: hlasitost řídí jen systém (tlačítka, sluchátka) – aplikace hraje naplno, jinak by
 *  stažená hlasitost v aplikaci omezovala i systémovou (a dřív uložená nízká hodnota by zůstala). */
const SYSTEM_VOLUME = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const readVolume = () => {
  if (SYSTEM_VOLUME) return 1;
  try {
    const v = Number(localStorage.getItem(VOLUME_KEY));
    return Number.isFinite(v) && v > 0 && v <= 1 ? v : 1;
  } catch {
    return 1;
  }
};

/** Délka přechodu mezi skladbami (ztlumení před přepnutím) */
const FADE_MS = 55;

export function useAudioPlayer() {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /** Počítač: přehrávač videí (skladby s cestou); hudba dál hraje v audioRef */
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoStatus, setVideoStatus] = useState<VideoStatus>({ state: 'idle' });
  /** Aktuální video: adresy a jestli hraje převod (pak je pozice = offset + currentTime) */
  const streamRef = useRef<{ info: MediaInfo; path: string; offset: number; streaming: boolean } | null>(null);
  /** Uživatel chce, aby hrálo (po přepnutí na převod se má přehrávání obnovit) */
  const wantPlayRef = useRef(false);

  const [tracks, setTracks] = useState<Track[]>([]);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('none');
  const [shuffle, setShuffle] = useState(false);
  const [volume, setVolumeState] = useState(readVolume);
  const [isLoaded, setIsLoaded] = useState(false);
  const [savedPlaylists, setSavedPlaylists] = useState<SavedPlaylist[]>([]);
  /** Název uloženého playlistu, ze kterého je aktuální fronta (null = neuložený výběr) */
  const [currentPlaylistName, setCurrentPlaylistName] = useState<string | null>(null);
  const savedRef = useRef<SavedPlaylist[]>([]);
  /** Uložené playlisty už jsou načtené – do té doby se soubory skladeb nemažou (mohl by je používat) */
  const savedLoadedRef = useRef(false);

  // Aktuální hodnoty pro posluchače událostí (bez opakované registrace)
  const tracksRef = useRef<Track[]>([]);
  const currentIndexRef = useRef(-1);
  const repeatModeRef = useRef<RepeatMode>('none');
  const shuffleRef = useRef(false);
  const previousVolumeRef = useRef(volume || 1);
  /** Soubory přidané v tomto spuštění – hrají i kdyby se je nepodařilo uložit (plné úložiště) */
  const sessionFiles = useRef(new Map<string, Blob>());
  /** Číslo posledního požadavku na načtení – starší (rychlé přeskakování) se zahodí */
  const loadToken = useRef(0);
  /** O kolik je currentTime napřed před slyšeným zvukem (s) – WebKitGTK dekóduje ~1 s dopředu.
   *  Měří se při každé pauze (jak dlouho ještě teče zvuk); jinde (Windows) vyjde ~0. */
  const lagRef = useRef(0);
  /** Pozice v okamžiku pauzy – při pokračování se vrátí o lagRef (ztlumené zbytky nikdo neslyšel) */
  const pausedAtRef = useRef<number | null>(null);
  /** Připravené data: URL (aktuální a následující skladba) – přepnutí bez čekání na převod */
  const urlCache = useRef(new Map<string, Promise<string>>());
  /** Pauza při přepínání skladby – posluchač 'pause' ji nemá brát jako zastavení přehrávání */
  const switchPauseRef = useRef(false);

  useEffect(() => { repeatModeRef.current = repeatMode; }, [repeatMode]);

  /** Prvek, který hraje danou skladbu (video, nebo hudba) */
  const elFor = useCallback((t: Track | undefined): HTMLMediaElement | null => (t?.path ? videoRef.current : audioRef.current), []);
  const activeEl = useCallback(() => elFor(tracksRef.current[currentIndexRef.current]), [elFor]);
  /** Zvukový graf prvku (video na Linuxu žádný – viz VIDEO_GRAPH) */
  const graphFor = useCallback((el: HTMLMediaElement, create: boolean) => {
    if (el === videoRef.current && !VIDEO_GRAPH) return null;
    return create ? ensureAudioGraph(el) : getAudioGraph(el);
  }, []);
  const streaming = (el: HTMLMediaElement | null) => !!el && el === videoRef.current && !!streamRef.current?.streaming;
  /** Pozice v souboru (převod začíná od offsetu) */
  const elTime = (el: HTMLMediaElement) => (streaming(el) ? streamRef.current!.offset : 0) + el.currentTime;

  /** Video: přepne na převod přes FFmpeg od dané sekundy (formát, který prohlížeč neumí, nebo přeskočení v převodu) */
  const startStream = useCallback((at: number) => {
    const v = videoRef.current;
    const s = streamRef.current;
    if (!v || !s) return;
    if (!s.info.streamUrl) {
      setVideoStatus({ state: 'error', message: 'Tenhle formát videa nejde přehrát. Pro převod je potřeba FFmpeg.' });
      setIsPlaying(false);
      return;
    }
    s.streaming = true;
    s.offset = Math.max(0, at);
    setVideoStatus({ state: 'converting' });
    v.src = `${s.info.streamUrl}?start=${s.offset.toFixed(3)}`;
    v.load();
    if (wantPlayRef.current) {
      graphFor(v, true);
      v.play().catch((e) => { if (e?.name !== 'AbortError') console.warn('Video se nepodařilo spustit', e); });
    }
  }, [graphFor]);
  useEffect(() => { shuffleRef.current = shuffle; }, [shuffle]);

  const commitTracks = useCallback((next: Track[]) => {
    tracksRef.current = next;
    setTracks(next);
  }, []);

  const commitIndex = useCallback((index: number) => {
    currentIndexRef.current = index;
    setCurrentIndex(index);
  }, []);

  // Playlist z minula + uložené playlisty. Poprvé (i po aktualizaci na verzi s přibalenými skladbami)
  // přibude uložený playlist „Zažij VR GRID“ a prázdná fronta dostane přibalené skladby.
  useEffect(() => {
    let seeded = true;
    try {
      seeded = localStorage.getItem(BUILTIN_SEEDED_KEY) === '1';
      localStorage.setItem(BUILTIN_SEEDED_KEY, '1'); // hned – dvojí spuštění efektu (StrictMode) nepřidá dvakrát
    } catch { /* bez úložiště nic nepřidávat */ }
    Promise.all([loadPlaylist(), loadSavedPlaylists()]).then(([saved, list]) => {
      // Přejmenování značky (ZažijVR → Zažij VR): přibalený playlist z dřívějška dostane nový název
      if (list.some((p) => p.name === LEGACY_PLAYLIST_NAME) && !list.some((p) => p.name.toLowerCase() === BUILTIN_PLAYLIST_NAME.toLowerCase())) {
        list = list.map((p) => (p.name === LEGACY_PLAYLIST_NAME ? { ...p, name: BUILTIN_PLAYLIST_NAME } : p));
        writeSavedPlaylists(list).catch((e) => console.warn('Playlist se nepodařilo uložit', e));
        setCurrentPlaylistName((n) => (n === LEGACY_PLAYLIST_NAME ? BUILTIN_PLAYLIST_NAME : n));
      }
      if (!seeded) {
        if (!list.some((p) => p.name.toLowerCase() === BUILTIN_PLAYLIST_NAME.toLowerCase())) {
          list = [...list, { id: crypto.randomUUID(), name: BUILTIN_PLAYLIST_NAME, tracks: BUILTIN_TRACKS.map((t) => ({ ...t })), updatedAt: Date.now() }];
          writeSavedPlaylists(list).catch((e) => console.warn('Playlist se nepodařilo uložit', e));
        }
        if (saved.length === 0) {
          saved = BUILTIN_TRACKS.map((t) => ({ ...t }));
          setCurrentPlaylistName(BUILTIN_PLAYLIST_NAME);
        }
      }
      savedLoadedRef.current = true;
      savedRef.current = list;
      setSavedPlaylists(list);
      if (saved.length > 0) commitTracks(saved);
      setIsLoaded(true);
    });
    try {
      const n = localStorage.getItem('zvr-grid-current-playlist');
      setCurrentPlaylistName(n === LEGACY_PLAYLIST_NAME ? BUILTIN_PLAYLIST_NAME : n);
    } catch { /* jen se nezapamatuje */ }
  }, [commitTracks]);

  useEffect(() => {
    try {
      if (currentPlaylistName) localStorage.setItem('zvr-grid-current-playlist', currentPlaylistName);
      else localStorage.removeItem('zvr-grid-current-playlist');
    } catch { /* jen se nezapamatuje */ }
  }, [currentPlaylistName]);

  /** Smaže soubory skladeb, které už nepoužívá fronta ani žádný uložený playlist */
  const releaseFiles = useCallback((candidateIds: string[], queue: Track[] = tracksRef.current) => {
    if (!savedLoadedRef.current) return; // radši nechat soubor navíc než smazat skladbu z uloženého playlistu
    const used = new Set(queue.map((t) => t.id));
    for (const p of savedRef.current) for (const t of p.tracks) used.add(t.id);
    const unused = candidateIds.filter((id) => !used.has(id));
    unused.forEach((id) => sessionFiles.current.delete(id));
    deleteBlobs(unused);
  }, []);

  // Ukládá se jen pořadí a názvy (soubory se uloží jednou při přidání)
  useEffect(() => {
    if (isLoaded) saveOrder(tracks);
  }, [tracks, isLoaded]);

  // Hlasitost: na začátku a po každé změně (gain grafu, dokud neexistuje element.volume)
  useEffect(() => {
    setGraphVolume(audioRef.current, volume);
    // Video bez grafu (Linux) – hlasitost přímo na prvku
    if (videoRef.current && !getAudioGraph(videoRef.current)) videoRef.current.volume = volume;
    try { localStorage.setItem(VOLUME_KEY, String(volume)); } catch { /* jen se nezapamatuje */ }
  }, [volume]);

  const stopAudio = useCallback(() => {
    loadToken.current++;
    wantPlayRef.current = false;
    for (const el of [audioRef.current, videoRef.current]) {
      if (!el) continue;
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
    streamRef.current = null;
    setVideoStatus({ state: 'idle' });
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
  }, []);

  /** data: URL skladby – z mezipaměti, nebo převodem souboru */
  const trackUrl = useCallback((id: string): Promise<string> => {
    const cache = urlCache.current;
    let p = cache.get(id);
    if (!p) {
      p = (async () => {
        const blob = sessionFiles.current.get(id) ?? (await getBlob(id));
        if (!blob) throw new Error('Soubor skladby chybí');
        return playableUrl(blob);
      })();
      p.catch(() => cache.delete(id));
      cache.set(id, p);
    }
    return p;
  }, []);

  /** Dopředu připraví následující skladbu; v paměti drží jen aktuální a příští (data: URL jsou velké) */
  const prefetchNext = useCallback((index: number) => {
    const list = tracksRef.current;
    const keep = new Set([list[index]?.id]);
    if (!shuffleRef.current && list.length > 1) {
      const next = index + 1 < list.length ? index + 1 : repeatModeRef.current === 'all' ? 0 : -1;
      if (next >= 0 && !list[next].path) {
        keep.add(list[next].id);
        // Až po rozběhnutí aktuální skladby – převod nesmí zdržet start
        setTimeout(() => { trackUrl(list[next].id).catch(() => {}); }, 1500);
      }
    }
    for (const [id, url] of urlCache.current) {
      if (!keep.has(id)) {
        releaseUrl(url);
        urlCache.current.delete(id);
      }
    }
  }, [trackUrl]);

  /** Načte skladbu a (volitelně) spustí. Bezpečné při rychlém přeskakování. */
  const loadAndPlay = useCallback(async (index: number, shouldPlay = true) => {
    const track = tracksRef.current[index];
    const el = elFor(track);
    if (!el || !track) return;
    const prevEl = activeEl();

    const token = ++loadToken.current;
    pausedAtRef.current = null;
    wantPlayRef.current = shouldPlay;
    commitIndex(index);
    setCurrentTime(0);
    setDuration(0);
    if (shouldPlay) setIsPlaying(true);

    const graph = graphFor(el, shouldPlay);

    // Hraje-li něco, nejdřív plynule ztlumit (bez lupnutí), pak teprve zastavit
    if (prevEl && !prevEl.paused) {
      const prevGraph = getAudioGraph(prevEl);
      if (prevGraph) {
        fadeOut(prevGraph);
        await new Promise((r) => setTimeout(r, FADE_MS));
        if (token !== loadToken.current) return;
      }
      if (prevEl === el) switchPauseRef.current = true;
    }
    prevEl?.pause();
    // Z videa na hudbu (nebo jiné video níž): video uvolnit – ukončí i převod
    if (prevEl && prevEl !== el && prevEl === videoRef.current) {
      prevEl.removeAttribute('src');
      prevEl.load();
    }
    if (prevEl && prevEl !== el) {
      const prevGraph = getAudioGraph(prevEl);
      if (prevGraph) restoreVolume(prevGraph); // ztlumený graf nesmí zůstat potichu pro příště
    }

    let url: string;
    if (track.path) {
      streamRef.current = null;
      setVideoStatus({ state: 'loading' });
      let info: MediaInfo;
      try {
        info = await openVideo(track.path);
      } catch (e) {
        if (token !== loadToken.current) return;
        console.warn(`Video „${track.name}“ nejde otevřít`, e);
        setVideoStatus({ state: 'error', message: typeof e === 'string' ? e : 'Video nejde otevřít' });
        setIsPlaying(false);
        return;
      }
      if (token !== loadToken.current) return;
      streamRef.current = { info, path: track.path, offset: 0, streaming: false };
      if (info.duration) setDuration(info.duration);
      if (preferStream(track.path, info, VIDEO_GRAPH)) {
        startStream(0);
        return;
      }
      url = info.url;
    } else {
      if (prevEl === videoRef.current) {
        streamRef.current = null;
        setVideoStatus({ state: 'idle' });
      }
      try {
        url = await trackUrl(track.id);
      } catch (e) {
        console.warn(`Skladbu „${track.name}“ nejde načíst`, e);
        if (token === loadToken.current) setIsPlaying(false);
        return;
      }
      if (token !== loadToken.current) return;
    }

    el.src = url;
    el.load();
    if (!track.path) prefetchNext(index);
    if (!shouldPlay) return;
    if (graph) restoreVolume(graph);
    el.play().catch((e) => {
      if (token !== loadToken.current) return;
      // Video: nepodporovaný formát řeší posluchač 'error' (přepne na převod)
      if (track.path && (e?.name === 'AbortError' || e?.name === 'NotSupportedError')) return;
      console.warn('Přehrání se nepodařilo', e);
      setIsPlaying(false);
    });
  }, [commitIndex, trackUrl, prefetchNext, elFor, activeEl, graphFor, startStream]);

  /** Index další skladby (shuffle / konec playlistu podle opakování); null = konec */
  const pickNext = useCallback((): number | null => {
    const list = tracksRef.current;
    const curr = currentIndexRef.current;
    if (list.length === 0) return null;
    if (shuffleRef.current && list.length > 1) {
      let next = curr;
      while (next === curr) next = Math.floor(Math.random() * list.length);
      return next;
    }
    if (curr + 1 < list.length) return curr + 1;
    return repeatModeRef.current === 'all' ? 0 : null;
  }, []);

  // Posluchače <audio> a <video> – jednou; události prvku, který zrovna nehraje, se nepočítají
  useEffect(() => {
    const elements = [audioRef.current, videoRef.current].filter((x): x is HTMLMediaElement => !!x);
    if (elements.length === 0) return;
    const isActive = (el: HTMLMediaElement) => el === activeEl();

    const syncDuration = (el: HTMLMediaElement) => {
      const s = el === videoRef.current ? streamRef.current : null;
      // Převod délku nezná (stream) – platí délka z FFmpeg
      if (s?.streaming || (s?.info.duration && !(Number.isFinite(el.duration) && el.duration > 0))) {
        if (s.info.duration) setDuration(s.info.duration);
        return;
      }
      if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
    };
    const cleanups: Array<() => void> = [];
    for (const el of elements) {
      const isVideo = el === videoRef.current;
      // GStreamer (Linux) hlásí u data: URL zpočátku délku Infinity – doplní se později
      // Zobrazuje se slyšená pozice (currentTime je o rezervu napřed)
      const onTimeUpdate = () => {
        if (!isActive(el)) return;
        setCurrentTime(Math.max(0, elTime(el) - (getAudioGraph(el) ? lagRef.current : 0)));
        syncDuration(el);
      };
      const onMeta = () => { if (isActive(el)) syncDuration(el); };
      const onEnded = async () => {
        if (!isActive(el)) return;
        // Konec hlásí přehrávač, když je v rezervě ještě ~1 s zvuku; přepnutí skladby by ji zahodilo
        // (každé skladbě by chyběl konec) – nejdřív nechat dohrát
        const graph = getAudioGraph(el);
        if (graph) {
          const token = loadToken.current;
          await waitForDrain(graph, 2500);
          if (token !== loadToken.current) return; // mezitím uživatel přepnul / spustil něco jiného
        }
        if (repeatModeRef.current === 'one') {
          if (streaming(el)) { startStream(0); return; }
          el.currentTime = 0;
          el.play().catch(() => setIsPlaying(false));
          return;
        }
        const next = pickNext();
        if (next === null) {
          setIsPlaying(false);
          wantPlayRef.current = false;
          if (streaming(el)) startStream(0);
          else el.currentTime = 0;
          return;
        }
        loadAndPlay(next, true);
      };

      // Pauza / přehrání zvenku (Android: hovor nebo jiná aplikace převezme zvuk, WebView přehrávání
      // zastaví) → srovnat tlačítko i oznámení. Konec skladby (ended) a přepínání skladeb řeší jinde.
      const onPause = () => {
        if (switchPauseRef.current) { switchPauseRef.current = false; return; } // přepnutí skladby, hraje dál
        if (!isActive(el) || el.ended) return;
        setIsPlaying(false);
      };
      const onPlay = () => { if (isActive(el)) setIsPlaying(true); };

      el.addEventListener('pause', onPause);
      el.addEventListener('play', onPlay);
      el.addEventListener('timeupdate', onTimeUpdate);
      el.addEventListener('loadedmetadata', onMeta);
      el.addEventListener('durationchange', onMeta);
      el.addEventListener('ended', onEnded);
      cleanups.push(() => {
        el.removeEventListener('pause', onPause);
        el.removeEventListener('play', onPlay);
        el.removeEventListener('timeupdate', onTimeUpdate);
        el.removeEventListener('loadedmetadata', onMeta);
        el.removeEventListener('durationchange', onMeta);
        el.removeEventListener('ended', onEnded);
      });

      if (isVideo) {
        // Soubor prohlížeč neumí → převod přes FFmpeg (od místa, kde se zaseklo)
        const onError = () => {
          const s = streamRef.current;
          if (!isActive(el) || !s || !el.getAttribute('src')) return;
          if (!s.streaming) {
            startStream(0);
            return;
          }
          setVideoStatus({ state: 'error', message: 'Video se nepodařilo převést' });
          setIsPlaying(false);
        };
        // Hraje jen zvuk (kodek obrazu chybí) → také převod
        const onData = () => {
          const s = streamRef.current;
          if (!isActive(el) || !s) return;
          if (!s.streaming && s.info.hasVideo && (el as HTMLVideoElement).videoWidth === 0 && s.info.streamUrl) {
            startStream(el.currentTime);
          }
        };
        const onPlaying = () => { if (isActive(el)) setVideoStatus({ state: 'idle' }); };
        const onCanPlay = () => {
          if (!isActive(el)) return;
          setVideoStatus((st) => (st.state === 'error' ? st : { state: 'idle' }));
        };
        el.addEventListener('error', onError);
        el.addEventListener('loadeddata', onData);
        el.addEventListener('playing', onPlaying);
        el.addEventListener('canplay', onCanPlay);
        cleanups.push(() => {
          el.removeEventListener('error', onError);
          el.removeEventListener('loadeddata', onData);
          el.removeEventListener('playing', onPlaying);
          el.removeEventListener('canplay', onCanPlay);
        });
      }
    }
    return () => cleanups.forEach((c) => c());
  // eslint-disable-next-line react-hooks/exhaustive-deps -- elTime/streaming čtou jen refy
  }, [loadAndPlay, pickNext, activeEl, startStream]);

  // ───────── Veřejné API ─────────

  /** Soubory → skladby; zvuk uloží (jednou) do IndexedDB, u videa jen cestu. Pořadí zůstane. */
  const importFiles = async (inputs: MediaInput[]): Promise<Track[]> => {
    const out: Track[] = [];
    const blobs: Array<{ id: string; blob: Blob }> = [];
    for (const input of inputs) {
      if (input instanceof File) {
        if (!isAudioFile(input)) continue;
        const id = crypto.randomUUID();
        sessionFiles.current.set(id, input);
        blobs.push({ id, blob: input });
        out.push({ id, name: displayName(input.name) });
      } else if (videoRef.current) {
        out.push({ id: crypto.randomUUID(), name: displayName(input.name), path: input.path });
      }
    }
    try {
      await putBlobs(blobs);
    } catch (e) {
      // Plné úložiště apod. – hrát půjdou, jen nebudou po restartu
      console.warn('Skladby se nepodařilo uložit pro příští spuštění', e);
    }
    return out;
  };

  /** Přidá soubory na konec playlistu (prázdný playlist nebo playNow rovnou spustí) */
  const addFiles = async (files: MediaInput[], playNow = false) => {
    const added = await importFiles(files);
    if (added.length === 0) return;
    const start = tracksRef.current.length;
    commitTracks([...tracksRef.current, ...added]);
    // playNow: hned pustit první přidanou (výběr videí) – jinak jen prázdný playlist
    if (start === 0 || playNow) loadAndPlay(start, true);
  };

  /** Nahradí celý playlist novými soubory (tlačítko „Otevřít“) */
  const openFiles = async (files: MediaInput[]) => {
    if (!files.some((f) => !(f instanceof File) ? !!videoRef.current : isAudioFile(f))) return;
    stopAudio();
    urlCache.current.forEach(releaseUrl);
    urlCache.current.clear();
    const oldIds = tracksRef.current.map((t) => t.id);
    const added = await importFiles(files);
    commitTracks(added);
    setCurrentPlaylistName(null);
    releaseFiles(oldIds, added); // staré soubory jen když nejsou v uloženém playlistu
    commitIndex(-1);
    if (added.length > 0) loadAndPlay(0, true);
  };

  const playTrack = (index: number) => loadAndPlay(index, true);

  const togglePlay = () => {
    const audio = activeEl();
    if (!audio || tracksRef.current.length === 0) return;

    if (currentIndexRef.current === -1 || !audio.currentSrc) {
      const start = currentIndexRef.current >= 0
        ? currentIndexRef.current
        : shuffleRef.current ? Math.floor(Math.random() * tracksRef.current.length) : 0;
      loadAndPlay(start, true);
      return;
    }
    if (audio.paused) {
      wantPlayRef.current = true;
      const graph = graphFor(audio, true);
      // Ztlumený zbytek rezervy se při pauze neslyšel → vrátit se o něj, ať nic nepřeskočí
      if (graph && !streaming(audio) && pausedAtRef.current !== null && Math.abs(audio.currentTime - pausedAtRef.current) < 0.05 && lagRef.current > 0.05) {
        audio.currentTime = Math.max(0, pausedAtRef.current - lagRef.current);
      }
      pausedAtRef.current = null;
      if (graph) restoreVolume(graph);
      audio.play().then(() => setIsPlaying(true)).catch((e) => console.warn('Přehrání se nepodařilo', e));
      setIsPlaying(true);
    } else {
      // Pauza okamžitě: ztlumit konec řetězce (rezerva by jinak ještě ~1 s hrála) a změřit rezervu
      wantPlayRef.current = false;
      const graph = getAudioGraph(audio);
      if (graph) muteNow(graph);
      pausedAtRef.current = audio.currentTime;
      audio.pause();
      setIsPlaying(false);
      if (graph) {
        waitForDrain(graph, 2500).then((ms) => {
          if (ms > 30 && ms < 2400) lagRef.current = ms / 1000;
        });
      }
    }
  };

  const nextTrack = () => {
    const next = pickNext();
    if (next !== null) {
      loadAndPlay(next, true);
      return;
    }
    // Konec playlistu bez opakování – zastavit na začátku skladby
    const audio = activeEl();
    wantPlayRef.current = false;
    if (audio) {
      audio.pause();
      if (streaming(audio)) startStream(0);
      else audio.currentTime = 0;
    }
    setIsPlaying(false);
  };

  const prevTrack = () => {
    const audio = activeEl();
    const list = tracksRef.current;
    const curr = currentIndexRef.current;
    if (!audio || list.length === 0) return;
    // Hraje-li skladba déle než 2 s, nejdřív zpět na její začátek
    if (elTime(audio) > 2 || (curr <= 0 && repeatModeRef.current !== 'all')) {
      seek(0);
      return;
    }
    loadAndPlay(curr <= 0 ? list.length - 1 : curr - 1, true);
  };

  function seek(seconds: number) {
    const audio = activeEl();
    if (!audio || !Number.isFinite(seconds)) return;
    pausedAtRef.current = null; // posun zahodí rezervu – při pokračování se už nevrací
    if (streaming(audio)) {
      wantPlayRef.current = !audio.paused;
      startStream(seconds); // převod nejde přetočit – nový od dané sekundy
    } else {
      audio.currentTime = seconds;
    }
    setCurrentTime(seconds);
  }

  const cycleRepeat = () => setRepeatMode((p) => (p === 'none' ? 'all' : p === 'all' ? 'one' : 'none'));
  const toggleShuffle = () => setShuffle((p) => !p);

  const removeTrack = (e: React.MouseEvent, index: number) => {
    e.stopPropagation();
    const list = tracksRef.current;
    const removed = list[index];
    if (!removed) return;

    const next = list.filter((_, i) => i !== index);
    const curr = currentIndexRef.current;
    // Prvek, který hraje odebíranou skladbu – zjistit před změnou seznamu, pak už activeEl()
    // ukazuje na skladbu, která se posune na její místo (video by jinak dál hrálo zvuk)
    const prevEl = index === curr ? activeEl() : null;
    const wasPlaying = !!prevEl && !prevEl.paused;
    commitTracks(next);
    releaseFiles([removed.id], next);

    if (index === curr) {
      if (next.length === 0) {
        stopAudio();
        commitIndex(-1);
      } else {
        const nextIndex = Math.min(index, next.length - 1);
        // Další skladba hraje v jiném prvku (video ↔ hudba) – ten původní zastavit a uvolnit tady
        if (prevEl && prevEl !== elFor(next[nextIndex])) {
          prevEl.pause();
          prevEl.removeAttribute('src');
          prevEl.load();
          if (prevEl === videoRef.current) {
            streamRef.current = null; // ukončí i převod přes FFmpeg
            setVideoStatus({ state: 'idle' });
          }
        }
        loadAndPlay(nextIndex, wasPlaying);
      }
    } else if (index < curr) {
      commitIndex(curr - 1);
    }
  };

  /** Hlasitost 0–1, nebo funkce z předchozí hodnoty (kolečko myši – víc událostí za sebou) */
  const setVolume = useCallback((val: number | ((prev: number) => number)) => {
    setVolumeState((prev) => {
      const v = Math.max(0, Math.min(1, Math.round((typeof val === 'function' ? val(prev) : val) * 100) / 100));
      if (v > 0) previousVolumeRef.current = v;
      return v;
    });
  }, []);

  const isMuted = volume === 0;
  const toggleMute = useCallback(() => {
    setVolume(isMuted ? previousVolumeRef.current || 1 : 0);
  }, [isMuted, setVolume]);

  const mediaRef = useMemo<React.RefObject<HTMLMediaElement | null>>(
    () => ({ get current() { return activeEl(); } }) as React.RefObject<HTMLMediaElement | null>,
    [activeEl],
  );

  // ───────── Uložené playlisty ─────────

  const persistSaved = (list: SavedPlaylist[]) => {
    savedRef.current = list;
    setSavedPlaylists(list);
    writeSavedPlaylists(list).catch((e) => console.warn('Playlisty se nepodařilo uložit', e));
  };

  /** Uloží aktuální frontu pod názvem; stejný název = aktualizace uloženého playlistu */
  const savePlaylistAs = (rawName: string) => {
    const name = rawName.trim().slice(0, 80);
    if (!name || tracksRef.current.length === 0) return;
    const tracks = tracksRef.current.map(trackMeta);
    const existing = savedRef.current.find((p) => p.name.toLowerCase() === name.toLowerCase());
    const old = existing?.tracks.map((t) => t.id) ?? [];
    const entry: SavedPlaylist = { id: existing?.id ?? crypto.randomUUID(), name, tracks, updatedAt: Date.now() };
    persistSaved([entry, ...savedRef.current.filter((p) => p !== existing)]);
    setCurrentPlaylistName(name);
    if (old.length) releaseFiles(old);
  };

  /** Načte uložený playlist do fronty a pustí první skladbu */
  const loadSavedPlaylist = (id: string) => {
    const p = savedRef.current.find((x) => x.id === id);
    if (!p || p.tracks.length === 0) return;
    const oldIds = tracksRef.current.map((t) => t.id);
    stopAudio();
    urlCache.current.forEach(releaseUrl);
    urlCache.current.clear();
    const next = p.tracks.map((t) => ({ ...t }));
    commitTracks(next);
    commitIndex(-1);
    setCurrentPlaylistName(p.name);
    releaseFiles(oldIds, next);
    loadAndPlay(0, true);
  };

  const deleteSavedPlaylist = (id: string) => {
    const p = savedRef.current.find((x) => x.id === id);
    if (!p) return;
    persistSaved(savedRef.current.filter((x) => x.id !== id));
    if (currentPlaylistName === p.name) setCurrentPlaylistName(null);
    releaseFiles(p.tracks.map((t) => t.id));
  };

  return {
    savedPlaylists,
    currentPlaylistName,
    savePlaylistAs,
    loadSavedPlaylist,
    deleteSavedPlaylist,
    tracks,
    currentTrack: tracks[currentIndex] ?? null,
    currentIndex,
    isPlaying,
    currentTime,
    duration,
    repeatMode,
    shuffle,
    addFiles,
    openFiles,
    removeTrack,
    playTrack,
    togglePlay,
    nextTrack,
    prevTrack,
    cycleRepeat,
    toggleShuffle,
    seek,
    volume,
    setVolume,
    isMuted,
    toggleMute,
    audioRef,
    videoRef,
    /** Prvek, který právě hraje skladbu ze seznamu (hudba, nebo video) */
    mediaRef,
    videoStatus,
    isLoaded,
  };
}
