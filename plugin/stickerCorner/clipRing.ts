/*
 * Clip-Ringpuffer: nimmt einen MediaStream in kurzen, eigenständigen WebM-Stücken auf (MediaRecorder)
 * und behält nur die letzten Sekunden. Kein Discord-Code hier – wird auch im Testlauf genutzt.
 *
 * Warum Stücke: Ein durchgehender MediaRecorder liefert nur am Anfang einen Kopf und ein Schlüsselbild,
 * mittendrin abgeschnittene Daten lassen sich nicht abspielen. Jedes Stück ist eine vollständige Datei;
 * beim Wechsel startet der neue Recorder im selben Takt, in dem der alte stoppt (keine Lücke).
 * Speicher: bei 8 Mbit/s etwa 1 MB pro Sekunde, also rund 40 MB für 30 s plus ein Stück Vorrat.
 */

export interface ClipPiece { blob: Blob; start: number; end: number; width: number; height: number; }

export interface ClipRingOptions {
    /** liefert für jedes neue Stück den aktuellen Stream (1 Bild- und 1 Tonspur) */
    getStream(): MediaStream;
    /** Länge eines Stücks in ms (Standard 5000) */
    pieceMs?: number;
    /** so viele ms mindestens aufheben (Clip-Länge + ein Stück) */
    keepMs: number;
    videoBitsPerSecond?: number;
    audioBitsPerSecond?: number;
    now?(): number;
}

const TYPES = [
    "video/webm;codecs=h264,opus",
    "video/x-matroska;codecs=avc1,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm;codecs=vp9,opus",
    "video/webm",
];

export function pickMime() {
    return TYPES.find(t => { try { return MediaRecorder.isTypeSupported(t); } catch { return false; } }) ?? "";
}

interface Running { rec: MediaRecorder; start: number; chunks: Blob[]; width: number; height: number; done: Promise<ClipPiece | null>; }

export class ClipRing {
    pieces: ClipPiece[] = [];
    private cur: Running | null = null;
    private timer: ReturnType<typeof setInterval> | null = null;
    private readonly mime = pickMime();
    private readonly now: () => number;
    /** zählt bei stop() hoch: ein laufendes flush()/roll() merkt so, dass es nichts mehr anlegen darf */
    private gen = 0;

    constructor(private opts: ClipRingOptions) {
        this.now = opts.now ?? (() => performance.now());
    }

    get running() { return this.timer != null; }

    /** Clip-Länge geändert: ab jetzt so viel aufheben (ohne den Puffer zu leeren) */
    setKeepMs(ms: number) { this.opts.keepMs = ms; }

    start() {
        if (this.timer) return;
        this.roll();
        this.timer = setInterval(() => this.roll(), this.opts.pieceMs ?? 5000);
    }

    /** Stoppt und wirft alles weg (z. B. beim Verlassen des Calls) */
    stop() {
        this.gen++;
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        const c = this.cur;
        this.cur = null;
        if (c && c.rec.state !== "inactive") try { c.rec.stop(); } catch { }
        this.pieces = [];
    }

    /** Schließt das laufende Stück ab und gibt alle Stücke der letzten keepMs zurück; die Aufnahme läuft weiter. */
    async flush(): Promise<ClipPiece[]> {
        if (!this.timer) return this.pieces.slice();
        const { gen } = this;
        clearInterval(this.timer);
        this.timer = null;
        await this.roll();
        if (gen !== this.gen) return []; // währenddessen gestoppt: nichts neu starten, nichts zurückgeben
        this.timer = setInterval(() => this.roll(), this.opts.pieceMs ?? 5000);
        return this.pieces.slice();
    }

    private open(): Running | null {
        let stream: MediaStream;
        try { stream = this.opts.getStream(); } catch (e) { console.error("[StickerCorner] Clip-Quelle:", e); return null; }
        const v = stream.getVideoTracks()[0];
        const s = v?.getSettings?.() ?? {};
        const rec = new MediaRecorder(stream, {
            mimeType: this.mime || undefined,
            videoBitsPerSecond: this.opts.videoBitsPerSecond ?? 8_000_000,
            audioBitsPerSecond: this.opts.audioBitsPerSecond ?? 160_000,
        });
        const run: Running = { rec, start: this.now(), chunks: [], width: s.width ?? 0, height: s.height ?? 0, done: null as any };
        run.done = new Promise(resolve => {
            rec.ondataavailable = e => { if (e.data?.size) run.chunks.push(e.data); };
            rec.onstop = () => resolve(run.chunks.length ? { blob: new Blob(run.chunks, { type: rec.mimeType || "video/webm" }), start: run.start, end: this.now(), width: run.width, height: run.height } : null);
            rec.onerror = () => resolve(null);
        });
        rec.start();
        run.start = this.now();
        return run;
    }

    /** Neues Stück starten, altes im selben Takt stoppen und einsortieren */
    private async roll() {
        const { gen } = this;
        const old = this.cur;
        this.cur = this.open();
        if (!old) return;
        const end = this.now();
        try { if (old.rec.state !== "inactive") old.rec.stop(); } catch { }
        const piece = await old.done;
        if (!piece || gen !== this.gen) return; // gestoppt, während das Stück abgeschlossen wurde
        piece.end = end; // Wanduhr beim Umschalten, nicht beim späten onstop
        this.pieces.push(piece);
        const limit = end - this.opts.keepMs;
        while (this.pieces.length > 1 && this.pieces[0].end <= limit) this.pieces.shift();
    }
}
