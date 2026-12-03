# vos-clip-audio.exe

Ton-Helfer für den Clip-Hotkey von Sticker Corner (nur Windows). Er nimmt den Ton ganzer Prozessbäume per Prozess-Loopback auf. Das funktioniert **unabhängig vom Ausgabegerät**, also auch bei Discord auf GoXLR „Chat“, wenn „System“ das Standardgerät ist. Alle Quellen mischt er zu einem PCM-Strom.

## Vertrag

```
vos-clip-audio.exe --include-tree <PID> [--exclude-exe spotify.exe,…] [--others on|off]
```

- **stdout:** roh f32le, 48000 Hz, Stereo, verschachtelt, durchgehend (auch Stille, 384 000 Byte/s).
- **stderr:** Zeilen `ready`, `add <pid> <exe>`, `remove <pid>` und `error <text>`.
- **Ende:** wenn stdin geschlossen wird oder das Schreiben auf stdout scheitert, Exit-Code 0.
  - Exit 1: falsche Argumente.
  - Exit 2: Windows älter als Build 19041 oder Prozess-Loopback nicht verfügbar. Das Plugin nutzt dann den alten Weg.
- **Zeitbezug:** Bild k des Stroms gehört zur Zeit „erstes stdout-Byte − 100 ms + k/48000 s“. Der Ausgang hängt fest 100 ms hinter der Uhr, damit späte Pakete noch passen.

## Verhalten

- **Pflicht-Baum:** `--include-tree` wird immer aufgenommen (Discords Haupt-PID).
- **`--others on`:** Dazu kommt jeder Prozess mit einer Audio-Sitzung auf irgendeinem aktiven Ausgabegerät. Geprüft wird alle 2 s und sofort bei jeder neuen Sitzung (IAudioSessionNotification).
- **Nie aufgenommen:** der Helfer selbst, PID 0 (Systemklänge), `audiodg.exe` und Exe-Namen aus `--exclude-exe` (Groß- und Kleinschreibung egal, „.exe“ ist freiwillig).
- **Keine Doppelaufnahme:** Wer im Pflicht-Baum oder im Baum eines anderen Kandidaten steckt, wird nicht zusätzlich aufgenommen. Die Elternkette wird mit Startzeiten geprüft, damit wiederverwendete PIDs keine falschen Eltern ergeben.
- **Schutz vor Spotify im Baum:** Der Prozess-Loopback nimmt immer den ganzen Baum. Steckt in einem Kandidaten-Baum ein ausgeschlossenes Programm oder Discord, bleibt dieser Baum draußen. Ein Beispiel ist `explorer.exe` mit Spotify als Kind. Seine eigenen Klänge fehlen dann, dafür kommt Spotify nicht hinein. Startet ein ausgeschlossenes Programm später in einem schon aufgenommenen Baum, fällt der Baum beim nächsten Durchgang heraus, spätestens nach 2 s.
- **Fehler:** Scheitert eine Quelle, endet nur diese. Sie wird nach 10 s erneut versucht.
- **Mischen:** Jede Quelle wird an ihrem QPC-Zeitstempel in einen 2-s-Ring gemischt. Lücken bleiben Stille, nichts wird zusammengeschoben. Ein Wartezeitgeber gibt alle 10 ms genau so viele Bilder aus, wie die Uhr seitdem vorgerückt ist.

## Bauen

```
node tools/clipAudio/build.mjs [--vencord <Vencord-Ordner mit node_modules>]
```

Das Skript braucht Rust (stable, x86_64-pc-windows-msvc) und den MSVC-Linker. Es baut statisch gelinkt mit `/Brepro` und neutralisierten Pfaden; zwei Builds ergeben dieselbe SHA-256. Danach:

1. Es schreibt `bin/vos-clip-audio.exe`.
2. Es prüft die Importe: keine VC-Redist- oder UCRT-DLLs.
3. Es prüft die Größe: unter 400 KB.
4. Es erzeugt `plugin/stickerCorner/clipAudioBin.ts` mit Base64 und SHA-256.
5. Es bündelt die Datei probeweise mit Vencords esbuild (bundle, platform node, minify) und vergleicht den Hash nach dem Dekodieren.

`src/tone.rs` (`clip-test-tone.exe`) ist nur das Messwerkzeug für `tests/clipAudio/measure.mjs` und wird nicht ausgeliefert. Messwerte stehen in `tests/clipAudio/README.md`.
