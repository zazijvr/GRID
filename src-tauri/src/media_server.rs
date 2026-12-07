// Videa na počítači. Videa se do aplikace nekopírují (bývají velká) – přehrávají se přímo ze souboru přes
// malý HTTP server jen na 127.0.0.1:
//   /<token>/f/<id>            soubor tak, jak je (s Range – přeskakování ve videu)
//   /<token>/s/<id>?start=<s>  převod přes FFmpeg do fragmentovaného MP4 (nebo WebM) od zadané sekundy –
//                              pro formáty, které prohlížeč v aplikaci sám neumí (AVI, WMV, H.265 na Windows…)
// - Token je náhodný a id dostanou jen soubory, které stránka otevřela (media_open) – jiný program na počítači
//   ani web v prohlížeči se k jiným souborům nedostane.
// - media_open přijme jen soubory s příponou videa.
// - FFmpeg: Windows přibalený vedle programu (ffmpeg.exe), Linux ze systému. Bez něj hrají jen formáty,
//   které umí systém (Linux: GStreamer, Windows: WebView2).

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

pub const VIDEO_EXT: &[&str] = &[
    "mp4", "m4v", "mkv", "webm", "mov", "avi", "wmv", "asf", "flv", "mpg", "mpeg", "m2ts", "mts", "ts", "3gp", "ogv", "vob", "divx", "3g2", "rm", "rmvb", "rv", "fli", "flc",
];

pub fn is_video(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| VIDEO_EXT.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    /// Soubor tak, jak je
    url: String,
    /// Převod přes FFmpeg (bez ?start=); None = FFmpeg není k dispozici
    stream_url: Option<String>,
    /// Délka v sekundách (z FFmpeg) – převáděný stream ji sám nezná
    duration: Option<f64>,
    /// Soubor má obraz (u převodu i přímého přehrání se tak pozná „hraje jen zvuk“)
    has_video: bool,
    video_codec: Option<String>,
    audio_codec: Option<String>,
}

struct Entry {
    path: PathBuf,
    info: Probe,
}

#[derive(Clone, Default)]
struct Probe {
    duration: Option<f64>,
    video: Option<String>,
    audio: Option<String>,
    /// H.264 s 10 bity apod. – prohlížeče ho nepřehrají, kopírovat nejde
    video_copyable: bool,
}

pub struct MediaServer {
    base: String,
    files: Mutex<HashMap<String, Entry>>,
    by_path: Mutex<HashMap<PathBuf, String>>,
    /// Běžící převod – nový (přeskočení, jiné video) ho ukončí
    current: Mutex<Option<Arc<Mutex<Child>>>>,
}

static SERVER: OnceLock<Option<Arc<MediaServer>>> = OnceLock::new();

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if getrandom::fill(&mut buf).is_err() {
        // Nouzově (nemělo by nastat): čas + číslo procesu
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        buf = format!("{t:x}{:x}", std::process::id()).into_bytes();
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn server() -> Result<Arc<MediaServer>, String> {
    SERVER
        .get_or_init(|| {
            let http = match Server::http("127.0.0.1:0") {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("GRID: server pro videa se nespustil: {e}");
                    return None;
                }
            };
            let port = http.server_addr().to_ip().map(|a| a.port()).unwrap_or(0);
            let token = random_hex(16);
            let me = Arc::new(MediaServer {
                base: format!("http://127.0.0.1:{port}/{token}"),
                files: Mutex::new(HashMap::new()),
                by_path: Mutex::new(HashMap::new()),
                current: Mutex::new(None),
            });
            let state = me.clone();
            std::thread::spawn(move || {
                for req in http.incoming_requests() {
                    let state = state.clone();
                    let token = token.clone();
                    std::thread::spawn(move || handle(&state, &token, req));
                }
            });
            Some(me)
        })
        .clone()
        .ok_or_else(|| "Server pro videa neběží".to_string())
}

// ───────── FFmpeg ─────────

fn ffmpeg_path() -> Option<PathBuf> {
    static FF: OnceLock<Option<PathBuf>> = OnceLock::new();
    FF.get_or_init(|| {
        let name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
        // Přibalený vedle programu (Windows), pak systémový
        if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
            let p = dir.join(name);
            if p.is_file() && std::env::var_os("APPDIR").is_none_or(|a| !p.starts_with(a)) {
                return Some(p);
            }
        }
        let path = std::env::var_os("PATH")?;
        let appdir = std::env::var_os("APPDIR").map(PathBuf::from);
        std::env::split_paths(&path)
            .filter(|d| appdir.as_ref().is_none_or(|a| !d.starts_with(a)))
            .map(|d| d.join(name))
            .find(|p| p.is_file())
    })
    .clone()
}

fn ffmpeg() -> Option<Command> {
    let mut cmd = Command::new(ffmpeg_path()?);
    cmd.stdin(Stdio::null());
    // Linux v AppImage: systémový FFmpeg nesmí dostat přibalené knihovny AppImage
    #[cfg(target_os = "linux")]
    for v in crate::APPIMAGE_ENV {
        cmd.env_remove(v);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW – žádné černé okno konzole
    }
    Some(cmd)
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Encoder {
    X264,
    MediaFoundation,
    Vp9,
}

fn encoder() -> Option<Encoder> {
    static ENC: OnceLock<Option<Encoder>> = OnceLock::new();
    *ENC.get_or_init(|| {
        let out = ffmpeg()?.args(["-hide_banner", "-encoders"]).stderr(Stdio::null()).output().ok()?;
        let list = String::from_utf8_lossy(&out.stdout);
        let has = |n: &str| list.lines().any(|l| l.split_whitespace().nth(1) == Some(n));
        if has("libx264") {
            Some(Encoder::X264)
        } else if has("h264_mf") {
            Some(Encoder::MediaFoundation)
        } else if has("libvpx-vp9") {
            Some(Encoder::Vp9)
        } else {
            None
        }
    })
}

/// Údaje z výpisu `ffmpeg -i` (FFmpeg skončí chybou „bez výstupu“, informace jsou na stderr)
fn parse_probe(text: &str) -> Probe {
    let mut p = Probe::default();
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("Duration: ") {
            let t = rest.split(',').next().unwrap_or("");
            let parts: Vec<f64> = t.split(':').filter_map(|x| x.trim().parse().ok()).collect();
            if parts.len() == 3 {
                p.duration = Some(parts[0] * 3600.0 + parts[1] * 60.0 + parts[2]);
            }
        } else if line.starts_with("Stream #") {
            let after = |kind: &str| line.split(kind).nth(1).map(|s| s.trim().to_string());
            if p.video.is_none() && line.contains("Video: ") && !line.contains("(attached pic)") {
                let desc = after("Video: ").unwrap_or_default();
                let codec = desc.split([' ', ',']).next().unwrap_or("").to_string();
                p.video_copyable = codec == "h264" && !desc.contains("High 10") && !desc.contains("High 4:") && !desc.contains("yuv444") && !desc.contains("10le");
                p.video = Some(codec);
            } else if p.audio.is_none() && line.contains("Audio: ") {
                let desc = after("Audio: ").unwrap_or_default();
                p.audio = Some(desc.split([' ', ',']).next().unwrap_or("").to_string());
            }
        }
    }
    p
}

fn probe(path: &Path) -> Probe {
    let Some(mut cmd) = ffmpeg() else { return Probe::default() };
    match cmd.arg("-hide_banner").arg("-i").arg(path).stdout(Stdio::null()).stderr(Stdio::piped()).output() {
        Ok(out) => parse_probe(&String::from_utf8_lossy(&out.stderr)),
        Err(_) => Probe::default(),
    }
}

/// Argumenty převodu (bez vstupu a výstupu): video, zvuk, formát; vrací i Content-Type
fn stream_args(p: &Probe, enc: Option<Encoder>) -> Option<(Vec<String>, &'static str)> {
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let webm = !p.video_copyable && p.video.is_some() && enc == Some(Encoder::Vp9);
    let mut args = s(&["-map", "0:v:0?", "-map", "0:a:0?", "-sn", "-dn"]);
    if p.video.is_some() {
        if p.video_copyable && !webm {
            args.extend(s(&["-c:v", "copy"]));
        } else {
            // Nejvýš Full HD – převod musí stíhat v reálném čase
            let scale = "scale='min(1920,iw)':-2,format=yuv420p";
            match enc? {
                Encoder::X264 => args.extend(s(&["-vf", scale, "-c:v", "libx264", "-preset", "veryfast", "-crf", "21"])),
                Encoder::MediaFoundation => args.extend(s(&["-vf", "scale='min(1920,iw)':-2,format=nv12", "-c:v", "h264_mf", "-b:v", "8M"])),
                Encoder::Vp9 => args.extend(s(&["-vf", scale, "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-b:v", "6M"])),
            }
        }
    }
    if p.audio.is_some() {
        let audio = p.audio.as_deref().unwrap_or("");
        if webm {
            if audio == "opus" { args.extend(s(&["-c:a", "copy"])) } else { args.extend(s(&["-c:a", "libopus", "-b:a", "160k", "-ac", "2"])) }
        } else if audio == "aac" || audio == "mp3" {
            args.extend(s(&["-c:a", "copy"]));
        } else {
            args.extend(s(&["-c:a", "aac", "-b:a", "192k", "-ac", "2"]));
        }
    }
    if webm {
        args.extend(s(&["-f", "webm", "-live", "1"]));
        Some((args, "video/webm"))
    } else {
        args.extend(s(&["-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof"]));
        Some((args, "video/mp4"))
    }
}

// ───────── Příkazy pro stránku ─────────

/// Zaregistruje video a vrátí adresy pro přehrávač (jen soubory s příponou videa)
pub fn open(path: &str) -> Result<MediaInfo, String> {
    let path = PathBuf::from(path);
    if !is_video(&path) {
        return Err("Tohle není video".into());
    }
    let path = path.canonicalize().map_err(|_| "Soubor videa nebyl nalezen".to_string())?;
    if !path.is_file() {
        return Err("Soubor videa nebyl nalezen".into());
    }
    let srv = server()?;
    let existing = srv.by_path.lock().unwrap().get(&path).cloned();
    let id = match existing {
        Some(id) => id,
        None => {
            let info = probe(&path);
            let id = random_hex(8);
            srv.files.lock().unwrap().insert(id.clone(), Entry { path: path.clone(), info });
            srv.by_path.lock().unwrap().insert(path, id.clone());
            id
        }
    };
    let files = srv.files.lock().unwrap();
    let e = &files[&id];
    let can_stream = ffmpeg_path().is_some() && stream_args(&e.info, encoder()).is_some();
    Ok(MediaInfo {
        url: format!("{}/f/{id}", srv.base),
        stream_url: can_stream.then(|| format!("{}/s/{id}", srv.base)),
        duration: e.info.duration,
        has_video: e.info.video.is_some() || ffmpeg_path().is_none(),
        video_codec: e.info.video.clone(),
        audio_codec: e.info.audio.clone(),
    })
}

// ───────── HTTP ─────────

fn header(k: &str, v: &str) -> Header {
    Header::from_bytes(k.as_bytes(), v.as_bytes()).expect("platná hlavička")
}

fn cors() -> Vec<Header> {
    // Stránka aplikace má jiný původ – bez CORS by ekvalizér (Web Audio) dostal jen ticho
    vec![
        header("Access-Control-Allow-Origin", "*"),
        header("Access-Control-Allow-Headers", "Range"),
        header("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges"),
        header("Cache-Control", "no-store"),
    ]
}

fn content_type(p: &Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("mp4" | "m4v") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("mov") => "video/quicktime",
        Some("avi" | "divx") => "video/x-msvideo",
        Some("wmv" | "asf") => "video/x-ms-wmv",
        Some("flv") => "video/x-flv",
        Some("mpg" | "mpeg" | "vob") => "video/mpeg",
        Some("ts" | "m2ts" | "mts") => "video/mp2t",
        Some("3gp") => "video/3gpp",
        Some("3g2") => "video/3gpp2",
        Some("rm" | "rmvb") => "application/vnd.rn-realmedia",
        Some("rv") => "video/vnd.rn-realvideo",
        Some("fli" | "flc") => "video/x-flic",
        Some("ogv") => "video/ogg",
        _ => "application/octet-stream",
    }
}

fn status(req: Request, code: u16) {
    let mut r = Response::empty(StatusCode(code));
    for h in cors() {
        r.add_header(h);
    }
    let _ = req.respond(r);
}

/// "bytes=a-b" / "bytes=a-" / "bytes=-n" → (začátek, konec včetně)
fn parse_range(v: &str, len: u64) -> Option<(u64, u64)> {
    let r = v.trim().strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = r.split_once('-')?;
    if len == 0 {
        return None;
    }
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        (len.saturating_sub(n), len - 1)
    } else {
        let start: u64 = a.parse().ok()?;
        let end = if b.is_empty() { len - 1 } else { b.parse::<u64>().ok()?.min(len - 1) };
        (start, end)
    };
    (start <= end && start < len).then_some((start, end))
}

fn serve_file(req: Request, path: &Path) {
    let Ok(mut file) = File::open(path) else { return status(req, 404) };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let range = req.headers().iter().find(|h| h.field.equiv("Range")).map(|h| h.value.as_str().to_string());
    let mut headers = cors();
    headers.push(header("Content-Type", content_type(path)));
    headers.push(header("Accept-Ranges", "bytes"));
    let (code, start, count) = match range.as_deref().map(|r| parse_range(r, len)) {
        Some(Some((s, e))) => {
            headers.push(header("Content-Range", &format!("bytes {s}-{e}/{len}")));
            (206, s, e - s + 1)
        }
        Some(None) => {
            headers.push(header("Content-Range", &format!("bytes */{len}")));
            return { let mut r = Response::empty(StatusCode(416)); for h in headers { r.add_header(h); } let _ = req.respond(r); };
        }
        None => (200, 0, len),
    };
    if file.seek(SeekFrom::Start(start)).is_err() {
        return status(req, 500);
    }
    let body: Box<dyn Read + Send> = if *req.method() == Method::Head { Box::new(std::io::empty()) } else { Box::new(file.take(count)) };
    // Vždy s Content-Length: tiny_http by jinak velký soubor poslal jako „chunked“ bez velikosti a přehrávač
    // (GStreamer) by nemohl skákat v souboru – MP4 s hlavičkou na konci (záznamy OBS) by četl celé od začátku
    let resp = Response::new(StatusCode(code), headers, body, Some(count as usize), None).with_chunked_threshold(usize::MAX);
    let _ = req.respond(resp);
}

fn serve_stream(srv: &MediaServer, req: Request, entry_path: &Path, info: &Probe, start: f64) {
    let Some((args, ctype)) = stream_args(info, encoder()) else { return status(req, 415) };
    let Some(mut cmd) = ffmpeg() else { return status(req, 503) };
    cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin"]);
    if start > 0.0 {
        cmd.args(["-ss", &format!("{start:.3}")]);
    }
    cmd.arg("-i").arg(entry_path).args(&args).arg("pipe:1");
    cmd.stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return status(req, 503),
    };
    let Some(stdout) = child.stdout.take() else { return status(req, 500) };
    let child = Arc::new(Mutex::new(child));
    // Hraje vždy jen jedno video – předchozí převod ukončit
    if let Some(old) = srv.current.lock().unwrap().replace(child.clone()) {
        let _ = old.lock().unwrap().kill();
    }
    let mut headers = cors();
    headers.push(header("Content-Type", ctype));
    // Délka neznámá → chunked; po odpojení přehrávače (chyba zápisu) převod ukončit
    let _ = req.respond(Response::new(StatusCode(200), headers, stdout, None, None));
    let mut c = child.lock().unwrap();
    let _ = c.kill();
    let _ = c.wait();
    drop(c);
    let mut cur = srv.current.lock().unwrap();
    if cur.as_ref().is_some_and(|x| Arc::ptr_eq(x, &child)) {
        *cur = None;
    }
}

fn handle(srv: &MediaServer, token: &str, req: Request) {
    if *req.method() == Method::Options {
        return status(req, 204);
    }
    if !matches!(req.method(), Method::Get | Method::Head) {
        return status(req, 405);
    }
    let url = req.url().to_string();
    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
    let mut parts = path.trim_start_matches('/').split('/');
    let (Some(t), Some(kind), Some(id), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return status(req, 404);
    };
    if t != token {
        return status(req, 404);
    }
    let found = srv.files.lock().unwrap().get(id).map(|e| (e.path.clone(), e.info.clone()));
    let Some((file, info)) = found else { return status(req, 404) };
    match kind {
        "f" => serve_file(req, &file),
        "s" => {
            let start = query
                .split('&')
                .find_map(|kv| kv.strip_prefix("start="))
                .and_then(|v| v.parse::<f64>().ok())
                .filter(|v| v.is_finite() && *v >= 0.0)
                .unwrap_or(0.0);
            serve_stream(srv, req, &file, &info, start)
        }
        _ => status(req, 404),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 100), Some((0, 99)));
        assert_eq!(parse_range("bytes=10-19", 100), Some((10, 19)));
        assert_eq!(parse_range("bytes=90-200", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=100-", 100), None);
        assert_eq!(parse_range("items=0-1", 100), None);
    }

    #[test]
    fn probe_output() {
        let text = "Input #0, matroska,webm, from 'a.mkv':\n  Duration: 01:02:03.50, start: 0.000000, bitrate: 5000 kb/s\n  Stream #0:0(eng): Video: hevc (Main 10), yuv420p10le(tv), 3840x2160\n  Stream #0:1(eng): Audio: ac3, 48000 Hz, 5.1(side), fltp, 640 kb/s\n";
        let p = parse_probe(text);
        assert_eq!(p.duration, Some(3723.5));
        assert_eq!(p.video.as_deref(), Some("hevc"));
        assert_eq!(p.audio.as_deref(), Some("ac3"));
        assert!(!p.video_copyable);
        let mp3 = parse_probe("  Stream #0:0: Audio: mp3, 44100 Hz\n  Stream #0:1: Video: mjpeg (Baseline), yuvj420p, 600x600 (attached pic)\n");
        assert!(mp3.video.is_none());
        let h264 = parse_probe("  Stream #0:0: Video: h264 (High) (avc1 / 0x31637661), yuv420p, 1920x1080\n");
        assert!(h264.video_copyable);
        let (args, ct) = stream_args(&h264, None).unwrap();
        assert_eq!(ct, "video/mp4");
        assert!(args.windows(2).any(|w| w[0] == "-c:v" && w[1] == "copy"));
        assert!(stream_args(&p, None).is_none(), "HEVC bez kodéru nejde převést");
        let (args, _) = stream_args(&p, Some(Encoder::X264)).unwrap();
        assert!(args.contains(&"libx264".to_string()) && args.contains(&"aac".to_string()));
    }
}

/// Celá cesta přes HTTP se skutečným FFmpeg: `cargo test -- --ignored media_server_http`
#[cfg(test)]
mod http_tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpStream;

    fn get(url: &str, range: Option<&str>) -> (String, Vec<u8>) {
        let rest = url.strip_prefix("http://").unwrap();
        let (host, path) = rest.split_once('/').unwrap();
        let mut s = TcpStream::connect(host).unwrap();
        let extra = range.map(|r| format!("Range: {r}\r\n")).unwrap_or_default();
        write!(s, "GET /{path} HTTP/1.0\r\nHost: {host}\r\n{extra}\r\n").unwrap();
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).unwrap();
        let split = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        (String::from_utf8_lossy(&buf[..split]).to_string(), buf[split + 4..].to_vec())
    }

    #[test]
    #[ignore]
    fn media_server_http() {
        let dir = std::env::temp_dir().join("grid-media-test");
        let _ = std::fs::create_dir_all(&dir);
        let src = dir.join("test.avi");
        let ok = Command::new("ffmpeg")
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=4:size=320x240:rate=25", "-f", "lavfi", "-i", "sine=duration=4", "-c:v", "mpeg4", "-c:a", "mp3"])
            .arg(&src)
            .status()
            .unwrap();
        assert!(ok.success());
        let info = open(src.to_str().unwrap()).unwrap();
        assert!(info.has_video);
        assert_eq!(info.video_codec.as_deref(), Some("mpeg4"));
        assert!((info.duration.unwrap() - 4.0).abs() < 0.2);

        let len = std::fs::metadata(&src).unwrap().len();
        let (h, body) = get(&info.url, Some("bytes=10-19"));
        assert!(h.starts_with("HTTP/1.0 206") || h.starts_with("HTTP/1.1 206"), "{h}");
        assert!(h.contains(&format!("bytes 10-19/{len}")), "{h}");
        assert_eq!(body.len(), 10);
        let (h, _) = get(&info.url, Some("bytes=0-"));
        assert!(h.contains(&format!("Content-Length: {len}")) && !h.contains("chunked"), "{h}");

        let (h, body) = get(&format!("{}?start=1.5", info.stream_url.unwrap()), None);
        assert!(h.contains("video/mp4"), "{h}");
        let out = dir.join("out.mp4");
        std::fs::write(&out, &body).unwrap();
        let probe = parse_probe(&String::from_utf8_lossy(&Command::new("ffmpeg").arg("-hide_banner").arg("-i").arg(&out).output().unwrap().stderr));
        assert_eq!(probe.video.as_deref(), Some("h264"));
        assert_eq!(probe.audio.as_deref(), Some("mp3"));

        let bad = info.url.replace("/f/", "/x/");
        assert!(get(&bad, None).0.contains("404"));
        let other_token = info.url.replacen("http://127.0.0.1:", "http://127.0.0.1:", 1).replace(&info.url.split('/').nth(3).unwrap().to_string(), "0000");
        assert!(get(&other_token, None).0.contains("404"));
        assert!(open("/etc/passwd").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
