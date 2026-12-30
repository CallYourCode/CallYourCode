# HEIC fixtures

Real HEVC-coded HEIF stills (not mocks), encoded by libheif 1.17.6 with the x265 plugin through
scratch generators (cyc-builder tools/photo-batch/heic/make-heic.py, set `unit`; the tiled ones by
tools/photo-batch/heic/r2/make-grid.py, which encodes each tile with libheif and lays them out in a
standard `grid` item with `irot`). lie-small-80mp.heic is the verifier's own file, copied unchanged
(verifier tools/gen.py, patch_ispe). The product never
uses a host libheif: these files only feed chat/heic.test.ts, routes/heic-upload.test.ts and
chat/heic-delivery.test.ts and chat/heif-budget.test.ts.

Each photo is drawn as what the person should see: red top-left, green top-right, blue
bottom-left, white bottom-right, a dark square near the top-left corner, mild noise. The stored
pixels are that picture turned by the inverse of its orientation, with libheif's irot/imir boxes
for it, plus an EXIF Orientation tag with the same value (as an iPhone writes).

| file | displayed | orientation | what it is for |
|---|---|---|---|
| o1.heic | 64 x 48 | 1 | upright |
| o6.heic | 48 x 64 | 6 | portrait, stored landscape (rotate 90 on display) |
| o3.heic | 64 x 48 | 3 | rotate 180 |
| o5.heic | 48 x 64 | 5 | transpose (a rotation plus a mirror) |
| huge-flat.heic | 10000 x 8000 | 1 | 80 MP in 18 KB: refused from its stated size, before any pixel |
| truncated.heic | - | - | the first half of o6.heic: the container points past the end |
| not-heif.heic | - | - | a PNG signature and junk under a .heic name |
| grid-o6.heic | 190 x 250 | 6 | tiled, the iPhone layout: 4 x 3 tiles of 64, last row and column overhang |
| grid-48mp-o6.heic | 6048 x 8064 | 6 | tiled 48 MP: 16 x 12 tiles of 512 (flat colours, so it is 33 KB) |
| lie-small-80mp.heic | - | - | the photo-heic verifier's file: huge-flat.heic with its ispe patched to say 100 x 80 |

manifest.json has each file's size and sha256.
