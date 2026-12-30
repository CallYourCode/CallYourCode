/* THE SURFACE OF libheif-js THAT chat/heic-worker.ts USES.
 *
 * libheif-js 1.19.8 (LGPL-3.0, an Emscripten build of libheif with libde265,
 * pinned in package.json) ships a .d.ts for its raw C bindings but none for the
 * `wasm-bundle` entry, which is the one that embeds the .wasm in the .js and so
 * needs no file next to it at run time. Declared here, smallest surface first,
 * the same way qrcode-terminal.d.ts declares its one call. A wrong call is a
 * type error, which `any` would not be.
 */
declare module "libheif-js/wasm-bundle.js" {
  export type HeifDisplayTarget = { data: Uint8ClampedArray; width: number; height: number };
  export interface HeifImage {
    /** the raw heif_image_handle pointer */
    readonly handle: number;
    /** the size AFTER the image's transformations (irot/imir/clap) */
    get_width(): number;
    get_height(): number;
    /** decode to interleaved RGBA, transformations applied; null on failure */
    display(target: HeifDisplayTarget, done: (out: HeifDisplayTarget | null) => void): void;
    free(): void;
  }
  export interface HeifDecoder {
    /** the heif_context of the last decode(), for heif_context_free */
    readonly decoder: unknown;
    /** parse the container (no pixels are decoded); every top-level image */
    decode(bytes: Uint8Array): HeifImage[];
  }
  export interface LibHeif {
    HeifDecoder: new () => HeifDecoder;
    heif_image_handle_is_primary_image(handle: number): number;
    heif_context_free(ctx: unknown): void;
  }
  const libheif: LibHeif;
  export default libheif;
}
