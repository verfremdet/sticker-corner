// Unechter Prozessstart: Der Test bestimmt, was der „Helfer“ auf stderr schreibt und mit welchem Code er endet.
import { EventEmitter } from "events";
import { PassThrough } from "stream";
export class ChildProcess extends EventEmitter { }
export function spawn(file, args) {
    const p = new ChildProcess();
    p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough();
    p.kill = () => { p.killed = true; setImmediate(() => p.emit("exit", null)); return true; };
    p.stdin.on("finish", () => setImmediate(() => p.emit("exit", 0)));
    globalThis.__spawned.push({ file, args, p });
    setImmediate(() => globalThis.__onSpawn?.(p, args));
    return p;
}
