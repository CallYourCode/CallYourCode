/* THE SURFACE OF libheif-js THAT chat/heic-worker.ts USES.
 *
 * libheif-js 1.19.8 (LGPL-3.0, an Emscripten build of libheif with libde265,
 * pinned in package.json) ships a .d.ts for its raw C bindings but none for the
 * `wasm-bundle` entry, which is the one that embeds the .wasm in the .js and so
 * needs no file next to it at run time. Declared here, smallest surface first,
 * the same way qrcode-terminal.d.ts declares its one call. A wrong call is a
 * type error, which `any` would not be.
 *
 * The worker owns its heif_context (rather than the bundle's HeifDecoder
 * helper) so the context's security limit can be set before the file is read,
 * and decodes with heif_js_decode_image2 directly so it can check the decoded
 * plane's size before copying it (the helper's display() copies without a
 * check, from a timer, where a mismatch throws outside any catch).
 */
declare module "libheif-js/wasm-bundle.js" {
  /** An Emscripten enum value: compared by identity. */
  export type HeifEnum = { readonly value: number };
  /** The bundle's own heif_context object; `$$.ptr` is the raw C pointer. */
  export type HeifContext = { readonly $$: { readonly ptr: number } };
  export type HeifHandle = unknown;
  export type HeifError = { readonly code: HeifEnum; readonly message: string };
  export type HeifChannel = { id: HeifEnum; width: number; height: number; stride: number; data: Uint8Array };
  export type HeifDecoded = { code?: HeifEnum; image: unknown; channels: HeifChannel[] };
  export interface LibHeif {
    heif_context_alloc(): HeifContext | null;
    heif_context_free(ctx: HeifContext): void;
    heif_context_read_from_memory(ctx: HeifContext, bytes: Uint8Array): HeifError;
    /** heif_context_set_maximum_image_size_limit(ctx, side): libheif's own cap, side * side pixels */
    _heif_context_set_maximum_image_size_limit(ctxPtr: number, side: number): void;
    heif_js_context_get_list_of_top_level_image_IDs(ctx: HeifContext): ArrayLike<number> & { code?: HeifEnum };
    heif_js_context_get_image_handle(ctx: HeifContext, id: number): HeifHandle & { code?: HeifEnum };
    heif_image_handle_is_primary_image(handle: HeifHandle): number;
    /** the size AFTER the image's transformations (irot/imir/clap) */
    heif_image_handle_get_width(handle: HeifHandle): number;
    heif_image_handle_get_height(handle: HeifHandle): number;
    heif_image_handle_release(handle: HeifHandle): void;
    /** decode, transformations applied; null or `code` set on failure */
    heif_js_decode_image2(handle: HeifHandle, colorspace: HeifEnum, chroma: HeifEnum): HeifDecoded | null;
    heif_image_release(image: unknown): void;
    heif_error_code: { heif_error_Ok: HeifEnum };
    heif_colorspace: { heif_colorspace_RGB: HeifEnum };
    heif_chroma: { heif_chroma_interleaved_RGBA: HeifEnum };
    heif_channel: { heif_channel_interleaved: HeifEnum };
  }
  const libheif: LibHeif;
  export default libheif;
}
