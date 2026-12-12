import {formatBytes} from '@/features/media/mediaBox';
import type {TransferRow} from './rows';

// The engine's size caps per transfer kind, mirrored here (the engine is the
// authority: routes/transfer.ts CAP, refused at begin with 413 {max}):
// /user-audio 300 MB (USER_AUDIO, his call 2026-08-09) and /upload 2 GiB
// (UPLOAD_MAX, chat/uploads.ts, his call 2026-12-12). The app refuses a file
// over its kind's cap before it spends anything on it (the composer's vault
// copy, the transfer's vault copy, the begin hash), and names the cap in the
// failed bubble when a 413 carries no `max`.
export const KIND_CAP: Record<TransferRow['kind'], number> = {
  'user-audio': 300 * 1024 * 1024,
  upload: 2 * 1024 * 1024 * 1024
};

export function overCap(size: number, kind: TransferRow['kind']): boolean {
  return size > KIND_CAP[kind];
}

// The refusal in the user's words, sizes as the document card prints them
// ("File too large: 1.38 GB, limit 2 GB"). A size that rounds to the limit
// itself (2 GiB + 1 byte reads "2 GB") says "over" instead of a size that
// looks equal to the limit.
export function tooLargeCopy(size: number, cap: number): string {
  const s = formatBytes(size);
  const c = formatBytes(cap);
  return s === c ? `File too large: over the ${c} limit` : `File too large: ${s}, limit ${c}`;
}
