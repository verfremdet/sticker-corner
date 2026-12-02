/*
 * VosCompressor im Sticker Corner – Standbilder (JPG, PNG, WebP, BMP, AVIF) direkt im Renderer verkleinern.
 * Erst nur die Qualität senken, Auflösung bleibt; reicht das nicht, wird das Bild schrittweise kleiner.
 * Ohne Transparenz wird es JPG, mit Transparenz WebP. Animierte Bilder gehen nicht über Canvas (→ GIF über ffmpeg).
 */

const MAX_SIDE = 8192; // Canvas-Grenze in Chromium liegt höher, aber so bleibt der Speicher klein

function hasAlpha(bmp: ImageBitmap) {
    const s = Math.min(1, 256 / Math.max(bmp.width, bmp.height));
    const c = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * s)), Math.max(1, Math.round(bmp.height * s)));
    const ctx = c.getContext("2d")!;
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return true;
    return false;
}

export async function compressImage(file: File, target: number, onProgress: (p: number) => void): Promise<File> {
    const bmp = await createImageBitmap(file);
    try {
        const alpha = file.type !== "image/jpeg" && hasAlpha(bmp);
        const type = alpha ? "image/webp" : "image/jpeg";
        let scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
        for (let step = 0; step < 8; step++) {
            onProgress(Math.min(0.95, step / 6));
            const c = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * scale)), Math.max(1, Math.round(bmp.height * scale)));
            const ctx = c.getContext("2d")!;
            ctx.imageSmoothingQuality = "high";
            if (!alpha) { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height); }
            ctx.drawImage(bmp, 0, 0, c.width, c.height);
            const at = (q: number) => c.convertToBlob({ type, quality: q });

            let best = await at(0.92);
            if (best.size > target) {
                // Qualität halbieren, solange sie nicht unter 0,6 fällt (darunter sieht man es)
                let lo = 0.6, hi = 0.92, fit: Blob | null = null;
                const low = await at(lo);
                if (low.size <= target) {
                    fit = low;
                    for (let i = 0; i < 4; i++) {
                        const q = (lo + hi) / 2, b = await at(q);
                        if (b.size <= target) { fit = b; lo = q; } else hi = q;
                    }
                }
                if (!fit) { scale *= Math.sqrt(target / low.size) * 0.95; continue; }
                best = fit;
            }
            onProgress(1);
            const name = file.name.replace(/\.[^.]+$/, "") + (alpha ? ".webp" : ".jpg");
            return new File([best], name, { type });
        }
        throw new Error("stillTooBig");
    } finally {
        bmp.close();
    }
}
