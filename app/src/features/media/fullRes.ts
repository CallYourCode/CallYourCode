// The one queue for full-resolution image work: decoding a photo at its own
// size (a 12 MP photo is a 48 MB bitmap), to make a preview of it or to convert
// a HEIC. Jobs run one after another in the order they were asked for, so a
// batch of N photos holds one full-size bitmap at a time, never N (31 decodes
// started together got Chromium's renderer OOM-killed in a 2 GB sandbox,
// 2026-12-24, scratchpad/photo-batch). Every job still runs; none is dropped.
//
// `skip` is asked when the job's turn comes: true means nobody wants the result
// any more (a removed chip, a closed chat), so the job resolves undefined
// without decoding. A job that throws, even synchronously, rejects only its own
// promise; the queue carries on with the next.

let tail: Promise<unknown> = Promise.resolve();
let waiting = 0;

export function fullRes<T>(
  run: () => Promise<T> | T,
  skip?: () => boolean
): Promise<T | undefined> {
  waiting++;
  const job = tail.then(async () => {
    waiting--;
    if (skip?.()) return undefined;
    return await run();
  });
  tail = job.catch((): undefined => undefined);
  return job;
}

// Jobs asked for and not yet started (diagnostics and tests).
export function fullResWaiting(): number {
  return waiting;
}
