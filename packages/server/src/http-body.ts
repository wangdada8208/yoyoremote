/**
 * YoYoRemote server — bounded HTTP request body helpers.
 *
 * Prevents unbounded memory allocation and indefinite stream draining on JSON
 * routes and the network speed probe endpoint.
 */
import type http from "node:http";

/**
 * Parse a positive integer from an environment variable, falling back when
 * unset, non-numeric, non-finite, or <= 0.
 */
export function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

/** Default maximum JSON request body size (1 MiB, configurable via YOYO_MAX_JSON_BYTES). */
export const DEFAULT_JSON_MAX_BYTES = parsePositiveIntEnv(process.env.YOYO_MAX_JSON_BYTES, 1024 * 1024);

/** Tighter JSON body cap for public / authentication endpoints (64 KiB). */
export const AUTH_JSON_MAX_BYTES = 64 * 1024;

/** Maximum payload size accepted by POST /api/v1/network/speed (2 MiB). */
export const SPEED_PROBE_MAX_BYTES = 2 * 1024 * 1024;

/** Maximum number of concurrent in-flight POST /api/v1/network/speed probes. */
export const MAX_CONCURRENT_SPEED_PROBES = parsePositiveIntEnv(process.env.YOYO_MAX_CONCURRENT_SPEED_PROBES, 8);

/**
 * Thrown by `readJson` when either the declared `Content-Length` or the
 * cumulative streamed byte count exceeds the configured byte limit.
 */
export class PayloadTooLargeError extends Error {
  readonly maxBytes: number;
  readonly receivedBytes?: number;

  constructor(maxBytes: number, receivedBytes?: number) {
    super(`Request body exceeds limit of ${maxBytes} bytes`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
    this.receivedBytes = receivedBytes;
  }
}

/**
 * Strictly parse an HTTP `Content-Length` header value into a non-negative
 * safe integer. Returns `null` when missing or invalid so callers fall through
 * to streaming byte counting.
 */
export function parseContentLength(header: string | string[] | undefined): number | null {
  if (header === undefined) return null;
  let raw: string;
  if (Array.isArray(header)) {
    if (header.length === 0) return null;
    const trimmedValues = header.map((v) => v.trim());
    // If duplicate headers disagree, fall through to streaming byte counting.
    if (trimmedValues.some((v) => v !== trimmedValues[0])) return null;
    raw = trimmedValues[0];
  } else {
    raw = header.trim();
  }
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

/**
 * Read and parse a JSON request body while enforcing a hard `maxBytes` cap.
 *
 * - Fast-rejects immediately when a valid `Content-Length` exceeds `maxBytes`.
 * - Falls through to streaming byte counting when `Content-Length` is missing,
 *   invalid, or understated.
 * - Immediately stops reading and throws `PayloadTooLargeError` as soon as
 *   cumulative bytes exceed `maxBytes` (exiting `for await` invokes the stream
 *   iterator's `return()`, tearing down `req` without buffering further data).
 */
export async function readJson(
  req: http.IncomingMessage,
  maxBytes: number = DEFAULT_JSON_MAX_BYTES,
): Promise<Record<string, unknown> | null> {
  const declared = parseContentLength(req.headers["content-length"]);
  if (declared !== null && declared > maxBytes) {
    throw new PayloadTooLargeError(maxBytes, declared);
  }

  const chunks: Buffer[] = [];
  let receivedBytes = 0;
  for await (const chunk of req) {
    const buf =
      typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk as Uint8Array);
    receivedBytes += buf.length;
    if (receivedBytes > maxBytes) {
      req.pause();
      throw new PayloadTooLargeError(maxBytes, receivedBytes);
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks, receivedBytes).toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Send HTTP 413 Payload Too Large with `Connection: close`, guarding
 * `res.headersSent`, and ensure the request stream is destroyed once the
 * response finishes flushing (avoiding premature ECONNRESET before the client
 * receives the 413 response).
 */
export function sendPayloadTooLarge(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sendJson: (res: http.ServerResponse, status: number, obj: unknown) => void,
): void {
  if (!res.headersSent) {
    res.setHeader("Connection", "close");
    res.once("finish", () => {
      if (!req.destroyed) req.destroy();
    });
    sendJson(res, 413, { ok: false, error: "请求体过大" });
    return;
  }
  if (!req.destroyed) req.destroy();
}
