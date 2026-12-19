/**
 * Pure, reusable v11 rich clipboard & parallel file transfer handlers for the
 * YoYoRemote agent.
 *
 * Extracted so both `packages/agent/src/index.ts` and end-to-end integration
 * tests execute the exact same wire-level state machine against
 * `RichClipboardEngine`, `ParallelChunkedTransferEngine`, and `Clipboard`.
 */

import { createHash } from "node:crypto";
import {
  Clipboard,
  MAX_CLIPBOARD_IMAGE_BYTES,
  isSupportedImageMime,
} from "./clipboard.ts";
import {
  MAX_RICH_CLIPBOARD_BYTES,
  ParallelChunkedTransferEngine,
  RichClipboardEngine,
} from "./v11-rich-clipboard-transfer.ts";

const V11_PROTOCOL_VERSION = 1;

export interface V11ClipTransferContext {
  roomId: string;
  richClip: RichClipboardEngine;
  parallelXfer: ParallelChunkedTransferEngine;
  clipboard: Clipboard;
  captureWidth: number;
  captureHeight: number;
  send: (msg: Record<string, unknown>) => void;
  log?: (line: string) => void;
}

/** Extract the MIME/format name from a string or object (`mime`, `formatName`, `name`). */
export function v11ClipMimeOf(fmt: unknown): string {
  if (typeof fmt === "string") return fmt.length > 0 ? fmt : "text/plain";
  if (fmt && typeof fmt === "object") {
    const o = fmt as Record<string, unknown>;
    if (typeof o.mime === "string" && o.mime.length > 0) return o.mime;
    if (typeof o.formatName === "string" && o.formatName.length > 0) return o.formatName;
    if (typeof o.name === "string" && o.name.length > 0) return o.name;
  }
  return "text/plain";
}

function resolveTransferId(msg: Record<string, unknown>, fallback = ""): string {
  if (typeof msg.transferId === "string" && msg.transferId.length > 0) return msg.transferId;
  if (typeof msg.blockKey === "string" && msg.blockKey.length > 0) return msg.blockKey;
  return fallback;
}

function isAllowedRichMime(mime: string): boolean {
  if (mime.startsWith("image/")) return isSupportedImageMime(mime);
  return true;
}

export function handleV11ClipFormatList(ctx: V11ClipTransferContext, msg: Record<string, unknown>): void {
  const formats = Array.isArray(msg.formats) ? msg.formats : [];
  const mimes = formats.map(v11ClipMimeOf).filter((m) => isAllowedRichMime(m));
  if (mimes.length === 0) return;

  // Prefer an allowlisted image MIME when present (rich paste), else text/plain, else first.
  const preferredImage = mimes.find((m) => isSupportedImageMime(m));
  const chosenMime = preferredImage ?? (mimes.includes("text/plain") ? "text/plain" : mimes[0]!);

  const transferId = resolveTransferId(msg, `v11-clip-${ctx.richClip.stats.blocksReceived + 1}`);
  const ask = ctx.richClip.handleFormatList({ kind: "FormatList", formats: mimes }, chosenMime);
  if (!ask) return;

  // Map the wire transferId (not only the internal cb-N key) to the chosen format.
  ctx.richClip.noteAsk({ kind: "Ask", formatName: chosenMime, blockKey: transferId });
  ctx.send({
    v: V11_PROTOCOL_VERSION,
    type: "clip.ask",
    roomId: ctx.roomId,
    transferId,
    blockKey: transferId,
    mime: chosenMime,
    formatName: chosenMime,
  });
}

export function handleV11ClipAsk(ctx: V11ClipTransferContext, msg: Record<string, unknown>): void {
  const transferId = resolveTransferId(msg);
  if (!transferId) return;
  const mime =
    typeof msg.mime === "string" && msg.mime.length > 0
      ? msg.mime
      : typeof msg.formatName === "string" && msg.formatName.length > 0
        ? msg.formatName
        : "text/plain";

  if (!isAllowedRichMime(mime)) {
    ctx.send({
      v: V11_PROTOCOL_VERSION,
      type: "clip.confirm",
      roomId: ctx.roomId,
      transferId,
      blockKey: transferId,
      mime,
      formatName: mime,
      accepted: false,
      blockCount: 0,
      totalBytes: 0,
      err: "CB_FAILED",
    });
    return;
  }

  // Lazy-seed local image content from OS/memory clipboard if not yet cached in richClip.
  if (isSupportedImageMime(mime) && !ctx.richClip.getLocalContent(mime)) {
    try {
      const localImg = ctx.clipboard.readImage();
      if (localImg && localImg.mime === mime && localImg.data.length <= MAX_CLIPBOARD_IMAGE_BYTES) {
        ctx.richClip.setLocalContent(mime, localImg.data);
      }
    } catch {
      /* best-effort */
    }
  }

  const confirm = ctx.richClip.handleAsk({ kind: "Ask", formatName: mime, blockKey: transferId });
  ctx.send({
    v: V11_PROTOCOL_VERSION,
    type: "clip.confirm",
    roomId: ctx.roomId,
    transferId,
    blockKey: transferId,
    mime,
    formatName: mime,
    accepted: confirm.err === undefined,
    blockCount: confirm.blockCount,
    totalBytes: confirm.totalBytes,
    chunkSize: ctx.richClip.chunkSize,
    sha256: confirm.sha256 || undefined,
    ...(confirm.err ? { err: confirm.err } : {}),
  });

  if (confirm.err === undefined && confirm.blockCount > 0) {
    // Use the independent clipboard TokenBucketLimiter via sendAllBlocks when rate-limited,
    // or send synchronously when unlimited so unit tests observe immediate delivery.
    const emitBlocks = (blocks: ReturnType<RichClipboardEngine["getAllBlocks"]>) => {
      for (const block of blocks) {
        ctx.send({
          v: V11_PROTOCOL_VERSION,
          type: "clip.block",
          roomId: ctx.roomId,
          transferId,
          blockKey: transferId,
          index: block.blockId,
          blockId: block.blockId,
          totalIndexes: confirm.blockCount,
          totalChunks: confirm.blockCount,
          mime,
          formatName: mime,
          dataB64: block.data.toString("base64"),
          sha256: createHash("sha256").update(block.data).digest("hex"),
        });
      }
    };
    if (ctx.richClip.clipboardLimiter.bytesPerSec > 0) {
      void ctx.richClip.sendAllBlocks(transferId).then(emitBlocks).catch(() => {});
    } else {
      emitBlocks(ctx.richClip.getAllBlocks(transferId));
    }
  }
}

export function handleV11ClipConfirm(ctx: V11ClipTransferContext, msg: Record<string, unknown>): void {
  const transferId = resolveTransferId(msg);
  if (!transferId) return;
  const accepted = msg.accepted === true;
  const blockCount = typeof msg.blockCount === "number" ? Math.round(msg.blockCount) : 0;
  const totalBytes = typeof msg.totalBytes === "number" ? Math.round(msg.totalBytes) : 0;
  const sha256 = typeof msg.sha256 === "string" ? msg.sha256 : "";
  const chunkSize =
    typeof msg.chunkSize === "number" && Number.isFinite(msg.chunkSize) && msg.chunkSize > 0
      ? Math.round(msg.chunkSize)
      : undefined;

  const mime =
    typeof msg.mime === "string" && msg.mime.length > 0
      ? msg.mime
      : typeof msg.formatName === "string" && msg.formatName.length > 0
        ? msg.formatName
        : undefined;
  if (mime) {
    if (!isAllowedRichMime(mime)) {
      ctx.log?.(`[v11-clip] confirm ${transferId} rejected: unsupported mime ${mime}`);
      return;
    }
    ctx.richClip.noteAsk({ kind: "Ask", formatName: mime, blockKey: transferId });
  }

  const maxAllowed = Math.min(MAX_CLIPBOARD_IMAGE_BYTES, MAX_RICH_CLIPBOARD_BYTES, ctx.richClip.maxBytes);
  if (accepted && totalBytes > maxAllowed) {
    ctx.log?.(`[v11-clip] confirm ${transferId} rejected: totalBytes ${totalBytes} exceeds cap ${maxAllowed}`);
    return;
  }

  const res = ctx.richClip.handleConfirm({
    kind: "Confirm",
    blockKey: transferId,
    blockCount,
    totalBytes,
    sha256,
    ...(chunkSize !== undefined ? { chunkSize } : {}),
    ...(accepted ? {} : { err: "CB_FAILED" as const }),
  });
  if (!res.ok) {
    ctx.log?.(`[v11-clip] confirm ${transferId} rejected: ${res.error ?? "unknown"}`);
  }
}

export function handleV11ClipBlock(ctx: V11ClipTransferContext, msg: Record<string, unknown>): void {
  const transferId = resolveTransferId(msg);
  const blockId =
    typeof msg.index === "number"
      ? Math.round(msg.index)
      : typeof msg.blockId === "number"
        ? Math.round(msg.blockId)
        : -1;
  const dataB64 =
    typeof msg.dataB64 === "string"
      ? msg.dataB64
      : typeof msg.data === "string"
        ? msg.data
        : "";
  const data = Buffer.from(dataB64, "base64");

  const mime =
    typeof msg.mime === "string" && msg.mime.length > 0
      ? msg.mime
      : typeof msg.formatName === "string" && msg.formatName.length > 0
        ? msg.formatName
        : undefined;

  const sendReject = (reason: string) => {
    ctx.log?.(`[v11-clip] block ${transferId}#${blockId} rejected: ${reason}`);
    ctx.send({
      v: V11_PROTOCOL_VERSION,
      type: "clip.block_confirm",
      roomId: ctx.roomId,
      transferId,
      blockKey: transferId,
      index: blockId,
      blockId,
      ok: false,
      err: "CB_FAILED",
      complete: false,
    });
  };

  if (!transferId || blockId < 0) {
    sendReject("missing transferId or invalid blockId");
    return;
  }
  if (mime && !isAllowedRichMime(mime)) {
    sendReject(`unsupported mime ${mime}`);
    return;
  }
  if (data.length > MAX_CLIPBOARD_IMAGE_BYTES || data.length > MAX_RICH_CLIPBOARD_BYTES) {
    sendReject(`block exceeds ${MAX_CLIPBOARD_IMAGE_BYTES} byte cap`);
    return;
  }
  if (typeof msg.sha256 === "string" && msg.sha256.length > 0) {
    const actual = createHash("sha256").update(data).digest("hex");
    if (actual !== msg.sha256.toLowerCase()) {
      sendReject(`block sha256 mismatch (expected ${msg.sha256}, got ${actual})`);
      return;
    }
  }

  const blockConfirm = ctx.richClip.handleBlock({
    kind: "Block",
    blockKey: transferId,
    blockId,
    data,
  });
  const ok = blockConfirm.err === undefined;
  const complete = ctx.richClip.isInboundComplete(transferId);
  ctx.send({
    v: V11_PROTOCOL_VERSION,
    type: "clip.block_confirm",
    roomId: ctx.roomId,
    transferId,
    blockKey: transferId,
    index: blockId,
    blockId,
    ok,
    ...(blockConfirm.err ? { err: blockConfirm.err } : {}),
    complete,
  });
}

export function handleV11ClipBlockConfirm(ctx: V11ClipTransferContext, msg: Record<string, unknown>): void {
  const transferId = resolveTransferId(msg);
  const blockId =
    typeof msg.index === "number"
      ? Math.round(msg.index)
      : typeof msg.blockId === "number"
        ? Math.round(msg.blockId)
        : -1;
  if (!transferId || blockId < 0) return;
  const err = msg.err === "CB_FAILED" || msg.ok === false ? ("CB_FAILED" as const) : undefined;
  ctx.richClip.handleBlockConfirm({
    kind: "BlockConfirm",
    blockKey: transferId,
    blockId,
    ...(err ? { err } : {}),
  });
}

export function handleV11ClipTextChange(ctx: V11ClipTransferContext, msg: Record<string, unknown>): void {
  const text = typeof msg.text === "string" ? msg.text : typeof msg.data === "string" ? msg.data : "";
  const res = ctx.richClip.receiveTextChange({ kind: "TextChangeRequest", formatId: 13, text });
  if (res.applied) {
    try {
      ctx.clipboard.write(text);
    } catch {
      /* legacy mirror is best-effort */
    }
    ctx.log?.(`[v11-clip] text_change applied (${text.length} chars)`);
  }
}

export function handleV11OleDrop(ctx: V11ClipTransferContext, msg: Record<string, unknown>): void {
  const transferId = resolveTransferId(msg, "v11-ole-drop");
  const filesIn = Array.isArray(msg.files) ? msg.files : [];
  const names = filesIn
    .map((f) => {
      const o = f as Record<string, unknown>;
      return typeof o.name === "string" ? o.name : "";
    })
    .filter((n) => n.length > 0);
  if (names.length === 0) return;
  const x =
    typeof msg.x === "number"
      ? Math.round(msg.x * ctx.captureWidth)
      : typeof msg.targetX === "number"
        ? Math.round(msg.targetX * ctx.captureWidth)
        : Math.round(ctx.captureWidth / 2);
  const y =
    typeof msg.y === "number"
      ? Math.round(msg.y * ctx.captureHeight)
      : typeof msg.targetY === "number"
        ? Math.round(msg.targetY * ctx.captureHeight)
        : Math.round(ctx.captureHeight / 2);
  ctx.richClip.handleFormatList(
    {
      kind: "FormatList",
      formats: names,
      hasAction: true,
      oleDrop: {
        targetX: x,
        targetY: y,
        screenId: typeof msg.screenId === "string" ? Number(msg.screenId) || 0 : 0,
      },
    },
    names[0],
  );
  ctx.richClip.noteAsk({ kind: "Ask", formatName: names[0]!, blockKey: transferId });
  ctx.send({
    v: V11_PROTOCOL_VERSION,
    type: "clip.ask",
    roomId: ctx.roomId,
    transferId,
    blockKey: transferId,
    mime: names[0]!,
    formatName: names[0]!,
  });
  ctx.log?.(`[v11-clip] ole_drop ${transferId}: ${names.length} file(s) at ${x},${y}`);
}

export function handleV11ParallelInit(ctx: V11ClipTransferContext, msg: Record<string, unknown>): void {
  const transferId = resolveTransferId(msg);
  const fileName = String(msg.fileName ?? "");
  const sizeBytes = typeof msg.sizeBytes === "number" ? msg.sizeBytes : 0;
  const chunkSize = typeof msg.chunkSize === "number" && msg.chunkSize > 0 ? Math.round(msg.chunkSize) : undefined;
  const parallelism = typeof msg.parallelism === "number" ? Math.round(msg.parallelism) : undefined;
  try {
    const begun = ctx.parallelXfer.beginTransfer(
      {
        destPath: fileName,
        size: sizeBytes,
        sha256: typeof msg.sha256 === "string" ? msg.sha256 : undefined,
      },
      { transferId, chunkSize, concurrency: parallelism },
    );
    ctx.send({
      v: V11_PROTOCOL_VERSION,
      type: "file.parallel.ack",
      roomId: ctx.roomId,
      transferId: begun.transferId,
      index: -1,
      receivedBytes: begun.resumeOffset,
      ok: true,
      missingChunks: begun.missingChunks,
      resumed: begun.resumed,
      totalChunks: begun.totalChunks,
      chunkSize: begun.chunkSize,
    });
    if (begun.totalChunks === 0) {
      const done = ctx.parallelXfer.completeTransfer(begun.transferId);
      ctx.send({
        v: V11_PROTOCOL_VERSION,
        type: "file.parallel.ack",
        roomId: ctx.roomId,
        transferId: begun.transferId,
        index: -1,
        receivedBytes: done.size ?? 0,
        ok: done.ok,
        complete: true,
        sha256: done.sha256,
        destPath: done.destPath,
        ...(done.ok ? {} : { error: done.error ?? "complete failed" }),
      });
    }
  } catch (err) {
    ctx.log?.(`[v11-file] parallel.init ${transferId} failed: ${err instanceof Error ? err.message : String(err)}`);
    ctx.send({
      v: V11_PROTOCOL_VERSION,
      type: "file.parallel.ack",
      roomId: ctx.roomId,
      transferId,
      index: -1,
      receivedBytes: 0,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function handleV11ParallelChunk(ctx: V11ClipTransferContext, msg: Record<string, unknown>): void {
  const transferId = resolveTransferId(msg);
  const index = typeof msg.index === "number" ? Math.round(msg.index) : 0;
  const dataB64 = typeof msg.dataB64 === "string" ? msg.dataB64 : "";
  const data = Buffer.from(dataB64, "base64");
  const res = ctx.parallelXfer.receiveChunk(
    transferId,
    index,
    data,
    typeof msg.sha256 === "string" ? msg.sha256 : undefined,
  );
  ctx.send({
    v: V11_PROTOCOL_VERSION,
    type: "file.parallel.ack",
    roomId: ctx.roomId,
    transferId,
    index,
    receivedBytes: res.ok ? res.offset + res.length : 0,
    receivedChunks: res.receivedChunks,
    totalChunks: res.totalChunks,
    ok: res.ok,
    ...(res.ok ? {} : { error: res.error ?? "chunk rejected" }),
  });
  if (res.ok && res.complete) {
    const done = ctx.parallelXfer.completeTransfer(transferId);
    ctx.send({
      v: V11_PROTOCOL_VERSION,
      type: "file.parallel.ack",
      roomId: ctx.roomId,
      transferId,
      index: -1,
      receivedBytes: done.size ?? 0,
      ok: done.ok,
      complete: true,
      sha256: done.sha256,
      destPath: done.destPath,
      ...(done.ok ? {} : { error: done.error ?? "complete failed" }),
    });
    ctx.log?.(`[v11-file] parallel transfer ${transferId} complete=${done.ok} dest=${done.destPath ?? ""}`);
  }
}

export function handleV11ParallelResume(ctx: V11ClipTransferContext, msg: Record<string, unknown>): void {
  const transferId = resolveTransferId(msg);
  const state = ctx.parallelXfer.getTransferState(transferId);
  ctx.send({
    v: V11_PROTOCOL_VERSION,
    type: "file.parallel.resume",
    roomId: ctx.roomId,
    transferId,
    receivedIndexes: state ? Array.from(state.bitmap).flatMap((b, i) => (b ? [i] : [])) : [],
    receivedBytes: typeof msg.receivedBytes === "number" ? msg.receivedBytes : 0,
    nextIndex: state ? (state.missingChunks[0] ?? state.totalChunks) : 0,
    missingChunks: state?.missingChunks ?? [],
    totalChunks: state?.totalChunks ?? 0,
  });
}
