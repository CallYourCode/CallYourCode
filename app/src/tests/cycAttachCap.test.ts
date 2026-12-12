import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';
vi.hoisted(() => {
  (globalThis as any).indexedDB = {open: () => ({})};
});
const toast = vi.fn();
vi.mock('../components/widgets', async (orig) => ({
  ...(await orig<typeof import('../components/widgets')>()),
  toast: (...a: unknown[]) => toast(...a)
}));
import {createComposerBlocks} from '../features/composer/components/composerBlocks';

// 2026-12-12, the owner's phone: a 1479528411-byte video went into the box, was
// copied whole into the composition vault, then into the transfer vault and
// hashed (about 80 s under "sending 0%"), and only then refused by the engine
// at begin (1 GiB cap). The cap is 2 GiB now, and the box's one intake refuses
// a file over it at once, with the size and the limit, before any copy.
const GiB = 1024 * 1024 * 1024;

function sized(name: string, size: number, type = 'video/mp4'): File {
  const f = new File(['x'], name, {type});
  Object.defineProperty(f, 'size', {value: size});
  return f;
}

function makeBlocks(onStage = vi.fn(() => Promise.resolve())) {
  const input = document.createElement('div');
  const composerRows = document.createElement('div');
  const api = createComposerBlocks({
    input,
    composerRows,
    btnAttach: document.createElement('button'),
    isDisabled: () => false,
    setEmpty: vi.fn(),
    applyPlaceholder: vi.fn(),
    onStage
  });
  composerRows.append(api.blocksRow, api.blocksThumb);
  document.body.append(composerRows);
  return {api, onStage};
}

beforeEach(() => {
  (URL as any).createObjectURL = vi.fn(() => 'blob:test');
  (URL as any).revokeObjectURL = vi.fn();
  document.body.innerHTML = '';
  toast.mockClear();
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('the attachment cap at the composer intake', () => {
  test('a file over 2 GiB is refused at once with its size and the limit: never staged', () => {
    const {api, onStage} = makeBlocks();
    api.stage(sized('trip.mp4', 2500000000));
    expect(toast).toHaveBeenCalledWith('File too large: 2.33 GB, limit 2 GB', 6000);
    expect(api.staged()).toHaveLength(0);
    expect(api.blocksRow.querySelector('.cyc-attach-chip')).toBeNull();
    expect(onStage).not.toHaveBeenCalled();
  });

  test("the owner's 1479528411-byte video and exactly 2 GiB are staged; one byte more is refused", () => {
    const {api} = makeBlocks();
    api.stage(sized('owner.mp4', 1479528411));
    api.stage(sized('edge.mp4', 2 * GiB));
    expect(api.staged().map((s) => s.file.name)).toEqual(['owner.mp4', 'edge.mp4']);
    expect(toast).not.toHaveBeenCalled();
    api.stage(sized('over.mp4', 2 * GiB + 1));
    expect(toast).toHaveBeenCalledWith('File too large: over the 2 GB limit', 6000);
    expect(api.staged()).toHaveLength(2);
  });
});
