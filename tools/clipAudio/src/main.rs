//! vos-clip-audio – Ton-Helfer für den Clip-Hotkey von Sticker Corner.
//!
//! Nimmt den Ton ganzer Prozessbäume per Windows-Prozess-Loopback auf
//! (ActivateAudioInterfaceAsync + VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, ab Build 19041).
//! Der Prozess-Loopback hängt nicht am Ausgabegerät: Er liefert den Ton des Zielprozesses,
//! egal auf welches Gerät er ausgibt. Alle Quellen werden auf einer gemeinsamen Uhr (QPC)
//! zu einem Strom gemischt und als f32le, 48000 Hz, Stereo auf stdout geschrieben.
//! Neue Prozesse: alle 2 s und sofort bei jeder neuen Audio-Sitzung (IAudioSessionNotification) geprüft.
//!
//! Aufruf: vos-clip-audio.exe --include-tree <PID> [--exclude-exe a.exe,b.exe] [--others on|off]
//! stderr-Zeilen: "ready", "add <pid> <exe>", "remove <pid>", "error <text>"
//! Ende: stdin geschlossen oder Schreibfehler auf stdout. Exit 2: Prozess-Loopback nicht verfügbar.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use windows::core::{implement, Interface, Ref, Result, HRESULT, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::*;
use windows::Win32::Storage::FileSystem::{ReadFile, WriteFile};
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, BLOB, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
use windows::Win32::System::Threading::*;
use windows::Win32::System::Variant::VT_BLOB;

const RATE: i64 = 48_000;
/// Ringpuffer des Mischers: 2 s
const RING: usize = 96_000;
/// Feste Verzögerung des Ausgangs gegenüber der Uhr: so lange darf ein Paket unterwegs sein
const LATENCY: i64 = 4_800; // 100 ms
/// Abweichung, bis zu der ein Paket nahtlos an das vorige derselben Quelle angehängt wird
const JOIN_TOL: i64 = 960; // 20 ms
const SCAN_EVERY: Duration = Duration::from_secs(2);
const RETRY_AFTER: Duration = Duration::from_secs(10);

fn say(s: &str) {
    let mut e = std::io::stderr().lock();
    let _ = writeln!(e, "{s}");
    let _ = e.flush();
}

fn qpc() -> i64 {
    let mut v = 0i64;
    unsafe { let _ = QueryPerformanceCounter(&mut v); }
    v
}

/// Gemeinsame Uhr: Bild 0 = Start des Helfers
struct Clock { freq: i64, t0: i64 }
impl Clock {
    fn frames_at_qpc(&self, q: i64) -> i64 {
        ((q - self.t0) as i128 * RATE as i128 / self.freq as i128) as i64
    }
    /// u64QPCPosition von IAudioCaptureClient::GetBuffer ist in 100-ns-Einheiten
    fn frames_at_100ns(&self, t: u64) -> i64 {
        let t0 = self.t0 as i128 * 10_000_000 / self.freq as i128;
        ((t as i128 - t0) * RATE as i128 / 10_000_000) as i64
    }
}

struct Mixer { ring: Vec<f32>, base: i64, dropped: u64 }
impl Mixer {
    /// Paket (Stereo verschachtelt) an der absoluten Bildposition pos hineinmischen
    fn add(&mut self, pos: i64, data: &[f32]) {
        let n = (data.len() / 2) as i64;
        let lo = pos.max(self.base);
        let hi = (pos + n).min(self.base + RING as i64);
        if hi <= lo { self.dropped += n as u64; return; }
        self.dropped += (n - (hi - lo)) as u64;
        for p in lo..hi {
            let i = ((p - pos) * 2) as usize;
            let s = (p as usize % RING) * 2;
            self.ring[s] += data[i];
            self.ring[s + 1] += data[i + 1];
        }
    }
    fn take(&mut self, upto: i64, out: &mut Vec<f32>) {
        if upto - self.base > RING as i64 {
            // Ausgang hing länger als der Ring (stdout blockiert): Rest ist veraltet → Stille
            let skip = upto - self.base - RING as i64;
            out.resize(out.len() + skip as usize * 2, 0.0);
            self.base += skip;
        }
        while self.base < upto {
            let s = (self.base as usize % RING) * 2;
            out.push(self.ring[s]);
            out.push(self.ring[s + 1]);
            self.ring[s] = 0.0;
            self.ring[s + 1] = 0.0;
            self.base += 1;
        }
    }
}

struct Shared { mix: Mutex<Mixer>, clock: Clock, quit: AtomicBool }

// ---------- Prozess-Loopback aktivieren ----------

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Done(usize);
impl IActivateAudioInterfaceCompletionHandler_Impl for Done_Impl {
    fn ActivateCompleted(&self, _op: Ref<IActivateAudioInterfaceAsyncOperation>) -> Result<()> {
        unsafe { let _ = SetEvent(HANDLE(self.0 as *mut _)); }
        Ok(())
    }
}

fn activate_loopback(pid: u32) -> Result<IAudioClient> {
    unsafe {
        let params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: pid,
                    ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                },
            },
        };
        // ManuallyDrop: PROPVARIANT ruft beim Drop PropVariantClear auf und würde den Blob auf dem Stack freigeben (Heap-Fehler 0xC0000374)
        let mut pv = std::mem::ManuallyDrop::new(PROPVARIANT::default());
        {
            let inner = &mut *pv.Anonymous.Anonymous;
            inner.vt = VT_BLOB;
            inner.Anonymous.blob = BLOB {
                cbSize: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                pBlobData: &params as *const _ as *mut u8,
            };
        }
        let ev = CreateEventW(None, true, false, PCWSTR::null())?;
        let handler: IActivateAudioInterfaceCompletionHandler = Done(ev.0 as usize).into();
        let op = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, &IAudioClient::IID, Some(&*pv), &handler);
        let op = match op { Ok(o) => o, Err(e) => { let _ = CloseHandle(ev); return Err(e); } };
        let w = WaitForSingleObject(ev, 5000);
        let _ = CloseHandle(ev);
        if w != WAIT_OBJECT_0 { return Err(windows::core::Error::new(HRESULT(0x8000_000Au32 as i32), "Aktivierung Zeitüberschreitung")); }
        let mut hr = HRESULT(0);
        let mut unk = None;
        op.GetActivateResult(&mut hr, &mut unk)?;
        hr.ok()?;
        match unk { Some(u) => u.cast::<IAudioClient>(), None => Err(windows::core::Error::new(HRESULT(0x8000_4005u32 as i32), "keine Schnittstelle")) }
    }
}

fn float_format() -> WAVEFORMATEX {
    WAVEFORMATEX {
        wFormatTag: 3, // WAVE_FORMAT_IEEE_FLOAT
        nChannels: 2,
        nSamplesPerSec: RATE as u32,
        nAvgBytesPerSec: RATE as u32 * 8,
        nBlockAlign: 8,
        wBitsPerSample: 32,
        cbSize: 0,
    }
}

/// Eine Quelle: läuft in eigenem Thread, bis stop gesetzt ist oder ein Fehler kommt
fn capture(pid: u32, exe: String, sh: Arc<Shared>, stop: Arc<AtomicBool>, started: mpsc::Sender<std::result::Result<(), String>>) {
    unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); }
    let setup = || -> Result<(IAudioClient, IAudioCaptureClient, HANDLE)> {
        unsafe {
            let client = activate_loopback(pid)?;
            let fmt = float_format();
            client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                2_000_000, // 200 ms Puffer
                0,
                &fmt,
                None,
            )?;
            let ev = CreateEventW(None, false, false, PCWSTR::null())?;
            client.SetEventHandle(ev)?;
            let cap: IAudioCaptureClient = client.GetService()?;
            client.Start()?;
            Ok((client, cap, ev))
        }
    };
    let (client, cap, ev) = match setup() {
        Ok(v) => { let _ = started.send(Ok(())); v }
        Err(e) => { let _ = started.send(Err(format!("{:#010x} {}", e.code().0, e.message()))); return; }
    };
    say(&format!("add {pid} {exe}"));
    let run = || -> Result<()> {
        let mut next: Option<i64> = None;
        while !stop.load(Ordering::Relaxed) && !sh.quit.load(Ordering::Relaxed) {
            unsafe { WaitForSingleObject(ev, 100); }
            loop {
                let n = unsafe { cap.GetNextPacketSize()? };
                if n == 0 { break; }
                let mut p: *mut u8 = std::ptr::null_mut();
                let mut frames = 0u32;
                let mut flags = 0u32;
                let mut qpos = 0u64;
                unsafe { cap.GetBuffer(&mut p, &mut frames, &mut flags, None, Some(&mut qpos))?; }
                let f = frames as i64;
                let now = sh.clock.frames_at_qpc(qpc());
                let mut pos = if qpos != 0 { sh.clock.frames_at_100ns(qpos) } else { now - f };
                if pos > now + 480 || pos < now - RATE { pos = now - f; }
                if let Some(np) = next {
                    if (pos - np).abs() <= JOIN_TOL && flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32 == 0 { pos = np; }
                }
                if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 == 0 && frames > 0 && !p.is_null() {
                    let sl = unsafe { std::slice::from_raw_parts(p as *const f32, frames as usize * 2) };
                    sh.mix.lock().unwrap().add(pos, sl);
                }
                next = Some(pos + f);
                unsafe { cap.ReleaseBuffer(frames)?; }
            }
        }
        Ok(())
    };
    let res = run();
    unsafe { let _ = client.Stop(); let _ = CloseHandle(ev); }
    if let Err(e) = res {
        if !sh.quit.load(Ordering::Relaxed) { say(&format!("error Quelle {pid} {exe}: {:#010x} {}", e.code().0, e.message())); }
    }
}

// ---------- Prozesse und Audio-Sitzungen ----------

struct Proc { ppid: u32, exe: String, ct: u64 }

fn creation_time(pid: u32) -> u64 {
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return 0 };
        let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        let ok = GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u).is_ok();
        let _ = CloseHandle(h);
        if ok { ((c.dwHighDateTime as u64) << 32) | c.dwLowDateTime as u64 } else { 0 }
    }
}

fn processes() -> HashMap<u32, Proc> {
    let mut m = HashMap::new();
    unsafe {
        let Ok(h) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return m };
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        if Process32FirstW(h, &mut e).is_ok() {
            loop {
                let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                let exe = String::from_utf16_lossy(&e.szExeFile[..len]).to_lowercase();
                m.insert(e.th32ProcessID, Proc { ppid: e.th32ParentProcessID, exe, ct: 0 });
                if Process32NextW(h, &mut e).is_err() { break; }
            }
        }
        let _ = CloseHandle(h);
    }
    let pids: Vec<u32> = m.keys().copied().collect();
    for pid in pids { if pid > 4 { let ct = creation_time(pid); if let Some(p) = m.get_mut(&pid) { p.ct = ct; } } }
    m
}

/// Elternkette; ein Elternteil, das jünger als das Kind ist, ist eine wiederverwendete PID → Kette endet dort
fn ancestors(pid: u32, procs: &HashMap<u32, Proc>) -> Vec<u32> {
    let mut v = Vec::new();
    let mut cur = pid;
    for _ in 0..64 {
        let Some(p) = procs.get(&cur) else { break };
        let pp = p.ppid;
        if pp == 0 || pp == cur || v.contains(&pp) { break; }
        let Some(par) = procs.get(&pp) else { break };
        if par.ct != 0 && p.ct != 0 && par.ct > p.ct { break; }
        v.push(pp);
        cur = pp;
    }
    v
}

/// Meldet neue Audio-Sitzungen sofort (statt erst beim nächsten 2-s-Durchgang)
#[implement(IAudioSessionNotification)]
struct Wake(usize);
impl IAudioSessionNotification_Impl for Wake_Impl {
    fn OnSessionCreated(&self, _s: Ref<IAudioSessionControl>) -> Result<()> {
        unsafe { let _ = SetEvent(HANDLE(self.0 as *mut _)); }
        Ok(())
    }
}

/// Je aktivem Ausgabegerät ein Sitzungs-Manager mit angemeldeter Meldung
struct Watch { mgr: IAudioSessionManager2, note: IAudioSessionNotification }

/// PIDs mit einer (nicht abgelaufenen) Audio-Sitzung auf irgendeinem aktiven Ausgabegerät
fn session_pids(en: &IMMDeviceEnumerator, watch: &mut HashMap<String, Watch>, wake: HANDLE) -> HashSet<u32> {
    let mut set = HashSet::new();
    let mut seen: HashSet<String> = HashSet::new();
    unsafe {
        let Ok(col) = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else { return set };
        let n = col.GetCount().unwrap_or(0);
        for i in 0..n {
            let Ok(dev) = col.Item(i) else { continue };
            let Ok(idp) = dev.GetId() else { continue };
            let id = idp.to_string().unwrap_or_default();
            CoTaskMemFree(Some(idp.0 as *const _));
            seen.insert(id.clone());
            if !watch.contains_key(&id) {
                let Ok(mgr) = dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
                let note: IAudioSessionNotification = Wake(wake.0 as usize).into();
                let _ = mgr.RegisterSessionNotification(&note);
                watch.insert(id.clone(), Watch { mgr, note });
            }
            let w = &watch[&id];
            let Ok(se) = w.mgr.GetSessionEnumerator() else { continue };
            let c = se.GetCount().unwrap_or(0);
            for j in 0..c {
                let Ok(s) = se.GetSession(j) else { continue };
                if s.GetState().map(|st| st == AudioSessionStateExpired).unwrap_or(true) { continue; }
                let Ok(s2) = s.cast::<IAudioSessionControl2>() else { continue };
                if let Ok(pid) = s2.GetProcessId() { if pid != 0 { set.insert(pid); } }
            }
        }
        // Geräte, die weg sind: Meldung abmelden
        let gone: Vec<String> = watch.keys().filter(|k| !seen.contains(*k)).cloned().collect();
        for k in gone { if let Some(w) = watch.remove(&k) { let _ = w.mgr.UnregisterSessionNotification(&w.note); } }
    }
    set
}

// ---------- Ablauf ----------

struct Src { stop: Arc<AtomicBool>, thread: std::thread::JoinHandle<()> }

fn start_source(pid: u32, exe: &str, sh: &Arc<Shared>) -> (Src, mpsc::Receiver<std::result::Result<(), String>>) {
    let stop = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::channel();
    let (s2, st2, exe2) = (sh.clone(), stop.clone(), exe.to_string());
    let thread = std::thread::spawn(move || capture(pid, exe2, s2, st2, tx));
    (Src { stop, thread }, rx)
}

#[repr(C)]
struct OsVersionInfoW { size: u32, major: u32, minor: u32, build: u32, platform: u32, csd: [u16; 128] }
#[link(name = "ntdll")]
extern "system" { fn RtlGetVersion(info: *mut OsVersionInfoW) -> i32; }

fn windows_build() -> u32 {
    let mut v = OsVersionInfoW { size: std::mem::size_of::<OsVersionInfoW>() as u32, major: 0, minor: 0, build: 0, platform: 0, csd: [0; 128] };
    unsafe { RtlGetVersion(&mut v); }
    if v.major > 10 { 99_999 } else if v.major == 10 { v.build } else { 0 }
}

fn norm_exe(s: &str) -> String {
    let s = s.trim().to_lowercase();
    s.strip_suffix(".exe").map(|x| x.to_string()).unwrap_or(s)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut include: Option<u32> = None;
    let mut exclude: HashSet<String> = HashSet::new();
    let mut others = true;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let val = args.get(i + 1).cloned().unwrap_or_default();
        match a {
            "--include-tree" => { include = val.parse().ok(); i += 2; }
            "--exclude-exe" => { for x in val.split(',') { let x = norm_exe(x); if !x.is_empty() { exclude.insert(x); } } i += 2; }
            "--others" => { others = val != "off"; i += 2; }
            "--version" => { println!("{}", env!("CARGO_PKG_VERSION")); return; }
            _ => { say(&format!("error unbekanntes Argument {a}")); std::process::exit(1); }
        }
    }
    let Some(include) = include.filter(|&p| p != 0) else { say("error --include-tree <PID> fehlt"); std::process::exit(1) };

    let build = windows_build();
    if build < 19041 {
        say(&format!("error Windows-Build {build} zu alt, Prozess-Loopback braucht 19041 (Windows 10 2004)"));
        std::process::exit(2);
    }
    unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); }

    let mut freq = 0i64;
    unsafe { let _ = QueryPerformanceFrequency(&mut freq); }
    let sh = Arc::new(Shared {
        mix: Mutex::new(Mixer { ring: vec![0.0; RING * 2], base: 0, dropped: 0 }),
        clock: Clock { freq, t0: qpc() },
        quit: AtomicBool::new(false),
    });
    let me = std::process::id();

    // Erst der Pflicht-Baum (Discord): klappt der Prozess-Loopback hier nicht, ist er nicht verfügbar → Exit 2
    let mut procs = processes();
    let inc_exe = procs.get(&include).map(|p| p.exe.clone()).unwrap_or_else(|| "?".into());
    let mut sources: HashMap<u32, Src> = HashMap::new();
    let (src, rx) = start_source(include, &inc_exe, &sh);
    match rx.recv_timeout(Duration::from_secs(8)) {
        Ok(Ok(())) => { sources.insert(include, src); }
        Ok(Err(e)) => { say(&format!("error Prozess-Loopback nicht verfügbar: {e}")); std::process::exit(2); }
        Err(_) => { say("error Prozess-Loopback antwortet nicht"); std::process::exit(2); }
    }

    // stdin: Ende = Elternprozess weg → sofort beenden
    {
        let sh = sh.clone();
        std::thread::spawn(move || unsafe {
            let h = GetStdHandle(STD_INPUT_HANDLE).unwrap_or_default();
            let mut buf = [0u8; 256];
            loop {
                let mut got = 0u32;
                let ok = ReadFile(h, Some(&mut buf), Some(&mut got), None).is_ok();
                if !ok || got == 0 { break; }
            }
            sh.quit.store(true, Ordering::SeqCst);
            std::process::exit(0);
        });
    }

    // Ausgang: 10-ms-Takt aus einem Wartezeitgeber, Menge nach der Uhr (nicht nach Taktzahl)
    {
        let sh = sh.clone();
        std::thread::spawn(move || unsafe {
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
            let timer = CreateWaitableTimerExW(None, PCWSTR::null(), CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, 0x1F0003)
                .or_else(|_| CreateWaitableTimerExW(None, PCWSTR::null(), 0, 0x1F0003));
            let timer = match timer { Ok(t) => t, Err(e) => { say(&format!("error Zeitgeber: {}", e.message())); std::process::exit(1) } };
            let due = -100_000i64;
            let _ = SetWaitableTimer(timer, &due, 10, None, None, false);
            let out = GetStdHandle(STD_OUTPUT_HANDLE).unwrap_or_default();
            let mut buf: Vec<f32> = Vec::with_capacity(RING * 2);
            loop {
                WaitForSingleObject(timer, 100);
                if sh.quit.load(Ordering::Relaxed) { break; }
                let upto = sh.clock.frames_at_qpc(qpc()) - LATENCY;
                buf.clear();
                { let mut m = sh.mix.lock().unwrap(); if upto > m.base { m.take(upto, &mut buf); } }
                if buf.is_empty() { continue; }
                let bytes = std::slice::from_raw_parts(buf.as_ptr() as *const u8, buf.len() * 4);
                let mut off = 0;
                while off < bytes.len() {
                    let mut wrote = 0u32;
                    if WriteFile(out, Some(&bytes[off..]), Some(&mut wrote), None).is_err() || wrote == 0 {
                        sh.quit.store(true, Ordering::SeqCst);
                        std::process::exit(0);
                    }
                    off += wrote as usize;
                }
            }
        });
    }
    say("ready");

    // Abtaster: alle 2 s Sitzungen aller aktiven Ausgabegeräte prüfen
    let en: Option<IMMDeviceEnumerator> = if others { unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok() } } else { None };
    let mut retry: HashMap<u32, Instant> = HashMap::new();
    let mut watch: HashMap<String, Watch> = HashMap::new();
    let wake = unsafe { CreateEventW(None, false, false, PCWSTR::null()).unwrap_or_default() };
    let mut pending: Vec<(u32, String, Src, mpsc::Receiver<std::result::Result<(), String>>)> = Vec::new();
    loop {
        // gestartete Quellen auswerten
        let mut still = Vec::new();
        for (pid, exe, src, rx) in pending.drain(..) {
            match rx.try_recv() {
                Ok(Ok(())) => { sources.insert(pid, src); }
                Ok(Err(e)) => { say(&format!("error Quelle {pid} {exe}: {e}")); retry.insert(pid, Instant::now() + RETRY_AFTER); }
                Err(mpsc::TryRecvError::Empty) => still.push((pid, exe, src, rx)),
                Err(_) => { retry.insert(pid, Instant::now() + RETRY_AFTER); }
            }
        }
        pending = still;
        // beendete Quellen (Fehler) entfernen
        let dead: Vec<u32> = sources.iter().filter(|(_, s)| s.thread.is_finished()).map(|(p, _)| *p).collect();
        for pid in dead { sources.remove(&pid); say(&format!("remove {pid}")); retry.insert(pid, Instant::now() + RETRY_AFTER); }

        let now = Instant::now();
        retry.retain(|_, t| *t > now);
        let busy: HashSet<u32> = pending.iter().map(|p| p.0).collect();
        // Pflicht-Baum neu starten, falls er weggefallen ist
        if !sources.contains_key(&include) && !busy.contains(&include) && !retry.contains_key(&include) {
            let (src, rx) = start_source(include, &inc_exe, &sh);
            pending.push((include, inc_exe.clone(), src, rx));
        }

        if let Some(en) = &en {
            let sessions = session_pids(en, &mut watch, wake);
            let anc: HashMap<u32, Vec<u32>> = procs.keys().map(|&p| (p, ancestors(p, &procs))).collect();
            let in_inc = |p: u32| p == include || anc.get(&p).map(|a| a.contains(&include)).unwrap_or(false);
            let excluded = |p: u32| procs.get(&p).map(|x| exclude.contains(&norm_exe(&x.exe)) || x.exe == "audiodg.exe").unwrap_or(false);
            let cand: HashSet<u32> = sessions.iter().copied()
                .filter(|&p| p != me && procs.contains_key(&p) && !excluded(p) && !in_inc(p))
                .collect();
            // Ein Baum ist "schlecht", wenn darin ein ausgeschlossener Prozess oder der Pflicht-Baum steckt:
            // dann würde der Prozess-Loopback diesen Ton mitnehmen (Spotify) bzw. doppelt aufnehmen (Discord).
            let mut bad: HashSet<u32> = HashSet::new();
            for (&d, a) in &anc {
                if excluded(d) || d == include {
                    for x in a { if cand.contains(x) { bad.insert(*x); } }
                }
            }
            let good: HashSet<u32> = cand.iter().copied().filter(|p| !bad.contains(p)).collect();
            // keine Doppelaufnahme: steckt ein Kandidat schon im Baum eines anderen, nur den oberen nehmen
            let roots: HashSet<u32> = good.iter().copied()
                .filter(|p| !anc.get(p).map(|a| a.iter().any(|x| good.contains(x))).unwrap_or(false))
                .collect();
            // weg: nicht mehr gewollt oder beendet
            let gone: Vec<u32> = sources.keys().copied().filter(|&p| p != include && !roots.contains(&p)).collect();
            for pid in gone {
                if let Some(s) = sources.remove(&pid) { s.stop.store(true, Ordering::SeqCst); say(&format!("remove {pid}")); }
            }
            for &pid in &roots {
                if sources.contains_key(&pid) || busy.contains(&pid) || retry.contains_key(&pid) { continue; }
                let exe = procs.get(&pid).map(|p| p.exe.clone()).unwrap_or_default();
                let (src, rx) = start_source(pid, &exe, &sh);
                pending.push((pid, exe, src, rx));
            }
        }

        // warten bis zum nächsten Durchgang – oder früher, wenn irgendwo eine neue Audio-Sitzung entsteht
        let until = Instant::now() + SCAN_EVERY;
        while Instant::now() < until {
            if sh.quit.load(Ordering::Relaxed) { std::process::exit(0); }
            if unsafe { WaitForSingleObject(wake, 50) } == WAIT_OBJECT_0 {
                // kurz sammeln: neue Prozesse legen oft mehrere Sitzungen kurz nacheinander an
                std::thread::sleep(Duration::from_millis(30));
                break;
            }
        }
        procs = processes();
    }
}
