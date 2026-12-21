import { MAX_FILE_BYTES } from "@figbloom/shared";

/**
 * The largest file a browser upload may be: 50 MB unless VITE_MAX_UPLOAD_MB says
 * otherwise, so a too-big file is refused with a clear message before any of it is
 * sent, instead of failing partway. Never above MAX_FILE_BYTES.
 */
const configured = Number(import.meta.env.VITE_MAX_UPLOAD_MB);
export const UPLOAD_LIMIT_BYTES = Math.min(
  (Number.isFinite(configured) && configured > 0 ? configured : 50) * 1024 ** 2,
  MAX_FILE_BYTES,
);
