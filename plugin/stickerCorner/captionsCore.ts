/*
 * Live-Untertitel – reine Logik ohne Discord und ohne Electron (läuft im Hauptprozess, im Renderer und in den Tests).
 *  - PcmRing: Ton 16 kHz mono mit Wanduhr-Zeit je Probe (Date.now in ms), Ausschnitt nach Zeit
 *  - Decimator: 48 kHz Stereo (f32, verschachtelt) → 16 kHz mono mit Tiefpass
 *  - wav16: PCM16-WAV für Whisper
 *  - Segmenter: macht aus Discords „spricht“-Anzeige Äußerungen je Person, entscheidet, was mitgeschrieben werden darf
 *  - cleanText: typische Whisper-Halluzinationen bei Stille („Untertitel im Auftrag des ZDF“) verwerfen
 *  - summarize: Kurzfassung ohne KI (Kernsätze, Redeanteile, Themen)
 */

export const SR = 16000;

// ---------- Ton-Puffer ----------

export class PcmRing {
    readonly buf: Float32Array;
    /** geschriebene Proben insgesamt */
    total = 0;
    /** Wanduhr-Zeit (ms) von Probe 0; null = noch nichts da */
    t0: number | null = null;

    constructor(seconds: number) { this.buf = new Float32Array(Math.round(seconds * SR)); }

    /**
     * Proben anhängen. endMs = Wanduhr-Zeit, zu der die letzte Probe endet (ohne Leitungs-Verzögerung).
     * Kommt ein Stück später an als gedacht (Pipe, Zeitgeber), bleibt der frühere Bezug – nur echte Lücken
     * (über 400 ms, z. B. Ton-Ausfall) setzen ihn neu.
     */
    push(samples: Float32Array, endMs: number) {
        const n = samples.length;
        if (!n) return;
        const cand = endMs - (this.total + n) / SR * 1000;
        if (this.t0 == null || cand < this.t0 || cand - this.t0 > 400) this.t0 = cand;
        const L = this.buf.length;
        let pos = this.total % L;
        let off = n > L ? n - L : 0;
        while (off < n) {
            const k = Math.min(n - off, L - pos);
            this.buf.set(samples.subarray(off, off + k), pos);
            off += k; pos = (pos + k) % L;
        }
        this.total += n;
    }

    /** Wanduhr-Zeit (ms), bis zu der Ton da ist */
    get endMs(): number | null { return this.t0 == null ? null : this.t0 + this.total / SR * 1000; }

    /** Ausschnitt [fromMs, toMs) – auf das Vorhandene gekürzt; null = nichts davon im Puffer */
    slice(fromMs: number, toMs: number): Float32Array | null {
        if (this.t0 == null) return null;
        const L = this.buf.length;
        const first = Math.max(0, this.total - L);
        let a = Math.round((fromMs - this.t0) / 1000 * SR), b = Math.round((toMs - this.t0) / 1000 * SR);
        a = Math.max(a, first); b = Math.min(b, this.total);
        if (b - a < SR / 10) return null;
        const out = new Float32Array(b - a);
        for (let i = 0; i < out.length; i++) out[i] = this.buf[(a + i) % L];
        return out;
    }

    clear() { this.total = 0; this.t0 = null; this.buf.fill(0); }
}

// ---------- 48 kHz Stereo → 16 kHz mono ----------

/** Gefensterter Sinc-Tiefpass (Grenze 7 kHz bei 48 kHz), dann jede dritte Probe – genau 48000/3 = 16000 */
export class Decimator {
    private taps: Float32Array;
    private hist: Float32Array;
    private phase = 0;
    constructor() {
        const N = 47, fc = 7000 / 48000;
        const t = new Float32Array(N);
        let sum = 0;
        for (let i = 0; i < N; i++) {
            const m = i - (N - 1) / 2;
            const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
            const w = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (N - 1));
            t[i] = sinc * w; sum += t[i];
        }
        for (let i = 0; i < N; i++) t[i] /= sum;
        this.taps = t;
        this.hist = new Float32Array(N);
    }
    /** stereo = f32 verschachtelt L,R,L,R …; Rest-Phase bleibt zwischen Aufrufen erhalten */
    process(stereo: Float32Array): Float32Array {
        const frames = stereo.length >> 1, N = this.taps.length;
        const out = new Float32Array(Math.ceil((frames + this.phase) / 3) + 1);
        let o = 0;
        const h = this.hist, taps = this.taps;
        for (let f = 0; f < frames; f++) {
            h.copyWithin(0, 1);
            h[N - 1] = (stereo[2 * f] + stereo[2 * f + 1]) * 0.5;
            if (this.phase === 0) {
                let acc = 0;
                for (let k = 0; k < N; k++) acc += h[k] * taps[k];
                out[o++] = acc;
            }
            this.phase = (this.phase + 1) % 3;
        }
        return out.subarray(0, o);
    }
}

// ---------- WAV ----------

export function wav16(pcm: Float32Array, rate = SR): Uint8Array {
    const n = pcm.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE");
    str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, "data"); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
        const s = Math.max(-1, Math.min(1, pcm[i]));
        v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Uint8Array(buf);
}

/** Lautheit in dBFS (Effektivwert) */
export function rmsDb(pcm: Float32Array): number {
    let s = 0;
    for (let i = 0; i < pcm.length; i++) s += pcm[i] * pcm[i];
    return pcm.length ? 10 * Math.log10(s / pcm.length + 1e-12) : -120;
}

/** Leiser als das: kein Wort drin (Whisper erfindet bei Stille gern Sätze) */
export const SILENT_DB = -55;

/** Auf feste Lautheit bringen (Spitze 0,9) – leise Stimmen erkennt Whisper sonst schlechter */
export function normalize(pcm: Float32Array): Float32Array {
    let peak = 0;
    for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
    if (peak < 1e-4 || peak > 0.9) return pcm;
    const g = Math.min(20, 0.9 / peak); // höchstens +26 dB, sonst wird Rauschen zur Stimme
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] * g;
    return out;
}

// ---------- Text ----------

/** Ganze Ausgaben, die Whisper bei Stille, Musik oder Rauschen erfindet */
const HALLUCINATIONS: RegExp[] = [
    /untertitel(ung)? (der|von|im auftrag|durch|by)/i,
    /amara\.org/i,
    /^(vielen )?dank (fürs|für's|für das|für ihre|für eure) (zu(schauen|sehen|hören)|aufmerksamkeit)/i,
    /^(thanks?|thank you) (so much )?for (watching|listening)/i,
    /^(bis zum nächsten mal|tschüss|ciao)[.!]*$/i,
    /^(please )?subscribe/i,
    /abonnier(t|en)/i,
    /\b(swr|zdf|ard|wdr|ndr|mdr|funk) 20\d\d\b/i,
    /copyright/i,
    /^(ähm?|äh|hmm*|mhm|uh+|um+)[.!?]*$/i,
];

/** Bereinigt eine Whisper-Ausgabe; "" = nichts Brauchbares (Stille, Geräusch, Halluzination) */
export function cleanText(raw: string): string {
    let t = String(raw ?? "")
        .replace(/\[(BLANK_AUDIO|MUSIC|NOISE|SOUND|Musik|Geräusch|Applaus|Lachen|Stille|silence|inaudible)[^\]]*\]/gi, " ")
        .replace(/\((Musik|music|Lachen|laughs?|Applaus|applause|Stille|silence|Geräusche?|noise|inaudible|unverständlich)[^)]*\)/gi, " ")
        .replace(/\*[^*]{0,40}\*/g, " ")
        .replace(/♪+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!t || !/[\p{L}\p{N}]/u.test(t)) return "";
    if (HALLUCINATIONS.some(r => r.test(t))) return "";
    // dieselbe Wendung drei Mal und öfter hintereinander (Whisper hängt sich auf) → einmal
    t = t.replace(/(\b[^.!?]{3,60}?[.!?]?)(?:\s*\1){2,}/gi, "$1");
    return t;
}

// ---------- Äußerungen je Person ----------

export interface SegConfig {
    /** so lange Pause gehört noch zur selben Äußerung */
    gapMs: number;
    /** längere Äußerungen werden hier geschnitten (Whisper bleibt schnell, Untertitel bleiben kurz) */
    maxMs: number;
    /** Ton vor dem „spricht“ und danach mitnehmen (Discords Anzeige ist etwas verzögert) */
    preMs: number;
    postMs: number;
    /** Zwischenstand alle … ms, solange jemand spricht */
    interimEveryMs: number;
    /** kürzer: kein Wort (Räuspern, Klick) */
    minMs: number;
    /** spricht jemand ohne Zustimmung so lange mit, wird das Stück nicht mitgeschrieben (sein Ton steckt mit drin) */
    foreignMs: number;
    /** Verzögerung des Ton-Puffers gegenüber der Uhr */
    latencyMs: number;
}

export const DEFAULT_SEG: SegConfig = { gapMs: 700, maxMs: 14000, preMs: 350, postMs: 450, interimEveryMs: 2500, minMs: 450, foreignMs: 300, latencyMs: 150 };

export type Source = "self" | "remote";
export interface Job { kind: "interim" | "final"; source: Source; userId: string; uttId: number; fromMs: number; toMs: number; }
export interface Dropped { userId: string; uttId: number; reason: "foreign" | "overlap" | "short" | "consent"; }

interface Utt { id: number; userId: string; start: number; spokenMs: number; onSince: number | null; lastOff: number; lastInterim: number; /** Fortsetzung nach einem Schnitt: ohne Vorlauf, sonst käme das Ende des vorigen Stücks doppelt */ cont?: boolean; }

/**
 * Discords „spricht“ (SpeakingStore) je Person → Äußerungen.
 * Der Ton der anderen kommt gemischt (ein Strom); eigene Stimme kommt getrennt vom Mikrofon.
 * Regeln: Wer nicht zugestimmt hat, wird nie mitgeschrieben – und spricht er in ein fremdes Stück hinein, fällt auch
 * dieses weg (sein Ton wäre drin). Reden zwei gleichzeitig, bekommt das Stück, wer mehr gesprochen hat (der Text des
 * anderen steckt darin, ein zweites Mal käme er doppelt).
 */
export class Segmenter {
    private open = new Map<string, Utt>();
    /** Sprech-Zeiten je Person (für Überlappungen), [an, aus|null] */
    private spans = new Map<string, [number, number | null][]>();
    private nextId = 1;
    readonly dropped: Dropped[] = [];
    cfg: SegConfig;

    constructor(public selfId: string, private consent: (userId: string) => boolean, cfg: Partial<SegConfig> = {}) {
        this.cfg = { ...DEFAULT_SEG, ...cfg };
    }

    private src = (userId: string): Source => userId === this.selfId ? "self" : "remote";

    speaking(userId: string, on: boolean, now: number) {
        const list = this.spans.get(userId) ?? [];
        const last = list[list.length - 1];
        if (on) {
            if (last && last[1] == null) return; // schon an
            list.push([now, null]);
            this.spans.set(userId, list);
            const u = this.open.get(userId);
            if (u && now - u.lastOff <= this.cfg.gapMs) { u.onSince = now; return; }
            this.open.set(userId, { id: this.nextId++, userId, start: now, spokenMs: 0, onSince: now, lastOff: now, lastInterim: now });
        } else {
            if (!last || last[1] != null) return; // schon aus
            last[1] = now;
            const u = this.open.get(userId);
            if (u && u.onSince != null) { u.spokenMs += now - u.onSince; u.onSince = null; u.lastOff = now; }
        }
    }

    /** Wie lange hat userId in [a, b) gesprochen (ms) */
    spokeIn(userId: string, a: number, b: number, now: number): number {
        let s = 0;
        for (const [on, off] of this.spans.get(userId) ?? []) {
            const e = off ?? now;
            s += Math.max(0, Math.min(e, b) - Math.max(on, a));
        }
        return s;
    }

    /** Darf der Ton dieses Stücks [a, b) für userId mitgeschrieben werden? */
    private verdict(userId: string, a: number, b: number, now: number): Dropped["reason"] | null {
        if (!this.consent(userId)) return "consent";
        if (this.src(userId) === "self") return null;
        const mine = this.spokeIn(userId, a, b, now);
        for (const other of this.spans.keys()) {
            if (other === userId || other === this.selfId) continue;
            const theirs = this.spokeIn(other, a, b, now);
            if (!theirs) continue;
            if (!this.consent(other) && theirs >= this.cfg.foreignMs) return "foreign";
            if (!this.consent(other) || theirs < mine * 0.6) continue;
            // Der andere redet in diesem Stück viel mit: Wer insgesamt länger am Stück redet, bekommt den Text (bei Gleichstand fest nach ID)
            const full = this.fullSpans(other, a, b, now);
            if (full > mine || (full === mine && other < userId)) return "overlap";
        }
        return null;
    }

    /** Gesamtlänge aller Sprech-Zeiten von userId, die [a, b) berühren */
    private fullSpans(userId: string, a: number, b: number, now: number): number {
        let s = 0;
        for (const [on, off] of this.spans.get(userId) ?? []) {
            const e = off ?? now;
            if (e > a && on < b) s += e - on;
        }
        return s;
    }

    private spoken(u: Utt, now: number) { return u.spokenMs + (u.onSince != null ? now - u.onSince : 0); }

    /** Regelmäßig aufrufen (z. B. alle 250 ms): fertige Äußerungen → final, laufende → Zwischenstand */
    tick(now: number): Job[] {
        const jobs: Job[] = [];
        const c = this.cfg;
        for (const u of [...this.open.values()]) {
            const speaking = u.onSince != null;
            const ended = !speaking && now - u.lastOff > c.gapMs;
            const tooLong = now - u.start >= c.maxMs;
            if (ended || tooLong) {
                const { id, start, cont } = u;
                // Schnitt mitten im Sprechen: bis dahin, wo der Ton schon im Puffer ist; das nächste Stück schließt genau dort an
                const end = ended ? u.lastOff : now - c.latencyMs;
                const spokenMs = this.spoken(u, now);
                if (ended) this.open.delete(u.userId);
                else { u.id = this.nextId++; u.start = end; u.cont = true; u.spokenMs = 0; if (u.onSince != null) u.onSince = now; u.lastInterim = now; }
                const why = spokenMs < c.minMs ? "short" : this.verdict(u.userId, start, end, now);
                if (why) { this.dropped.push({ userId: u.userId, uttId: id, reason: why }); continue; }
                jobs.push({ kind: "final", source: this.src(u.userId), userId: u.userId, uttId: id, fromMs: cont ? start : start - c.preMs, toMs: ended ? end + c.postMs : end });
                continue;
            }
            if (now - u.lastInterim >= c.interimEveryMs && now - u.start >= 1500 && this.spoken(u, now) >= c.minMs) {
                u.lastInterim = now;
                if (this.verdict(u.userId, u.start, now, now)) continue;
                jobs.push({ kind: "interim", source: this.src(u.userId), userId: u.userId, uttId: u.id, fromMs: u.cont ? u.start : u.start - c.preMs, toMs: now - c.latencyMs });
            }
        }
        // alte Sprech-Zeiten wegräumen (2 min reichen für jede Überlappung)
        for (const [id, list] of this.spans) {
            const keep = list.filter(([, off]) => off == null || now - off < 120_000);
            if (keep.length) this.spans.set(id, keep); else this.spans.delete(id);
        }
        return jobs;
    }

    /** Alles Laufende abschließen (Call verlassen, Untertitel aus) */
    flush(now: number): Job[] {
        for (const id of [...this.spans.keys()]) this.speaking(id, false, now);
        return this.tick(now + this.cfg.gapMs + 1);
    }

    /** Person zieht Zustimmung zurück / geht: offene Äußerung verwerfen */
    forget(userId: string) { this.open.delete(userId); }

    get openCount() { return this.open.size; }
}

// ---------- Kurzfassung ohne KI ----------

export interface Line { userId: string; name: string; startMs: number; endMs: number; text: string; }

const STOP = new Set((
    "der die das den dem des ein eine einer eines einem einen und oder aber doch denn weil dass daß wenn als wie so " +
    "ich du er sie es wir ihr mich dich sich uns euch mir dir ihm ihn ihnen mein dein sein unser euer kein keine nicht nur auch noch schon " +
    "ist bin bist sind seid war waren hat habe hast haben hatte hatten wird werden wurde wäre würde kann kannst können muss müssen soll sollen " +
    "will wollen mal ja nein ne nee okay ok also halt eben jetzt dann da hier dort was wer wo wann warum wieso man mit von zu zum zur " +
    "auf aus bei nach vor für über unter an am im in ins um bis durch gegen ohne gibt gerade einfach echt ganz sehr mehr viel alles nichts " +
    "the a an and or but if so to of in on at for with is are was were be been it this that you i we they he she my your our not just " +
    "do does did have has had can could will would should yeah yes no oh like really what when where who how why there here then than"
).split(" "));

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu) ?? [];

export interface Summary { minutes: number; speakers: { name: string; words: number; share: number; }[]; points: string[]; topics: string[]; }

/** Redeanteile, häufige Themenwörter und die 3–7 aussagekräftigsten Sätze in zeitlicher Reihenfolge */
export function summarize(lines: Line[]): Summary {
    if (!lines.length) return { minutes: 0, speakers: [], points: [], topics: [] };
    const minutes = Math.max(1, Math.round((lines[lines.length - 1].endMs - lines[0].startMs) / 60000));
    const per = new Map<string, number>();
    const freq = new Map<string, number>();
    let total = 0;
    for (const l of lines) {
        const w = words(l.text);
        per.set(l.name, (per.get(l.name) ?? 0) + w.length);
        total += w.length;
        for (const x of w) if (x.length > 2 && !STOP.has(x) && !/^\d+$/.test(x)) freq.set(x, (freq.get(x) ?? 0) + 1);
    }
    const speakers = [...per].map(([name, n]) => ({ name, words: n, share: total ? n / total : 0 })).sort((a, b) => b.words - a.words);
    const topics = [...freq].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([w]) => w);
    // Sätze nach Gewicht ihrer Themenwörter, lange Sätze nicht bevorzugen (geteilt durch Wurzel der Länge)
    const sentences: { i: number; text: string; name: string; score: number; }[] = [];
    lines.forEach((l, li) => {
        for (const s of l.text.split(/(?<=[.!?])\s+/)) {
            const w = words(s);
            if (w.length < 5) continue;
            const score = w.reduce((a, x) => a + (STOP.has(x) ? 0 : Math.log(1 + (freq.get(x) ?? 0))), 0) / Math.sqrt(w.length);
            sentences.push({ i: li, text: s.trim(), name: l.name, score });
        }
    });
    const want = Math.max(3, Math.min(7, Math.round(sentences.length / 8)));
    const points = sentences.sort((a, b) => b.score - a.score).slice(0, want).sort((a, b) => a.i - b.i).map(s => s.name + ": " + s.text);
    return { minutes, speakers, points, topics };
}

const hhmm = (ms: number) => { const d = new Date(ms); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };

/** Protokoll als Text (Kopieren, Datei) */
export function transcriptText(lines: Line[]): string {
    return lines.map(l => "[" + hhmm(l.startMs) + "] " + l.name + ": " + l.text).join("\n");
}
