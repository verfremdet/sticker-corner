// Kern der Live-Untertitel: Ton-Puffer, Umrechnung 48k→16k, WAV, Filter, Äußerungen je Person, Kurzfassung
import assert from "assert/strict";
import { pathToFileURL } from "url";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const C = await import(pathToFileURL(join(here, "out/core.mjs")).href);
const results = [];
async function t(name, fn) { try { await fn(); results.push("OK   " + name); } catch (e) { results.push("FAIL " + name + ": " + e.message); } }
const SR = 16000;
const ramp = (n, start) => Float32Array.from({ length: n }, (_, i) => (start + i) / 1e6);

await t("PcmRing: Ausschnitt nach Uhrzeit trifft die richtigen Proben", () => {
  const r = new C.PcmRing(10);
  // 3 Stücke à 100 ms, das letzte endet bei t=10_300 ms → Probe 0 bei 10_000 ms
  r.push(ramp(1600, 0), 10_100); r.push(ramp(1600, 1600), 10_200); r.push(ramp(1600, 3200), 10_300);
  assert.equal(r.t0, 10_000);
  const s = r.slice(10_050, 10_250); // Proben 800 … 4000
  assert.equal(s.length, 3200);
  assert.equal(Math.round(s[0] * 1e6), 800);
  assert.equal(Math.round(s[3199] * 1e6), 3999);
});
await t("PcmRing: zu spät ankommendes Stück verschiebt den Zeitbezug nicht, echte Lücke (>400 ms) schon", () => {
  const r = new C.PcmRing(10);
  r.push(ramp(1600, 0), 1100); // t0 = 1000
  r.push(ramp(1600, 1600), 1350); // 150 ms zu spät (Pipe) → t0 bleibt
  assert.equal(r.t0, 1000);
  r.push(ramp(1600, 3200), 1250 + 60); // wieder pünktlich-ish (früher als gedacht) → t0 sinkt nicht unter echt
  assert.ok(r.t0 <= 1010);
  r.push(ramp(1600, 4800), 3000); // Ausfall: 1,5 s Lücke → neu bezogen
  assert.ok(r.t0 > 1400, "t0=" + r.t0);
});
await t("PcmRing: Umlauf – Ältestes ist weg, Neuestes korrekt", () => {
  const r = new C.PcmRing(1); // 16000 Proben
  for (let k = 0; k < 30; k++) r.push(ramp(1600, k * 1600), 100 * (k + 1));
  assert.equal(r.total, 48000);
  assert.equal(r.slice(0, 1000), null); // längst überschrieben
  const s = r.slice(2900, 3000);
  assert.equal(Math.round(s[0] * 1e6), 46400);
  assert.equal(Math.round(s[s.length - 1] * 1e6), 47999);
});
await t("Decimator: 1 kHz bleibt, 10 kHz (über 8 kHz) wird stark gedämpft, Länge /3", () => {
  const sine = (f, n) => { const a = new Float32Array(n * 2); for (let i = 0; i < n; i++) { const v = 0.5 * Math.sin(2 * Math.PI * f * i / 48000); a[2 * i] = v; a[2 * i + 1] = v; } return a; };
  const rms = x => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
  const d1 = new C.Decimator(); const lo = d1.process(sine(1000, 48000));
  assert.equal(lo.length, 16000);
  const d2 = new C.Decimator(); const hi = d2.process(sine(10000, 48000));
  const loDb = 20 * Math.log10(rms(lo.subarray(100)) / (0.5 / Math.SQRT2));
  const hiDb = 20 * Math.log10(rms(hi.subarray(100)) / (0.5 / Math.SQRT2));
  assert.ok(loDb > -0.5, "1 kHz " + loDb.toFixed(2) + " dB");
  assert.ok(hiDb < -40, "10 kHz " + hiDb.toFixed(1) + " dB");
  // Stückweise = am Stück (Zustand bleibt zwischen Aufrufen)
  const d3 = new C.Decimator(), d4 = new C.Decimator(), s = sine(1000, 4801);
  const whole = d3.process(s);
  const parts = [d4.process(s.subarray(0, 2 * 1001)), d4.process(s.subarray(2 * 1001, 2 * 3500)), d4.process(s.subarray(2 * 3500))];
  const joined = Float32Array.from(parts.flatMap(p => [...p]));
  assert.equal(joined.length, whole.length);
  assert.ok(joined.every((v, i) => Math.abs(v - whole[i]) < 1e-6));
});
await t("wav16: Kopf 16 kHz mono 16 bit, Länge stimmt, Werte begrenzt", () => {
  const w = C.wav16(Float32Array.from([0, 0.5, -1, 2]));
  const v = new DataView(w.buffer);
  assert.equal(String.fromCharCode(...w.subarray(0, 4)), "RIFF");
  assert.equal(v.getUint32(24, true), 16000); assert.equal(v.getUint16(22, true), 1); assert.equal(v.getUint16(34, true), 16);
  assert.equal(v.getUint32(40, true), 8); assert.equal(w.length, 52);
  assert.equal(v.getInt16(46, true), 16383); assert.equal(v.getInt16(48, true), -32768); assert.equal(v.getInt16(50, true), 32767);
});
await t("cleanText: Whisper-Halluzinationen bei Stille fallen weg, echter Text bleibt", () => {
  for (const h of ["Untertitel im Auftrag des ZDF für funk, 2017", "Untertitel der Amara.org-Community", "Vielen Dank fürs Zuschauen!", "Thank you for watching.", "[BLANK_AUDIO]", "(Musik)", "*Musik*", "♪♪", "Ähm.", "SWR 2021", "..."])
    assert.equal(C.cleanText(h), "", h);
  assert.equal(C.cleanText(" Wir treffen uns morgen um acht. [BLANK_AUDIO] "), "Wir treffen uns morgen um acht.");
  assert.equal(C.cleanText("Ja genau. Ja genau. Ja genau. Ja genau."), "Ja genau.");
  assert.equal(C.cleanText("Danke, dass du das erklärt hast."), "Danke, dass du das erklärt hast.");
});

// ---- Äußerungen ----
const ME = "me", A = "a", B = "b", X = "x"; // X hat nicht zugestimmt
const mk = (cfg) => new C.Segmenter(ME, id => id !== X, cfg);
/** Ablauf in 50-ms-Schritten: events = [[ms, user, on]]; gibt alle Jobs zurück */
function run(seg, events, until) {
  const jobs = []; let i = 0;
  events.sort((p, q) => p[0] - q[0]);
  for (let now = 0; now <= until; now += 50) {
    while (i < events.length && events[i][0] <= now) { seg.speaking(events[i][1], events[i][2], now); i++; }
    jobs.push(...seg.tick(now).map(j => ({ ...j, at: now })));
  }
  return jobs;
}
const finals = js => js.filter(j => j.kind === "final");

await t("Segmenter: eine Äußerung → ein Endstück mit Vor- und Nachlauf, nach der Pause", () => {
  const seg = mk(); const js = run(seg, [[1000, A, true], [4000, A, false]], 8000);
  const f = finals(js);
  assert.equal(f.length, 1);
  assert.deepEqual([f[0].userId, f[0].source, f[0].fromMs, f[0].toMs], [A, "remote", 650, 4400]); // Nachlauf bis „jetzt − 350 ms“
  assert.ok(f[0].at > 4700 && f[0].at <= 4800, "kommt nach " + f[0].at);
});
await t("Segmenter: kurze Pause (< 700 ms) gehört zur selben Äußerung", () => {
  const seg = mk(); const f = finals(run(seg, [[0, A, true], [1000, A, false], [1500, A, true], [2500, A, false]], 5000));
  assert.equal(f.length, 1); assert.equal(f[0].toMs, 2900);
});
await t("Segmenter: ohne Zustimmung wird nichts erkannt", () => {
  const seg = mk(); const js = run(seg, [[0, X, true], [3000, X, false]], 5000);
  assert.equal(js.length, 0);
  assert.equal(seg.dropped[0].reason, "consent");
});
await t("Segmenter: spricht jemand ohne Zustimmung hinein, fällt das ganze Stück weg (auch Zwischenstände)", () => {
  const seg = mk(); const js = run(seg, [[0, A, true], [5000, A, false], [2000, X, true], [2600, X, false]], 8000);
  assert.equal(finals(js).length, 0);
  assert.ok(!js.some(j => j.kind === "interim" && j.at >= 2300 && j.at < 5000), "kein Zwischenstand mit fremder Stimme");
  assert.ok(seg.dropped.some(d => d.userId === A && d.reason === "foreign"));
});
await t("Segmenter: auch ein kurzer Einwurf ohne Zustimmung (200 ms) lässt das ganze Stück wegfallen", () => {
  const seg = mk(); const f = finals(run(seg, [[0, A, true], [4000, A, false], [2000, X, true], [2200, X, false]], 6000));
  assert.equal(f.length, 0);
  assert.ok(seg.dropped.some(d => d.userId === A && d.reason === "foreign"));
});
await t("Segmenter: sprach kurz davor jemand ohne Zustimmung, wird der Vorlauf gekappt (sein Ton geht nicht mit)", () => {
  // X bis 1000, A ab 1100: Xs Ton reicht geschätzt bis 1000 + 450 → das Fenster von A beginnt frühestens dort
  const seg = mk(); const f = finals(run(seg, [[0, X, true], [1000, X, false], [1100, A, true], [4000, A, false]], 7000));
  assert.equal(f.length, 1);
  assert.equal(f[0].fromMs, 1450); assert.equal(f[0].toMs, 4400);
});
await t("Segmenter: fängt kurz danach jemand ohne Zustimmung an, wird der Nachlauf gekappt", () => {
  // A bis 3000, X ab 3200: Xs Ton beginnt geschätzt bei 3200 − 350 → das Fenster von A endet spätestens dort
  const seg = mk(); const f = finals(run(seg, [[0, A, true], [3000, A, false], [3200, X, true], [5000, X, false]], 7000));
  assert.equal(f.length, 1);
  assert.equal(f[0].fromMs, -350); assert.equal(f[0].toMs, 2850);
});
await t("Segmenter: bleibt nach dem Kappen zu wenig übrig, fällt das Stück weg", () => {
  // A spricht nur 600 ms, X direkt davor und danach → fast alles von A läge in Xs Vor-/Nachlauf
  const seg = mk(); const f = finals(run(seg, [[0, X, true], [1000, X, false], [1050, A, true], [1650, A, false], [1700, X, true], [3000, X, false]], 6000));
  assert.equal(f.length, 0);
});
await t("Segmenter: 300 Zufallsläufe – kein Fenster an Whisper berührt je den Ton von jemandem ohne Zustimmung", () => {
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let jobsChecked = 0;
  for (let k = 0; k < 300; k++) {
    const seg = mk(); const ev = []; const xSpans = [];
    for (const id of [A, B, X, ME]) {
      let tt = 50 * Math.floor(rnd() * 40);
      while (tt < 30000) {
        const len = 50 * (4 + Math.floor(rnd() * 80));
        ev.push([tt, id, true], [tt + len, id, false]);
        if (id === X) xSpans.push([tt - 350, tt + len + 450]);
        tt += len + 50 * (2 + Math.floor(rnd() * (id === X ? 200 : 60))); // X redet seltener, sonst bleibt kaum ein Stück übrig
      }
    }
    for (const j of run(seg, ev, 36000).concat(seg.flush(36000))) {
      jobsChecked++; // auch die eigene Stimme: über Lautsprecher steckt fremder Ton im Mikrofon
      for (const [lo, hi] of xSpans) assert.ok(j.toMs <= lo || j.fromMs >= hi, "Lauf " + k + ": Fenster " + j.fromMs + "–" + j.toMs + " berührt X " + lo + "–" + hi);
    }
  }
  assert.ok(jobsChecked > 300, "zu wenige Fenster geprüft: " + jobsChecked);
});
await t("Segmenter: speakingIds nennt nur, wer gerade spricht", () => {
  const seg = mk(); seg.speaking(A, true, 0); seg.speaking(B, true, 0); seg.speaking(B, false, 500);
  assert.deepEqual(seg.speakingIds(), [A]);
  seg.speaking(A, false, 900);
  assert.deepEqual(seg.speakingIds(), []);
});
await t("Segmenter: zwei mit Zustimmung gleichzeitig → nur wer mehr sprach bekommt das Stück (kein doppelter Text)", () => {
  const seg = mk(); const f = finals(run(seg, [[0, A, true], [4000, A, false], [1000, B, true], [2000, B, false]], 7000));
  assert.deepEqual(f.map(j => j.userId), [A]);
  assert.ok(seg.dropped.some(d => d.userId === B && d.reason === "overlap"));
});
await t("Segmenter: zwei reden exakt gleich lang gleichzeitig → genau einer bekommt das Stück", () => {
  const seg = mk(); const f = finals(run(seg, [[0, A, true], [3000, A, false], [0, B, true], [3000, B, false]], 6000));
  assert.equal(f.length, 1);
});
await t("Segmenter: nacheinander reden (Wechsel) → zwei Stücke, je richtig zugeordnet", () => {
  const seg = mk(); const f = finals(run(seg, [[0, A, true], [3000, A, false], [3300, B, true], [6000, B, false]], 9000));
  assert.deepEqual(f.map(j => j.userId), [A, B]);
});
await t("Segmenter: eigene Stimme fällt weg, wenn jemand ohne Zustimmung dazwischen redet (Lautsprecher → sein Ton im Mikrofon)", () => {
  const seg = mk(); const f = finals(run(seg, [[0, ME, true], [3000, ME, false], [500, X, true], [700, X, false]], 6000));
  assert.equal(f.length, 0);
  assert.ok(seg.dropped.some(d => d.userId === ME && d.reason === "foreign"));
});
await t("Segmenter: eigene Stimme – Vor-/Nachlauf wird vor dem Ton von jemandem ohne Zustimmung gekappt", () => {
  const seg = mk(); const f = finals(run(seg, [[0, X, true], [1000, X, false], [1100, ME, true], [4000, ME, false], [4200, X, true], [6000, X, false]], 8000));
  assert.deepEqual(f.map(j => [j.userId, j.source, j.fromMs, j.toMs]), [[ME, "self", 1450, 3850]]);
});
await t("Segmenter: eigene Stimme und jemand mit Zustimmung gleichzeitig → beide behalten ihr Stück (getrennte Quellen)", () => {
  const seg = mk(); const f = finals(run(seg, [[0, ME, true], [3000, ME, false], [0, A, true], [3000, A, false]], 6000));
  assert.deepEqual(f.map(j => j.userId).sort(), [A, ME]);
});
await t("Segmenter: Dauerreden wird nach 14 s geschnitten, Fortsetzung ohne Vorlauf und lückenlos", () => {
  const seg = mk(); const f = finals(run(seg, [[0, A, true], [20000, A, false]], 23000));
  assert.equal(f.length, 2);
  assert.equal(f[0].fromMs, -350); assert.equal(f[0].toMs, 14000 - 350);
  assert.equal(f[1].fromMs, f[0].toMs); assert.equal(f[1].toMs, 20400);
  assert.notEqual(f[0].uttId, f[1].uttId);
});
await t("Segmenter: Zwischenstand etwa alle 2,5 s, solange jemand spricht", () => {
  const seg = mk(); const js = run(seg, [[0, A, true], [9000, A, false]], 11000);
  const im = js.filter(j => j.kind === "interim").map(j => j.at);
  assert.deepEqual(im, [2500, 5000, 7500]);
  assert.ok(js.filter(j => j.kind === "interim").every(j => j.toMs === j.at - 350));
});
await t("Segmenter: Räuspern (< 450 ms) wird verworfen", () => {
  const seg = mk(); const f = finals(run(seg, [[0, A, true], [200, A, false]], 2000));
  assert.equal(f.length, 0); assert.equal(seg.dropped[0].reason, "short");
});
await t("Segmenter: Zustimmung zurückgenommen → laufende Äußerung weg", () => {
  let ok = true; const seg = new C.Segmenter(ME, id => id !== A || ok);
  seg.speaking(A, true, 0); seg.tick(1000);
  ok = false; seg.forget(A);
  seg.speaking(A, false, 3000);
  assert.equal(seg.tick(5000).length, 0);
});
await t("Segmenter: flush schließt Laufendes beim Beenden ab", () => {
  const seg = mk(); seg.speaking(A, true, 0);
  const f = seg.flush(3000);
  // kein Ton nach dem Beenden (der Puffer läuft weiter, die Anzeige nicht mehr) – auch nicht 350 ms davor
  assert.equal(f.length, 1); assert.equal(f[0].kind, "final"); assert.equal(f[0].toMs, 2650);
});

await t("summarize: Redeanteile, Themen, Kernsätze in zeitlicher Reihenfolge", () => {
  const L = (name, s, text) => ({ userId: name, name, startMs: s * 1000, endMs: s * 1000 + 3000, text });
  const lines = [
    L("Noah", 0, "Wir müssen heute das Turnier für Samstag planen."), L("Emil", 10, "Das Turnier startet um acht Uhr, die Anmeldung schließt Freitag."),
    L("Noah", 20, "Okay."), L("Emil", 30, "Für das Turnier brauchen wir noch zwei Spieler und einen Server."),
    L("Noah", 40, "Den Server miete ich heute Abend, dann ist die Planung fertig."), L("Lars", 50, "Ich frage zwei Spieler aus dem Clan für das Turnier."),
  ];
  const s = C.summarize(lines);
  assert.equal(s.speakers[0].name, "Emil");
  assert.ok(Math.abs(s.speakers.reduce((a, x) => a + x.share, 0) - 1) < 1e-9);
  assert.ok(s.topics.includes("turnier"), s.topics.join(","));
  assert.ok(s.points.length >= 3 && s.points.length <= 7);
  const idx = s.points.map(p => lines.findIndex(l => p.endsWith(l.text)));
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b));
  assert.ok(C.transcriptText(lines).split("\n")[0].includes("Noah: Wir müssen"));
});

console.log(results.join("\n"));
const bad = results.filter(r => r.startsWith("FAIL")).length;
console.log("\n" + (results.length - bad) + "/" + results.length + " bestanden");
process.exit(bad ? 1 : 0);
