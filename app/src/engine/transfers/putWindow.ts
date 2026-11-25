// The upload window of one engine pipe: how many segment PUTs may be
// unanswered at once (transfers/worker.ts takes a slot per PUT and gives it
// back when the PUT settles).
//
// Every chat line, attach and page fetch rides the same ordered sealed socket
// as the upload, so it waits behind whatever upload bytes sit below the app:
// the WebSocket buffer, the OS socket buffer, the link. Only the engine's PUT
// answers can bound those bytes, so the unanswered PUTs are the window. Its
// size must follow the path: a fixed small window starves a long fat path
// (2 segments per round trip lost up to half the throughput at 150 ms one
// way), a fixed large one parks megabytes ahead of the chat on a slow link.
//
// So the window is delay-based (LEDBAT, RFC 6817, in segments): every PUT
// answer is a round-trip sample. `base` is the lowest sample since the last
// reset, the path with nothing of ours queued ahead (the first PUT of a burst
// always has an empty path). The queueing delay is the recent filtered sample
// minus `base`: exactly how long a chat frame sent now would wait behind upload
// bytes. Below QUEUE_TARGET_MS the window grows (doubling per round trip until
// the delay first reaches half the target, then at most one segment per round
// trip); above it the window shrinks in proportion, at most halving per round
// trip. A long fat path settles at its bandwidth-delay product plus the target;
// a slow link, where one segment alone takes longer than the target to cross,
// sits on the floor.
export const WINDOW_MIN = 2;
export const WINDOW_MAX = 32;
// What a chat frame may wait behind upload bytes on a path whose segment time
// is under it. 150 ms: below the ~200 ms where a chat tap starts to feel
// late, and above the round-to-round jitter of the engine's own PUT handling
// (seal, base64, disk write: tens of ms), so that jitter alone does not read
// as a queue and starve a fast path. Measured per link in
// scratchpad/upload-priority/round2.
export const QUEUE_TARGET_MS = 150;
// The queueing delay is read off the lowest of the last few samples, so one
// slow engine answer (a GC, a disk flush) does not shrink the window.
const FILTER = 3;

export class PutWindow {
  cwnd = WINDOW_MIN;
  used = 0;
  private waiters: Array<() => void> = [];
  private base: number | null = null;
  private recent: number[] = [];
  private slowStart = true;

  limit(): number {
    return Math.floor(this.cwnd);
  }

  // Resolves holding a slot. FIFO: a waiting transfer is never overtaken, so
  // two uploads on one pipe alternate.
  take(): Promise<void> {
    if (this.used < this.limit() && this.waiters.length === 0) {
      this.used++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  give(): void {
    this.used--;
    this.grant();
  }

  // One PUT answered after `rttMs`. `limited`: the window was full when it was
  // answered (only a window that is in use may grow).
  ack(rttMs: number, limited: boolean): void {
    if (!(rttMs >= 0) || !Number.isFinite(rttMs)) return;
    this.base = this.base === null ? rttMs : Math.min(this.base, rttMs);
    this.recent.push(rttMs);
    if (this.recent.length > FILTER) this.recent.shift();
    if (this.slowStart) {
      if (rttMs - this.base < QUEUE_TARGET_MS / 2) {
        if (limited) this.cwnd += 1;
        this.settle();
        return;
      }
      this.slowStart = false;
    }
    const queued = Math.min(...this.recent) - this.base;
    let off = (QUEUE_TARGET_MS - queued) / QUEUE_TARGET_MS;
    if (off > 0 && !limited) off = 0;
    off = Math.max(off, -this.cwnd / 2);
    this.cwnd += off / this.cwnd;
    this.settle();
  }

  // A new pipe or a new burst: what the last path measured says nothing about
  // this one. Slots in use stay counted (their PUTs still settle and give).
  reset(): void {
    this.cwnd = WINDOW_MIN;
    this.base = null;
    this.recent = [];
    this.slowStart = true;
  }

  private settle(): void {
    this.cwnd = Math.min(WINDOW_MAX, Math.max(WINDOW_MIN, this.cwnd));
    this.grant();
  }

  private grant(): void {
    while (this.waiters.length && this.used < this.limit()) {
      this.used++;
      this.waiters.shift()!();
    }
  }
}
