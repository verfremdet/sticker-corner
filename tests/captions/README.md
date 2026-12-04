# Tests Live-Untertitel

```
node tests/captions/build.mjs <Vencord-Ordner mit node_modules>
node tests/captions/core.test.mjs     # Ton-Puffer, 48k→16k, WAV, Halluzinationsfilter, Äußerungen je Person, Kurzfassung (21)
node tests/captions/native.test.mjs   # Hauptprozess: whisper-server nachgebaut, Puffer der anderen, Ollama nachgebaut, echtes Laden + SHA-256 + Entpacken (11)
node tests/captions/flow.test.mjs     # Ablauf mit nachgebautem Discord: Hinweis, ✅/❌, Zurücknehmen, Löschen, Geheimchat, Kachel, Protokoll (14)
```

Optional, startet echte Programme (nicht im Standardlauf):

- `CAPTIONS_REAL_WHISPER=1 CAPTIONS_WAV=<16-kHz-mono-WAV> node tests/captions/native.test.mjs` – lädt whisper.cpp + Modell base und erkennt die WAV mit dem echten whisper-server.exe.
- `CAPTIONS_HELPER=1 node tests/captions/native.test.mjs` – startet vos-clip-audio.exe und prüft, dass der Puffer mit der Uhr mitläuft.

Noch nicht geprüft: ein echter Discord-Call (Kachel-Selektor `data-selenium-video-tile`, Zeitversatz zwischen „spricht“ und Ton).
