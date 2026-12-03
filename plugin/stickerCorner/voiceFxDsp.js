/*
 * Stimmverzerrer – Klangverarbeitung
 * Läuft im AudioWorklet (Audio-Thread). Reines JavaScript ohne Imports: voiceFx.tsx lädt diese Datei unverändert als
 * Text (Vencords file://-Import, ohne Minify) und legt sie ins Worklet – der Hörtest führt genau diese Datei unter Node aus.
 *
 * Tief/Hoch/Roboter: TD-PSOLA (pitch-synchrone Körner). Jedes Korn ist zwei Grundperioden lang und behält die
 * Klangfarbe (Formanten); die Tonhöhe entsteht nur aus dem Abstand der Körner. Darum klingt „hoch“ nicht nach
 * Micky Maus und „tief“ nicht nach Zeitlupe. Die Formanten werden getrennt und nur leicht verschoben (Korn
 * strecken/stauchen), wie bei einer echten größeren bzw. kleineren Person.
 * Radio: Bandpass wie ein Funkgerät, leichte Sättigung, kein Rauschen (Discords Rauschfilter würde es eh schlucken).
 */

/** @param {number} sr Abtastrate; Voreinstellungen: "off" | "deep" | "high" | "robot" | "radio" */
export function createVoiceFx(sr) {
    // ---------- Grundwerte ----------
    const MIN_F0 = 75, MAX_F0 = 900; // aufgeregte Stimmen gehen über 500 Hz
    const D = Math.round(sr * 0.045); // feste Verzögerung (45 ms): genug Vorlauf für Pitch-Marken und ein Korn tiefer Stimmen
    const IN_SIZE = 1 << 15, IN_MASK = IN_SIZE - 1;
    const OUT_SIZE = 1 << 14, OUT_MASK = OUT_SIZE - 1;
    const inBuf = new Float32Array(IN_SIZE);
    const outAcc = new Float32Array(OUT_SIZE);
    const wAcc = new Float32Array(OUT_SIZE); // Summe der Fenster: Übergänge stimmhaft/stimmlos ohne Pegelsprung
    let n = 0; // Anzahl gelesener Eingangs-Samples
    const UNV = Math.round(sr * 0.005); // Korn-Abstand für stimmlose Stellen

    // ---------- Biquad (RBJ) ----------
    function biquad(type, f, q, db = 0) {
        const w = 2 * Math.PI * f / sr, cw = Math.cos(w), sw = Math.sin(w), al = sw / (2 * q), A = Math.pow(10, db / 40);
        let b0, b1, b2, a0, a1, a2;
        if (type === "lp") { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; }
        else if (type === "hp") { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; }
        else { b0 = 1 + al * A; b1 = -2 * cw; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * cw; a2 = 1 - al / A; }
        b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
        let z1 = 0, z2 = 0;
        return x => { const y = b0 * x + z1; z1 = b1 * x - a1 * y + z2; z2 = b2 * x - a2 * y; return y; };
    }

    // ---------- Tonhöhe (YIN auf 1/4-Abtastrate) ----------
    const DEC = 4, dsr = sr / DEC;
    const lp1 = biquad("lp", 1000, 0.707), lp2 = biquad("lp", 1000, 0.707);
    const TAU_MIN = Math.floor(dsr / MAX_F0), TAU_MAX = Math.ceil(dsr / MIN_F0);
    const W = Math.round(dsr * 0.016); // Integrationsfenster 16 ms
    const DBUF = 1024, DMASK = DBUF - 1;
    const dBuf = new Float32Array(DBUF);
    let dn = 0, decPhase = 0;
    const diff = new Float32Array(TAU_MAX + 2);
    // Verlauf: Mitte des Fensters (Eingangs-Index) → Periode in Eingangs-Samples (0 = stimmlos)
    const TR = 64;
    const trT = new Float64Array(TR), trP = new Float32Array(TR);
    let trN = 0;
    let wasVoiced = false;

    function detect() {
        const len = W + TAU_MAX;
        if (dn < len) return;
        const s = dn - len;
        let e = 0;
        for (let j = 0; j < W; j++) { const v = dBuf[(s + j) & DMASK]; e += v * v; }
        const rms = Math.sqrt(e / W);
        let P = 0;
        if (rms > 0.0025) {
            let run = 0, best = -1;
            diff[0] = 1;
            for (let t = 1; t <= TAU_MAX; t++) {
                let d = 0;
                for (let j = 0; j < W; j++) { const a = dBuf[(s + j) & DMASK] - dBuf[(s + j + t) & DMASK]; d += a * a; }
                run += d;
                diff[t] = run > 0 ? d * t / run : 1;
            }
            for (let t = TAU_MIN; t < TAU_MAX; t++) {
                if (diff[t] < 0.12) { while (t + 1 < TAU_MAX && diff[t + 1] < diff[t]) t++; best = t; break; }
            }
            if (best < 0) {
                let m = 1;
                for (let t = TAU_MIN; t < TAU_MAX; t++) if (diff[t] < m) { m = diff[t]; best = t; }
                // Hysterese: in laufender Stimme auch unsauberere Perioden annehmen (Knarren, Hauchen)
                if (m > (wasVoiced ? 0.45 : 0.3)) best = -1;
            }
            if (best > TAU_MIN && best < TAU_MAX) {
                const a = diff[best - 1], b = diff[best], c = diff[best + 1], den = a - 2 * b + c;
                const fr = den > 0 ? 0.5 * (a - c) / den : 0;
                P = (best + Math.max(-0.5, Math.min(0.5, fr))) * DEC;
            }
        }
        wasVoiced = P > 0;
        trT[trN % TR] = (dn - len / 2) * DEC;
        trP[trN % TR] = P;
        trN++;
    }

    /** Periode an Eingangs-Stelle t (Median der drei nächsten Messungen; 0 = stimmlos) */
    function periodRaw(t) {
        if (!trN) return 0;
        let k = trN - 1;
        const lo = Math.max(0, trN - TR);
        while (k > lo && trT[k % TR] > t) k--;
        const a = trP[Math.max(lo, k - 1) % TR], b = trP[k % TR], c = trP[Math.min(trN - 1, k + 1) % TR];
        // ohne Arrays (läuft im Audio-Thread, keine Müllsammlung)
        const na = a > 0, nb = b > 0, nc = c > 0;
        const cnt = (na ? 1 : 0) + (nb ? 1 : 0) + (nc ? 1 : 0);
        if (cnt < 2) return 0;
        if (cnt === 2) return ((na ? a : 0) + (nb ? b : 0) + (nc ? c : 0)) / 2;
        return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
    }

    // ---------- Pitch-Marken (Stimmimpulse) ----------
    // Jede Periode bekommt eine Marke auf dem Maximum des tiefpassgefilterten Signals. Die Körner werden um diese
    // Marken geschnitten: So liegen die Fensterränder zwischen den Impulsen, und überlappende Körner passen
    // phasengleich zusammen (sonst klingt es rau, wie Räuspern).
    const lpBuf = new Float32Array(IN_SIZE);
    const MK = 1024, MK_MASK = MK - 1;
    const mkPos = new Float64Array(MK), mkPer = new Float32Array(MK), mkRun = new Int32Array(MK);
    let mkN = 0, run = 0, lastMark = -1, scanPos = 0;

    function argmaxLp(a, b, expect, P) {
        let best = a, bv = -Infinity;
        for (let t = Math.ceil(a); t <= b; t++) {
            const d = (t - expect) / P;
            const v = lpBuf[t & IN_MASK] * (1 - 1.2 * d * d); // nahe der erwarteten Stelle bevorzugen
            if (v > bv) { bv = v; best = t; }
        }
        return best;
    }

    /** Zusammenhang zweier Stellen (je eine Periode lang), normiert; stride für die Grobsuche */
    function corr(buf, a, b, len, stride) {
        let ab = 0, aa = 0, bb = 0;
        const h = Math.floor(len / 2);
        for (let j = -h; j < h; j += stride) {
            const x = buf[(a + j) & IN_MASK], y = buf[(b + j) & IN_MASK];
            ab += x * y; aa += x * x; bb += y * y;
        }
        return ab / Math.sqrt(aa * bb + 1e-12);
    }

    /**
     * Nächste Marke: die Stelle eine Periode weiter, an der die Wellenform am besten zur letzten passt
     * (grob in 2er-Schritten auf dem Tiefpass, fein auf dem vollen Signal). So bleiben alle Körner phasengleich.
     */
    function alignNext(last, P) {
        const lastI = Math.round(last), Pi = Math.round(P);
        const span = Math.round(P * 0.25);
        let best = lastI + Pi, bv = -2;
        for (let s = -span; s <= span; s += 2) {
            const v = corr(lpBuf, lastI, lastI + Pi + s, Pi, 4) - 0.15 * Math.abs(s) / span;
            if (v > bv) { bv = v; best = lastI + Pi + s; }
        }
        let fine = best; bv = -2;
        for (let s = -3; s <= 3; s++) {
            const v = corr(inBuf, lastI, best + s, Pi, 2);
            if (v > bv) { bv = v; fine = best + s; }
        }
        return fine;
    }

    function pushMark(pos, per) {
        const i = mkN & MK_MASK;
        mkPos[i] = pos; mkPer[i] = per; mkRun[i] = run; mkN++;
    }

    function markUpTo(limit) {
        for (let guard = 0; guard < 256; guard++) {
            if (lastMark < 0) {
                if (scanPos < limit - IN_SIZE / 2) scanPos = limit - IN_SIZE / 2;
                const P = periodRaw(scanPos);
                if (!P) { if (scanPos + UNV > limit) return; scanPos += UNV; continue; }
                if (scanPos + P > limit) return;
                run++;
                lastMark = argmaxLp(scanPos, scanPos + P, scanPos + P / 2, 1e9);
                pushMark(lastMark, P);
                scanPos = lastMark;
                continue;
            }
            let P = periodRaw(lastMark + mkPer[(mkN - 1) & MK_MASK]);
            const prev = mkPer[(mkN - 1) & MK_MASK];
            if (!P) { scanPos = lastMark + prev; lastMark = -1; continue; }
            const r = P / prev;
            if (r > 1.7 && r < 2.3) P /= 2; else if (r > 0.43 && r < 0.6) P *= 2; // Oktavsprung der Messung
            if (lastMark + 1.3 * P + P / 2 > limit) return;
            const m = alignNext(lastMark, P);
            pushMark(m, m - lastMark);
            lastMark = m;
            scanPos = m;
        }
    }

    /** Index der Marke, die t am nächsten liegt (-1 = keine) */
    function nearestMark(t) {
        if (!mkN) return -1;
        let lo = Math.max(0, mkN - MK + 1), hi = mkN - 1;
        if (mkPos[hi & MK_MASK] <= t) return hi;
        if (mkPos[lo & MK_MASK] >= t) return lo;
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (mkPos[mid & MK_MASK] <= t) lo = mid; else hi = mid; }
        return t - mkPos[lo & MK_MASK] <= mkPos[hi & MK_MASK] - t ? lo : hi;
    }

    /** Periode um Marke k: Mittel der Abstände zu den Nachbarn derselben Stimm-Phase */
    function markPeriod(k) {
        const i = k & MK_MASK;
        let s = 0, c = 0;
        if (k > 0 && k > mkN - MK && mkRun[(k - 1) & MK_MASK] === mkRun[i] && mkPer[i] > 0) { s += mkPos[i] - mkPos[(k - 1) & MK_MASK]; c++; }
        if (k + 1 < mkN && mkRun[(k + 1) & MK_MASK] === mkRun[i]) { s += mkPos[(k + 1) & MK_MASK] - mkPos[i]; c++; }
        return c ? s / c : mkPer[i];
    }

    // ---------- Voreinstellungen ----------
    // psola: Körner-Verfahren an; pitch: Tonhöhe (Faktor); formant: Klangfarbe (Faktor); fixedF0: feste Tonhöhe (Roboter)
    const PRESETS = {
        off: { psola: false, pitch: 1, formant: 1, fixedF0: 0, radio: false, ring: 0, gain: 1 },
        deep: { psola: true, pitch: 0.75, formant: 0.88, fixedF0: 0, radio: false, ring: 0, gain: 1.05 },
        high: { psola: true, pitch: 1.33, formant: 1.12, fixedF0: 0, radio: false, ring: 0, gain: 0.95 },
        robot: { psola: true, pitch: 1, formant: 0.97, fixedF0: 105, radio: false, ring: 0.25, gain: 1 },
        radio: { psola: false, pitch: 1, formant: 1, fixedF0: 0, radio: true, ring: 0, gain: 1.4 },
    };
    let cfg = PRESETS.off, pending = null;
    let fade = 1, fadeDir = 0;
    const FADE = 1 / (sr * 0.012);

    // Radio-Kette
    let rHp1 = biquad("hp", 380, 0.707), rHp2 = biquad("hp", 380, 0.707);
    let rLp1 = biquad("lp", 3000, 0.707), rLp2 = biquad("lp", 3000, 0.707);
    let rPk = biquad("peak", 1700, 1, 5);
    // Roboter: metallischer Kamm + leichte Ringmodulation (tief, nicht quietschig)
    const COMB = Math.round(sr / 210), comb = new Float32Array(2048);
    let combI = 0, ringPh = 0;
    // Eingang: Gleichanteil weg, Rumpeln unter 70 Hz weg
    const inHp = biquad("hp", 70, 0.707);
    // Ausgang: DC-Sperre
    let dcX = 0, dcY = 0;

    // ---------- PSOLA ----------
    let hopP = 0;   // geglättete Periode für den Korn-Abstand
    let nextC = -1; // Mitte des nächsten Ausgangs-Korns (Ausgangszeit = Eingangszeit, D Samples später ausgegeben)

    function read(x) {
        const i = Math.floor(x), f = x - i;
        return inBuf[i & IN_MASK] * (1 - f) + inBuf[(i + 1) & IN_MASK] * f;
    }

    function placeGrain(c, cIn, h, step) {
        // Ausgang [c-h, c+h], liest Eingang um cIn mit Schrittweite step (Formant-Verschiebung)
        const start = Math.ceil(c - h), end = Math.floor(c + h);
        for (let t = start; t <= end; t++) {
            const x = t - c;
            const w = 0.5 + 0.5 * Math.cos(Math.PI * x / h);
            outAcc[t & OUT_MASK] += w * read(cIn + x * step);
            wAcc[t & OUT_MASK] += w;
        }
    }

    /**
     * Körner bis Blockende setzen. tStart = erstes Sample dieses Blocks; alles davor ist schon ausgegeben. Ein Korn, das
     * dorthin reichen würde, landete im Ringpuffer und käme ~341 ms später als Geister-Klick heraus. Das passiert, wenn
     * sich zwischen zwei Blöcken die Einordnung ändert (neue Marke: stimmlos → stimmhaft, längeres Korn) oder nach dem
     * Umschalten (nextC = Blockende). Dann wandert das Korn nach hinten, bis es ganz in noch offenen Samples liegt –
     * nicht abschneiden, ein halbes Fenster klickt selbst.
     */
    function synth(tStart, tEnd) {
        if (nextC < 0) nextC = tEnd;
        for (let guard = 0; guard < 256; guard++) {
            const c = nextC;
            const k = nearestMark(c);
            const m = k >= 0 ? mkPos[k & MK_MASK] : -1;
            const P = k >= 0 ? markPeriod(k) : 0;
            if (k >= 0 && P > 0 && Math.abs(m - c) <= 0.6 * P) {
                // stimmhaft: Korn um die Marke, Abstand der Körner bestimmt die neue Tonhöhe
                const f = cfg.formant;
                // Abstand aus geglätteter Periode: Zittern der Marken würde sonst als Rauigkeit hörbar. Stärker geglättet
                // (0,15 statt 0,25, bis ±35 %) – helle Frauenstimmen bekamen sonst „Oink/Räuspern“ (earshot, 1.19.2)
                const hp = hopP > 0 && Math.abs(P / hopP - 1) < 0.35 ? hopP + (P - hopP) * 0.15 : P;
                const hop = cfg.fixedF0 > 0 ? sr / cfg.fixedF0 : hp / cfg.pitch;
                // Korn höchstens so lang wie der Abstand: nie mehr als zwei Körner übereinander (sonst rau)
                const h = Math.min(P, hop) / f;
                if (c - h < tStart) { nextC = tStart + h; continue; }
                if (c - h >= tEnd) return;
                hopP = hp;
                placeGrain(c, m, h, f);
                nextC = c + hop;
            } else {
                // stimmlos (s, f, sch, Atem): unverändert durchreichen. Gestauchte Rausch-Körner im festen Takt
                // würden sonst ein 200-Hz-Brummen erzeugen („Grunzen“).
                if (c - UNV < tStart) { nextC = tStart + UNV; continue; }
                if (c - UNV >= tEnd) return;
                hopP = 0;
                placeGrain(c, c, UNV, 1);
                nextC = c + UNV;
            }
        }
    }

    function resetState() {
        nextC = -1; hopP = 0;
        outAcc.fill(0); wAcc.fill(0); comb.fill(0);
    }

    function setPreset(p) {
        const next = PRESETS[p] ?? PRESETS.off;
        if (next === cfg && !pending) return;
        pending = next;
        fadeDir = -1;
    }

    function process(input, output) {
        const L = input.length;
        // 1. Eingang puffern + Tonhöhen-Spur
        for (let i = 0; i < L; i++) {
            const x = inHp(input[i]);
            inBuf[(n + i) & IN_MASK] = x;
            const y = lp2(lp1(x));
            lpBuf[(n + i) & IN_MASK] = y;
            if (++decPhase >= DEC) {
                decPhase = 0;
                dBuf[dn & DMASK] = y;
                dn++;
                if ((dn & 63) === 0) detect();
            }
        }
        n += L;
        const tEnd = n - D, tStart = tEnd - L;

        // 2. Pitch-Marken nachziehen, Körner bis Blockende setzen
        markUpTo(n - 2);
        if (cfg.psola) synth(tStart, tEnd);

        // 3. Ausgeben
        for (let i = 0; i < L; i++) {
            const t = tStart + i;
            let y;
            if (cfg.psola) {
                // dicht überlappende Körner (höher) auf Pegel 1 bringen; Lücken (tiefer) bleiben – die gehören zum Klang
                const j = t & OUT_MASK, w = wAcc[j];
                y = w > 1 ? outAcc[j] / w : outAcc[j];
                outAcc[j] = 0; wAcc[j] = 0;
            }
            else y = inBuf[t & IN_MASK];

            if (cfg.ring > 0) {
                const r = Math.sin(ringPh); ringPh += 2 * Math.PI * 52 / sr; if (ringPh > 2 * Math.PI) ringPh -= 2 * Math.PI;
                y = y * (1 - cfg.ring) + y * r * cfg.ring;
                const d = comb[(combI - COMB) & 2047];
                y = y + 0.32 * d;
                comb[combI & 2047] = y; combI++;
            }
            if (cfg.radio) {
                y = rPk(rLp2(rLp1(rHp2(rHp1(y)))));
                y = Math.tanh(y * 3.2) / 2.2;
            }
            y *= cfg.gain;

            // DC-Sperre
            const dc = y - dcX + 0.995 * dcY; dcX = y; dcY = dc; y = dc;

            // Übergang zwischen Effekten (12 ms aus, umschalten, 12 ms ein)
            if (fadeDir !== 0) {
                fade += fadeDir * FADE;
                if (fade <= 0) {
                    fade = 0;
                    if (pending) { cfg = pending; pending = null; resetState(); }
                    fadeDir = 1;
                } else if (fade >= 1) { fade = 1; fadeDir = 0; }
            }
            y *= fade;

            // weicher Begrenzer ab -2 dBFS
            const a = Math.abs(y);
            if (a > 0.8) y = Math.sign(y) * (0.8 + 0.2 * Math.tanh((a - 0.8) / 0.2));
            output[i] = y;
        }
    }

    return { setPreset, process, latencySamples: D };
}
