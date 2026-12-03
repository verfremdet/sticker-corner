/*
 * Stellt im Ende-zu-Ende-Test „Discord“ dar: lädt clipNative.ts (gebündelt) und startet den Helfer mit
 * --include-tree <eigene PID>. Die Testtöne startet der Test-Prozess daneben (Geschwister, nicht im Baum) –
 * genau wie Spotify neben Discord. Nur der Ton für die Verzögerungsmessung läuft als eigenes Kind (wie Discords Stimmen).
 * Befehle per IPC (fork): { cmd: "measure", music, ms } und { cmd: "latency", tone, device, runs }.
 */
import { pathToFileURL } from "url";
import { goertzelDb, rmsDb, startTone, toMono, sleep } from "./lib.mjs";

const native = await import(pathToFileURL(process.argv[2]).href);

async function collect(ms, onRead) {
    const parts = []; const t0 = Date.now();
    while (Date.now() - t0 < ms) { await sleep(40); const d = native.clipAudioRead(); const at = Date.now(); if (d?.length) { parts.push(Buffer.from(d)); onRead?.(at, d.length); } } // wie der Renderer: alle 40 ms
    const all = Buffer.concat(parts);
    return { st: new Float32Array(all.buffer, all.byteOffset, all.length / 4), secs: (Date.now() - t0) / 1000 };
}

async function measure({ music, ms }) {
    const start = await native.clipAudioStart(null, { music });
    if (!start.ok) return { start };
    await sleep(2600); native.clipAudioRead();               // Abtast-Durchgang abwarten (alle 2 s), Vorlauf verwerfen
    const { st, secs } = await collect(ms);
    const sources = [...native.clipAudioSources().values()];
    native.clipAudioStop();
    const mono = toMono(st);
    return { start, a: goertzelDb(mono, 440), b: goertzelDb(mono, 1000), rms: rmsDb(mono), bytesPerSec: st.length * 4 / secs, sources };
}

/** Wann liegt ein Ton aus dem eigenen Baum (wie Discords Stimmen) im gelesenen PCM? */
async function latency({ tone, device, runs }) {
    const HZ = 2750, BLOCK = 240;                              // 5 ms-Blöcke; 2750 Hz liegt abseits von Stimme/Musik-Grundtönen
    const start = await native.clipAudioStart(null, { music: false });
    if (!start.ok) return { start };
    await sleep(2600); native.clipAudioRead();
    const out = [];
    for (let i = 0; i < runs; i++) {
        const reads = []; let frames = 0, tPlay = 0, p = null;
        const t0 = Date.now();
        const col = collect(1600, (at, bytes) => { frames += bytes / 8; reads.push({ at, end: frames }); });
        await sleep(400);
        p = await startTone(tone, { hz: HZ, device, ampDb: -20, secs: 1 }); tPlay = Date.now();
        const { st } = await col; p.proc.kill();
        const mono = toMono(st);
        let k = -1;
        // Anfang = erster von 6 Blöcken in Folge über −32 dBFS (der Testton ist gleichmäßig, Zischlaute im Call nicht)
        const hot = j => goertzelDb(mono.subarray(j, j + BLOCK), HZ) > -32;
        for (let j = 0; j + BLOCK * 4 <= mono.length; j += BLOCK / 2) if ([0, 1, 2, 3, 4, 5].every(q => hot(j + q * BLOCK / 2))) { k = j; break; }
        if (k < 0) { out.push(null); continue; }
        const r = reads.find(x => x.end > k);
        out.push({ arrivalMs: r.at - tPlay, waitedInMainMs: (r.end - k) / 48 });
        await sleep(300);
    }
    native.clipAudioStop();
    return { start, runs: out };
}

process.on("message", async m => {
    try {
        if (m.cmd === "measure") process.send({ ok: true, r: await measure(m) });
        else if (m.cmd === "latency") process.send({ ok: true, r: await latency(m) });
        else if (m.cmd === "exit") { native.clipAudioStop(); setTimeout(() => process.exit(0), 300); }
    } catch (e) { process.send({ ok: false, error: String(e?.stack ?? e) }); }
});
process.send({ ready: true });
