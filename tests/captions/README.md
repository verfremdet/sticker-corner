# Tests Live-Untertitel

```
node tests/captions/build.mjs <Vencord-Ordner mit node_modules>
node tests/captions/core.test.mjs     # Ton-Puffer, 48k→16k, WAV, Halluzinationsfilter, Äußerungen je Person, Zustimmungs-Fenster (inkl. 300 Zufallsläufe), eigene Stimme mit fremdem Ton, Kurzfassung (28)
node tests/captions/native.test.mjs   # Hauptprozess: Schalter gegen whisper.cpp b5907 (whisper-b5907-flags.json), whisper-server nachgebaut, Puffer der anderen, Ollama nachgebaut, ohne Ollama-Cloud-Modelle, echtes Laden + SHA-256 + Entpacken (13)
node tests/captions/flow.test.mjs     # Ablauf mit nachgebautem Discord: Hinweis, ✅/❌, Zurücknehmen, Löschen, Geheimchat, Kachel, Protokoll, Verlassen mitten im Satz, Neustart im Nachlauf, eigene Stimme mit fremdem Ton, ✅ zurücknehmen nach dem Ende (19)
```

Optional, startet echte Programme (nicht im Standardlauf):

- `CAPTIONS_REAL_WHISPER=1 CAPTIONS_WAV=<16-kHz-mono-WAV> node tests/captions/native.test.mjs` – lädt whisper.cpp + Modell base, startet whisper-server.exe einmal mit unseren Schaltern + `--help` (kein „unknown argument“) und erkennt die WAV. Eine Test-WAV macht Windows selbst: PowerShell `System.Speech.Synthesis.SpeechSynthesizer` mit `SpeechAudioFormatInfo(16000, Sixteen, Mono)`.
- `CAPTIONS_HELPER=1 node tests/captions/native.test.mjs` – startet vos-clip-audio.exe und prüft, dass der Puffer mit der Uhr mitläuft.

Noch nicht geprüft: ein echter Discord-Call (Kachel-Selektor `data-selenium-video-tile`, Zeitversatz zwischen „spricht“ und Ton).
