# HEIC fixtures

Real HEVC-coded HEIF stills (not mocks), encoded by libheif 1.17.6 with the x265 plugin through a
scratch generator (cyc-builder tools/photo-batch/heic/make-heic.py, set `unit`). The product never
uses a host libheif: these files only feed chat/heic.test.ts, routes/heic-upload.test.ts and
chat/heic-delivery.test.ts.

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

manifest.json has each file's size and sha256.
