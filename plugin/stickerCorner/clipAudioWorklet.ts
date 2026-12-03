/*
 * Clip-Ton: AudioWorklet, das PCM des Ton-Helfers (vos-clip-audio.exe, f32le 48 kHz Stereo) mit einem Jitter-Puffer
 * abspielt. Eigene Datei, damit tests/clipAudio den Puffer ohne Browser prüfen kann (der Text läuft dort per new Function).
 *
 * - Vorlauf: Es wird erst gespielt, wenn targetFrames (150 ms) da sind; was beim Vorlauf darüber liegt, fällt weg
 *   (immer gleiche Verzögerung, wichtig für den Gleichlauf mit dem Mikrofon, siehe clip.tsx).
 * - Unterlauf: fehlende Bilder = Stille, danach neuer Vorlauf.
 * - Überlauf: mehr als hiFrames gepuffert (Renderer hing, Uhren laufen auseinander) → Ältestes verwerfen bis targetFrames.
 * - Nachschub: alle pullFrames (40 ms) postet das Worklet eine Anfrage an den Renderer. Der Takt kommt aus dem
 *   Audio-Thread, nicht aus setInterval – Chromium drosselt Zeitgeber im Hintergrund (Discord hinter einem Spiel).
 */

export const CLIP_PCM_PROCESSOR = "sc-clip-pcm";

export const CLIP_PCM_WORKLET = `
registerProcessor("sc-clip-pcm", class extends AudioWorkletProcessor {
    constructor(o) {
        super();
        const p = (o && o.processorOptions) || {};
        this.target = p.targetFrames | 0;
        this.hi = p.hiFrames | 0;
        this.cap = p.capFrames | 0;
        this.pullEvery = p.pullFrames | 0;
        this.ring = new Float32Array(this.cap * 2);
        this.r = 0; this.n = 0; this.primed = false; this.since = this.pullEvery;
        this.under = 0; this.over = 0;
        this.port.onmessage = e => { if (e.data instanceof ArrayBuffer) this.push(new Float32Array(e.data)); };
    }
    drop(k) { this.r = (this.r + k) % this.cap; this.n -= k; }
    push(d) {
        let frames = d.length >> 1, off = 0;
        if (frames > this.cap) { off = (frames - this.cap) * 2; frames = this.cap; }
        if (frames > this.cap - this.n) this.drop(frames - (this.cap - this.n));
        let w = (this.r + this.n) % this.cap;
        const first = Math.min(frames, this.cap - w);
        this.ring.set(d.subarray(off, off + first * 2), w * 2);
        if (frames > first) this.ring.set(d.subarray(off + first * 2, off + frames * 2), 0);
        this.n += frames;
        if (!this.primed) { if (this.n >= this.target) { this.drop(this.n - this.target); this.primed = true; } }
        else if (this.n > this.hi) { this.drop(this.n - this.target); this.over++; }
    }
    process(inputs, outputs) {
        const out = outputs[0], L = out[0], R = out[1] || out[0], m = L.length;
        this.since += m;
        if (this.since >= this.pullEvery) { this.since = 0; this.port.postMessage(this.n); }
        if (!this.primed) { L.fill(0); R.fill(0); return true; }
        const k = Math.min(m, this.n), ring = this.ring, cap = this.cap;
        let r = this.r;
        for (let i = 0; i < k; i++) { L[i] = ring[r * 2]; R[i] = ring[r * 2 + 1]; if (++r === cap) r = 0; }
        this.r = r; this.n -= k;
        if (k < m) { L.fill(0, k); R.fill(0, k); this.primed = false; this.under++; }
        return true;
    }
});
`;
