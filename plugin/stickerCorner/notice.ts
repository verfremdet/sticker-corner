/*
 * Meldungen unten rechts (Clip, Stimmverzerrer): eckig, Hintergrund wie Discord, Status als Leiste links, ganzer Text.
 * Es gibt immer nur eine Meldung – eine neue ersetzt die alte.
 */

import { lang } from "./i18n";
import { cl } from "./StickerCorner";

export type Tone = "work" | "ok" | "error" | "info";
let noteEl: HTMLDivElement | null = null;
let noteTimer: ReturnType<typeof setTimeout> | null = null;

export function closeNotice() {
    if (noteTimer) clearTimeout(noteTimer);
    noteTimer = null;
    noteEl?.remove();
    noteEl = null;
}

export interface NoticeOpts { progress?: number; ms?: number; action?: { label: string; run(): void; }; }

export function notice(title: string, text: string, tone: Tone, opts: NoticeOpts = {}) {
    if (!noteEl) {
        noteEl = document.createElement("div");
        noteEl.className = cl("clip-note");
        noteEl.setAttribute("role", "status");
        document.body.appendChild(noteEl);
    }
    const el = noteEl;
    el.dataset.tone = tone;
    el.replaceChildren();
    const bar = document.createElement("div");
    bar.className = cl("clip-note-bar");
    const body = document.createElement("div");
    body.className = cl("clip-note-body");
    const head = document.createElement("div");
    head.className = cl("clip-note-title");
    head.textContent = title;
    body.appendChild(head);
    if (text) {
        const p = document.createElement("div");
        p.className = cl("clip-note-text");
        p.textContent = text;
        body.appendChild(p);
    }
    if (opts.progress != null) {
        const track = document.createElement("div");
        track.className = cl("clip-note-track");
        const fill = document.createElement("div");
        fill.className = cl("clip-note-fill");
        fill.style.width = Math.round(Math.max(0, Math.min(1, opts.progress)) * 100) + "%";
        track.appendChild(fill);
        body.appendChild(track);
    }
    if (opts.action) {
        const b = document.createElement("button");
        b.className = cl("clip-note-button");
        b.textContent = opts.action.label;
        b.onclick = ev => { ev.stopPropagation(); opts.action!.run(); };
        body.appendChild(b);
    }
    const x = document.createElement("button");
    x.className = cl("clip-note-close");
    x.setAttribute("aria-label", lang() === "de" ? "Schließen" : "Close");
    x.textContent = "✕";
    x.onclick = closeNotice;
    el.append(bar, body, x);
    if (noteTimer) clearTimeout(noteTimer);
    noteTimer = opts.ms ? setTimeout(closeNotice, opts.ms) : null;
}
