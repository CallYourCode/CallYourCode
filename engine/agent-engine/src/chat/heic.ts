/* HEIC ON THE ENGINE (L2 domain): an iPhone photo arrives as the HEIC it is,
 * and this engine makes the JPEG that is shown and handed to the agent.
 *
 * WHY HERE. The app used to decode every HEIC in the browser and upload a
 * canvas-encoded JPEG in its place: a full-size decode plus a full-size canvas
 * on the phone, the original (and its metadata) never reaching the engine. An
 * engine that can convert says so in its `can` list ("heic"); an app that sees
 * it uploads the original bytes untouched, and /upload stores them as they
 * came, beside a JPEG made here (routes/media.ts). An engine that cannot (no
 * converter installed) does not advertise it, and the app converts as before.
 *
 * THE BOUNDS, all of them decided before a pixel is allocated:
 *   - one conversion at a time (a serial queue), so a batch of thirty photos is
 *     thirty conversions in a row, never thirty decodes at once;
 *   - off the main loop: the decode and the encode run in a Worker, so a 48 MP
 *     photo's 3 s of CPU never stalls a chat frame or a chunk ack;
 *   - HEIC_MAX_BYTES on the stored file (read whole by the decoder) and
 *     HEIC_MAX_PIXELS on the picture, taken from the coded HEVC streams the
 *     decoder will actually decode, not from the size the container claims
 *     (chat/heif-budget.ts; a file claiming 100 x 80 over an 80 MP stream
 *     was decoded in full until 2026-12-30). Measured: about 13 bytes of
 *     memory per pixel at peak, 627 MB for a 48 MP photo, 237 MB for 12 MP;
 *   - a deadline per job: a decode that hangs is stopped and its worker
 *     replaced, and the photo is refused in words;
 *   - the worker is let go after IDLE_MS without work, so the WASM heap (which
 *     only grows) is handed back instead of being held for the engine's life.
 *
 * Nothing leaves this machine: the decoder is WASM in this process.
 *
 * WHAT THE SENDER IS TOLD comes from heicRefusalText(), a fixed sentence per
 * refusal code. A decoder's own message, a crashed worker's error text (Bun's
 * includes a slice of the bundle's source), a stack or a path never reaches a
 * bubble; `detail` goes to the engine's log only.
 *
 *   bun test agent-engine/src/chat/heic.test.ts
 */

import { stat } from "node:fs/promises";
import type { HeicAnswer, HeicJob } from "./heic-worker.ts";

/** Stored originals over this are not read into the decoder at all. */
export const HEIC_MAX_BYTES = 100 * 1024 * 1024;
/** 50 MP: an iPhone's largest HEIC (48 MP, 6048 x 8064) fits; past it the
 *  photo is refused, with its size, rather than decoded. */
export const HEIC_MAX_PIXELS = 50_000_000;
const JPEG_QUALITY = 90;
const JOB_DEADLINE_MS = 90_000;
const IDLE_MS = 15_000;

const HEIC_TYPES = new Set(["image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence"]);

/** A HEIC/HEIF by its declared type, or by its name when the type says
 *  nothing (a picker or a clipboard that dropped it). The bytes decide later:
 *  the worker refuses anything whose ftyp brands are not HEIF. */
export function isHeicUpload(mime: string, name: string): boolean {
  const t = (mime || "").split(";")[0].trim().toLowerCase();
  if (HEIC_TYPES.has(t)) return true;
  if (t && t !== "application/octet-stream") return false;
  return /\.(heic|heif)$/i.test(name || "");
}

/** The original's type as stored: what it was sent as, or what its name says. */
export function heicMime(mime: string, name: string): string {
  const t = (mime || "").split(";")[0].trim().toLowerCase();
  if (HEIC_TYPES.has(t)) return t;
  return /\.heif$/i.test(name || "") ? "image/heif" : "image/heic";
}

/** IMG_0001.HEIC -> IMG_0001.jpg, the name the app's own conversion gave. */
export function heicViewName(name: string): string {
  const base = (name || "").replace(/\.(heic|heif)$/i, "");
  return `${base || "image"}.jpg`;
}

/* AVAILABLE means both pinned packages resolve from this engine's own
 * node_modules. Resolved, never installed: an engine deployed without them
 * simply does not advertise "heic", and every app keeps converting itself. */
let supported: boolean | null = null;
export function heicSupported(): boolean {
  if (supported === null) {
    try {
      Bun.resolveSync("libheif-js/wasm-bundle.js", import.meta.dir);
      Bun.resolveSync("jpeg-js", import.meta.dir);
      supported = true;
    } catch {
      supported = false;
    }
  }
  return supported;
}

export type HeicResult = HeicAnswer & { waitedMs: number; ms: number };

const mp = (n: number) => Math.round(n / 1e6);

/** The sentence the sender reads for a refusal: fixed words per code, and at
 *  most the photo's size in MP or MB. Never a decoder's message. */
export function heicRefusalText(a: HeicAnswer): string {
  if (a.ok) return "";
  switch (a.reason) {
    case "not-heif":
      return "this file is named or typed as HEIC but is not a HEIC photo";
    case "unreadable":
      return "this HEIC photo could not be read; it may be damaged or incomplete";
    case "unsupported":
      return "this HEIC file holds a kind of picture the engine cannot convert";
    case "too-big":
      return a.mp
        ? `this HEIC photo decodes to ${mp(a.mp)} MP, over the ${mp(HEIC_MAX_PIXELS)} MP the engine converts`
        : `this HEIC photo is over the ${mp(HEIC_MAX_PIXELS)} MP the engine converts`;
    case "too-many-bytes":
      return `this HEIC file is ${a.mb ?? 0} MB, over the ${a.limitMb ?? Math.round(HEIC_MAX_BYTES / 1048576)} MB ` +
        "the engine converts";
    case "decode-failed":
      return "this HEIC photo's pixels could not be decoded";
    case "timeout":
      return `converting this HEIC photo took longer than ${JOB_DEADLINE_MS / 1000} s and was stopped`;
    case "gone":
      return "the stored HEIC photo is gone";
    case "converter-failed":
    default:
      return "the engine's HEIC converter failed on this photo";
  }
}

let worker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let tail: Promise<unknown> = Promise.resolve();
let waiting = 0;

function release(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  const w = worker;
  worker = null;
  w?.terminate();
}

function workerNow(): Worker {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  if (!worker) {
    worker = new Worker(new URL("./heic-worker.ts", import.meta.url).href);
    // an idle converter never keeps the process alive on its own
    (worker as unknown as { unref?: () => void }).unref?.();
  }
  return worker;
}

function runOne(job: HeicJob): Promise<HeicAnswer> {
  const w = workerNow();
  return new Promise<HeicAnswer>((resolve) => {
    let settled = false;
    const done = (a: HeicAnswer, broken = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      w.onmessage = null;
      w.onerror = null;
      if (broken) release();
      resolve(a);
    };
    const deadline = setTimeout(() => done({ ok: false, reason: "timeout", detail: "deadline" }, true),
      JOB_DEADLINE_MS);
    w.onmessage = (ev: MessageEvent<HeicAnswer>) => done(ev.data);
    /* A thread that died: its error text is Bun's, which quotes the source it
     * died in. Only the error's class name is kept, for the log. */
    w.onerror = (ev: ErrorEvent) => done({ ok: false, reason: "converter-failed",
      detail: `worker ${(ev.error as Error | undefined)?.name ?? "error"}` }, true);
    w.postMessage(job);
  });
}

/** Convert the stored HEIC at `src` into a JPEG at `dest`, one job at a time.
 *  Never rejects: a refusal is {ok: false, reason}, worded by heicRefusalText. */
export function convertHeic(src: string, dest: string,
  limits: { maxPixels?: number; maxBytes?: number } = {}): Promise<HeicResult> {
  const asked = performance.now();
  waiting++;
  const run = tail.then(async (): Promise<HeicResult> => {
    waiting--;
    const started = performance.now();
    const waitedMs = Math.round(started - asked);
    const maxBytes = limits.maxBytes ?? HEIC_MAX_BYTES;
    const st = await stat(src).catch(() => null);
    let answer: HeicAnswer;
    if (!st?.isFile()) answer = { ok: false, reason: "gone" };
    else if (st.size > maxBytes) {
      answer = { ok: false, reason: "too-many-bytes", mb: Math.round(st.size / 1048576),
        limitMb: Math.round(maxBytes / 1048576) };
    } else {
      answer = await runOne({ src, dest, maxPixels: limits.maxPixels ?? HEIC_MAX_PIXELS,
        quality: JPEG_QUALITY });
    }
    if (!idleTimer && worker) {
      idleTimer = setTimeout(release, IDLE_MS);
      (idleTimer as unknown as { unref?: () => void }).unref?.();
    }
    return { ...answer, waitedMs, ms: Math.round(performance.now() - started) };
  });
  tail = run.catch(() => {});
  return run;
}

/** Diagnostics and tests: jobs not started yet, and whether a worker is up. */
export function heicQueueState(): { waiting: number; worker: boolean } {
  return { waiting, worker: !!worker };
}

/** Tests: let the worker go now. */
export function releaseHeicWorker(): void {
  release();
}
