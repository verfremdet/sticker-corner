# Messung vos-clip-audio.exe

Prüft den Ton-Helfer für den Clip-Hotkey ohne Discord.

```
node tools/clipAudio/build.mjs        # baut Helfer + Testton (clip-test-tone.exe, wird nicht ausgeliefert)
node tests/clipAudio/measure.mjs      # etwa 85 s, Exit 0 = bestanden
```

## So misst das Skript

- **Ton A** (440 Hz, −20 dBFS) spielt `clip-test-tone.exe` auf einem **Nicht-Standard-Gerät**. Bevorzugt wird „Steam Streaming Speakers“, weil das niemand hört.
- **Ton B** (1000 Hz, −20 dBFS) spielt eine Kopie desselben Programms, die im Temp-Ordner `spotify.exe` heißt.
- Der Helfer läuft mit `--include-tree <PID eines Dummy-Prozesses>`. Gemessen werden 5 s PCM. Die Pegel je Frequenz liefert Goertzel mit Hann-Fenster, in dBFS: Spitze 1,0 = 0 dBFS, Stille = −240.
- Gerätelautstärken bleiben unberührt. Discord des Nutzers steht in jedem Fall auf `--exclude-exe`, damit sein Call-Ton nicht im Messpuffer landet. PCM wird nur im Speicher ausgewertet.
- **Vorlauf:** Programme, die gerade Ton machen, kommen für die Messung ebenfalls auf die Ausschlussliste. Sonst verdeckt ihre Musik die Frequenzen von A und B. Am 03.12.2026 war das `vos capture.exe` mit −24 dBFS RMS.

## Ergebnis vom 03.12.2026

Gemessen auf Windows 11 Pro 26200 (Build 26200), 32 Kerne. Standardgerät war „System (TC-HELICON GoXLR)“, Ton A lief auf „Lautsprecher (Steam Streaming Speakers)“. Gemessen wurde `vos-clip-audio.exe` mit 303 104 Byte und SHA-256 `60b8d3a0…2f14`.

| Fall | A 440 Hz | erwartet | B 1000 Hz | erwartet | Strom (Byte/s, Soll 384 000) | CPU (% eines Kerns) | Ende nach stdin zu |
|---|---|---|---|---|---|---|---|
| 1 Hauptfall: others on, `--exclude-exe …,spotify.exe` | **−20,0** ✓ | drin | **−214,0** ✓ | raus | 383 942 | 0,94 | 3 ms (Code 0) |
| 2 Gegenprobe: spotify nicht ausgeschlossen | −20,0 ✓ | drin | **−20,0** ✓ | drin | 384 116 | 0,94 | 2 ms |
| 3 others off, A nicht im Pflicht-Baum | −240,0 ✓ | raus | −240,0 ✓ | raus | 384 238 | 0,31 | 4 ms |
| 4 others off, A ist Kind des Pflicht-Baums | −20,0 ✓ | drin | −213,4 ✓ | raus | 384 118 | 0,94 | 2 ms |
| 5 Ruhe (keine Testtöne), others on | −240,0 | – | −240,0 | – | 383 903 | 0,94 | 2 ms |
| 6 A endet nach 3 s | −30,9 (nur 3 s Ton) | – | −97,6 | – | 384 077 | 0,31 | 2 ms |
| 7 A hat `spotify.exe` (B) als Kind | −240,0 ✓ | raus | −240,0 ✓ | raus | 383 678 | 1,25 | 3 ms |

Weitere Ergebnisse:

1. **Geräteunabhängig:** Ton A kommt auf dem Nicht-Standard-Gerät mit genau −20,0 dBFS an, also verlustfrei. Das ist der Kern des Helfers: Der Prozess-Loopback liefert den Ton eines Prozesses, egal auf welches Gerät er ausgibt.
2. **Ausschluss:** In Fall 1 hat der Helfer kein `spotify.exe` aufgenommen (keine Zeile `add … spotify.exe`). Das gilt auch für die neun echten Spotify-Prozesse. Spotify spielte während der Messung nichts; geprüft per Einzelaufnahme jedes Spotify-Baums, alle bei −240 dBFS.
3. **Beendete Prozesse:** In Fall 6 meldet der Helfer zuerst `add <A> clip-test-tone.exe` und nach dem Ende von A `remove <A>`.
4. **Neuer Prozess (Fall 8):** Der Ton liegt 82 ms nach seinem Start im Strom. Neue Audio-Sitzungen melden sich sofort über IAudioSessionNotification, ohne dass der Helfer auf den 2-s-Durchgang wartet. Vorher fehlte ein Ton, der kürzer als 2 s war, ganz.
5. **Zeitbezug im Pflicht-Baum (Fall 9):** Der Ton-Beginn liegt im Strom 33 ms nach dem Start des Testtons. Das entspricht der normalen Ausgabe-Verzögerung von Windows. Bild k des Stroms gehört zur Zeit „erstes stdout-Byte − 100 ms + k/48000 s“.
6. **Last:** 0,3–1,3 % eines Kerns, im ersten Lauf bis 4,7 %. Bezogen auf alle 32 Kerne sind das 0,03–0,14 %. Der Strom läuft gleichmäßig mit 384 000 Byte/s (±0,1 %), auch bei Stille.
7. **Beenden:** Wird stdin geschlossen, endet der Helfer nach 2–4 ms mit Code 0. Wird stdout geschlossen (Leser weg), endet er nach 12 ms.
8. **Weitere Randfälle:** Eine PID, die es nicht gibt, ergibt `ready` und Stille, keinen falschen Exit 2. Bei unbekanntem Argument oder fehlendem `--include-tree` endet der Helfer mit Code 1 und einer `error`-Zeile.

Nicht prüfbar auf diesem PC: Exit 2 auf Windows älter als Build 19041. Der Code fragt dafür `RtlGetVersion` ab und meldet zusätzlich Exit 2, wenn schon die erste Aktivierung des Prozess-Loopbacks scheitert.

## Einbau ins Plugin (Hauptprozess und Worklet)

```
cd tools/clipAudio && cargo build --release --locked --target x86_64-pc-windows-msvc --bin clip-test-tone   # nur der Testton
node tests/clipAudio/native.test.mjs <Vencord-Ordner mit node_modules>     # etwa 45 s, Exit 0 = bestanden (--no-e2e: ohne echten Ton)
node tests/clipAudio/worklet.test.mjs <Vencord-Ordner mit node_modules>    # Jitter-Puffer, 10 s
```

- **native.test.mjs** prüft `clipAudioStart`/`clipAudioRead`/`clipAudioStop` aus `plugin/stickerCorner/clipNative.ts`: Argumente und Musikliste, Exit 2 → `old`, exe-Ablage mit SHA-256 (manipulierte Datei wird ersetzt; lässt sie sich nicht ersetzen → `hash`, kein Start), PCM-Strom und 2-s-Kappung, Stop beendet den Prozess. Ende-zu-Ende läuft `clipNative` in einem eigenen Node-Prozess (`e2e-host.mjs`), der Discord darstellt; die Testtöne laufen daneben, nicht in seinem Baum.
- **worklet.test.mjs** spielt den Worklet-Text aus `clipAudioWorklet.ts` mit nachgebautem `AudioWorkletProcessor` durch: lückenlos, Hänger des Renderers, Uhren-Abweichung, riesige Stücke.

### Ergebnis vom 03.12.2026 (Helfer 60b8d3a0…2f14)

Ton-Umleiter bleiben immer draußen, auch mit music=true: vos capture.exe, SteelSeries Sonar/Engine/GG, Voicemeeter (alle Varianten ausgeschrieben), audiorelay.exe, obs64.exe und NVIDIA Broadcast.exe. Sie spielen den Ton anderer Programme noch einmal ab. Aufgenommen ergäbe das ein Spotify-Leck und doppelten Call-Ton.

| Fall | A 440 Hz, Nicht-Standard-Gerät | B 1000 Hz, spotify.exe | aufgenommene Programme |
|---|---|---|---|
| Referenz: music=false, ohne Ton B | −20,0 dBFS | −152,3 dBFS | 7, ohne spotify.exe, kein Umleiter |
| music=false (Standard) | **−20,0** ✓ drin | **−76,4** ✓ raus | 7, ohne spotify.exe, kein Umleiter |
| music=true | **−20,0** ✓ drin | **−20,0** ✓ drin | 9, mit spotify.exe, kein Umleiter |

- **Rest bei music=false:** Der Rest von −54 bis −76 dBFS bei 1000 Hz ist kein Leck. Er stammt aus dem laufenden Discord des Nutzers (Call-Ton, RMS −15 dBFS, bei 1000 Hz −65 dBFS), und Discord soll im Clip sein. Belegt ist das mit einer Einzelaufnahme jeder Quelle bei laufendem Ton B: Ton B kam aus keiner Quelle. Darum prüft der Test die Quellenliste (keine Zeile „add … spotify.exe“ und keine für einen Umleiter) und „mindestens 30 dB unter music=true“, keine feste Schwelle.
- **Geräte und Strom:** Ton A lief auf „Steam Streaming Speakers“, Standardgerät war „System (TC-HELICON GoXLR)“. Der Strom über `clipAudioRead` alle 40 ms lag bei 383 995–384 690 Byte/s (Soll 384 000).
- **Verzögerung:** Tonstart (Kind des Discord-Prozesses) bis PCM im Renderer: 126–177 ms, im Mittel 148 ms. Darin stecken ~33 ms Windows-Ausgabeweg und 100 ms fester Nachlauf des Helfers. Das Worklet hält danach genau 150 ms (worklet.test: 153 ms). Zusammen sind das ≈ 255 ms hinter dem Hören; das Mikrofon liegt 250 ms + Eingabepuffer hinter dem Sprechen.
- **Bekannte Grenze aus Karte A:** Startet Spotify als Kind eines schon aufgenommenen Prozesses, können bis zu 2 s Musik in den Clip rutschen, bis der nächste Durchgang den Baum herausnimmt.
