import {beforeEach, describe, expect, test, vi} from 'vitest';
import {
  __localUploadStats,
  aliasLocalUpload,
  localUploadFile,
  localUploadUrl,
  rememberLocalUpload,
  settleLocalUpload
} from '../features/composer/localUploadUrls';

// The pending album paints a send's photos from their local files until the
// engine has them. Over 64 MB the URL cache evicted the first photos of the
// batch while they were still moving, and their tiles fell back to the engine
// URL of a transfer key the engine never had: "Image no longer on disk"
// (31 x 12 MP: tiles 0-4; 53: 26 tiles; scratchpad/photo-batch/handoff).

const MB = 1024 * 1024;
const photo = (i: number, mb = 2.5) => {
  const f = new File(['x'], `IMG_${6000 + i}.JPG`, {type: 'image/jpeg'});
  Object.defineProperty(f, 'size', {value: Math.round(mb * MB)});
  return f;
};
let n = 0;
let seq = 0;
beforeEach(() => {
  seq++;
  (URL as any).createObjectURL = vi.fn((f: File) => `blob:u${++n}:${f.name}`);
  (URL as any).revokeObjectURL = vi.fn();
});
const keyOf = (i: number) => `s${seq}-k-${i}`;
const idOf = (i: number) => `s${seq}-up-${i}`;
const settleAll = (count: number) => {
  for (let i = 0; i < count; i++) {
    expect(aliasLocalUpload(keyOf(i), idOf(i))).toBe(true);
    settleLocalUpload(keyOf(i));
  }
};

describe('local photo URLs', () => {
  test('a pending 53-photo album (132 MB) keeps every local URL until the engine has it', () => {
    const files = Array.from({length: 53}, (_, i) => photo(i));
    files.forEach((f, i) => rememberLocalUpload(keyOf(i), f, {pending: true}));
    expect(files.every((f, i) => localUploadFile(localUploadUrl(keyOf(i))!) === f)).toBe(true);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    settleAll(53);
  });
  test('settled onto its uploadId an album is cache: the same URL, bounded to 64 MB, oldest out first', () => {
    const files = Array.from({length: 53}, (_, i) => photo(i));
    files.forEach((f, i) => rememberLocalUpload(keyOf(i), f, {pending: true}));
    const urls = files.map((_, i) => localUploadUrl(keyOf(i)));
    settleAll(53);
    // the transfer keys are gone; the ids that kept a URL kept the SAME one
    expect(files.every((_, i) => localUploadUrl(keyOf(i)) === undefined)).toBe(true);
    const kept = files.map((_, i) => localUploadUrl(idOf(i)));
    kept.forEach((u, i) => u && expect(u).toBe(urls[i]));
    expect(__localUploadStats().countedBytes).toBeLessThanOrEqual(64 * MB);
    // the newest photos stay; the first ones fall back to the engine, which has them
    expect(kept[52]).toBeDefined();
    expect(kept[0]).toBeUndefined();
    expect(kept.filter(Boolean).length).toBe(25);
  });
  test('a new pending album never evicts, and is never evicted by, cache', () => {
    const old = Array.from({length: 30}, (_, i) => photo(i));
    old.forEach((f, i) => rememberLocalUpload(keyOf(i), f, {pending: true}));
    settleAll(30);
    const before = __localUploadStats().countedBytes;
    seq++;
    const next = Array.from({length: 40}, (_, i) => photo(i));
    next.forEach((f, i) => rememberLocalUpload(keyOf(i), f, {pending: true}));
    expect(__localUploadStats().countedBytes).toBe(before);
    // a settled photo minted later (an evicted key's fallback) evicts cache only
    rememberLocalUpload(`s${seq}-late`, photo(99, 10));
    expect(next.every((f, i) => localUploadFile(localUploadUrl(keyOf(i))!) === f)).toBe(true);
    settleAll(40);
  });
  test('a cancelled send lets go of its pending URLs (revoked, nothing counted)', () => {
    const f = photo(1);
    rememberLocalUpload(keyOf(1), f, {pending: true});
    const url = localUploadUrl(keyOf(1))!;
    const counted = __localUploadStats().countedBytes;
    settleLocalUpload(keyOf(1));
    expect(localUploadUrl(keyOf(1))).toBeUndefined();
    expect(localUploadFile(url)).toBeUndefined();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
    expect(__localUploadStats().countedBytes).toBe(counted);
  });
});
