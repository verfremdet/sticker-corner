//! clip-test-tone – NUR für tests/clipAudio/measure.mjs, wird nicht ausgeliefert.
//! --list                        aktive Ausgabegeräte als JSON-Zeilen (id, name, default)
//! --hz <f> [--device <id>|default] [--secs <s>] [--amp-db <dB>] [--session-volume <0..1>]
//!                               spielt einen Sinus im geteilten Modus (Gerätelautstärke bleibt unberührt;
//!                               --session-volume ändert nur die eigene, nicht gespeicherte Sitzung)

use std::io::Write;
use windows::core::{Interface, PCWSTR};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::*;
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let get = |k: &str| args.iter().position(|a| a == k).and_then(|i| args.get(i + 1)).cloned();
    unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); }
    let en: IMMDeviceEnumerator = unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).expect("enumerator") };
    if args.iter().any(|a| a == "--list") {
        unsafe {
            let def = en.GetDefaultAudioEndpoint(eRender, eConsole).ok().and_then(|d| d.GetId().ok()).map(|p| p.to_string().unwrap_or_default()).unwrap_or_default();
            let col = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE).expect("enum");
            for i in 0..col.GetCount().unwrap_or(0) {
                let Ok(d) = col.Item(i) else { continue };
                let id = d.GetId().map(|p| p.to_string().unwrap_or_default()).unwrap_or_default();
                let name = d.OpenPropertyStore(STGM_READ).ok()
                    .and_then(|ps| ps.GetValue(&PKEY_Device_FriendlyName).ok())
                    .map(|v| v.Anonymous.Anonymous.Anonymous.pwszVal.to_string().unwrap_or_default())
                    .unwrap_or_default();
                println!("{{\"id\":{:?},\"name\":{:?},\"default\":{}}}", id, name, id == def);
            }
        }
        return;
    }
    let hz: f64 = get("--hz").and_then(|v| v.parse().ok()).unwrap_or(440.0);
    let secs: f64 = get("--secs").and_then(|v| v.parse().ok()).unwrap_or(8.0);
    let amp = 10f64.powf(get("--amp-db").and_then(|v| v.parse().ok()).unwrap_or(-20.0) / 20.0);
    let vol: Option<f32> = get("--session-volume").and_then(|v| v.parse().ok());
    let device = get("--device").unwrap_or_else(|| "default".into());
    // --child <exe> --child-hz <hz>: startet einen zweiten Testton als eigenes Kind (Prüfung der Baum-Logik)
    let _child = get("--child").map(|c| std::process::Command::new(c)
        .args(["--hz", &get("--child-hz").unwrap_or_else(|| "1000".into()), "--device", &device, "--secs", &secs.to_string(), "--amp-db", &get("--amp-db").unwrap_or_else(|| "-20".into())])
        .stdout(std::process::Stdio::null()).spawn().expect("child"));
    unsafe {
        let dev = if device == "default" { en.GetDefaultAudioEndpoint(eRender, eConsole).expect("default") } else {
            let w: Vec<u16> = device.encode_utf16().chain(Some(0)).collect();
            en.GetDevice(PCWSTR(w.as_ptr())).expect("device")
        };
        let client: IAudioClient = dev.Activate(CLSCTX_ALL, None).expect("activate");
        let fmt = WAVEFORMATEX { wFormatTag: 3, nChannels: 2, nSamplesPerSec: 48000, nAvgBytesPerSec: 384000, nBlockAlign: 8, wBitsPerSample: 32, cbSize: 0 };
        client.Initialize(AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY | AUDCLNT_STREAMFLAGS_NOPERSIST,
            1_000_000, 0, &fmt, None).expect("init");
        let ev = CreateEventW(None, false, false, PCWSTR::null()).unwrap();
        client.SetEventHandle(ev).unwrap();
        let rc: IAudioRenderClient = client.GetService().unwrap();
        if let Some(v) = vol {
            let sv: ISimpleAudioVolume = client.GetService().unwrap();
            sv.SetMasterVolume(v, std::ptr::null()).unwrap();
        }
        let size = client.GetBufferSize().unwrap();
        let total = (secs * 48000.0) as u64;
        let mut n: u64 = 0;
        let w = 2.0 * std::f64::consts::PI * hz / 48000.0;
        let fill = |frames: u32, n: &mut u64| {
            let p = rc.GetBuffer(frames).unwrap() as *mut f32;
            for i in 0..frames as usize {
                let s = if *n < total { (amp * (w * *n as f64).sin()) as f32 } else { 0.0 };
                *p.add(2 * i) = s; *p.add(2 * i + 1) = s; *n += 1;
            }
            rc.ReleaseBuffer(frames, 0).unwrap();
        };
        fill(size, &mut n);
        client.Start().unwrap();
        println!("playing {} {}", std::process::id(), hz);
        let _ = std::io::stdout().flush();
        while n < total + 4800 {
            WaitForSingleObject(ev, 200);
            let pad = client.GetCurrentPadding().unwrap();
            if size > pad { fill(size - pad, &mut n); }
        }
        let _ = client.Stop();
        let _ = CloseHandle(ev);
        let _ = client.cast::<IAudioClient>();
    }
}
