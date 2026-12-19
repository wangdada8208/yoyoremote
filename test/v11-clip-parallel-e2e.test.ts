/**
 * End-to-end & unit tests for:
 *  1. Rich clipboard handshake (`clip.format_list` -> `clip.ask` -> `clip.confirm`
 *     -> `clip.block` -> `clip.block_confirm`), SHA-256 verification, 10 MiB cap,
 *     MIME allowlist, separate TokenBucketLimiters, and dual echo suppression.
 *  2. Cross-platform OS clipboard adapters (`packages/agent/src/clipboard.ts`):
 *     Linux X11 (`TARGETS`), Wayland (`--list-types`), Windows (`powershell`),
 *     macOS (`pbcopy`/`pbpaste`/`osascript`), in-memory fallback, and `hasCommand`
 *     with `path.delimiter`.
 *  3. Parallel drag-and-drop file transfer (`file.ole_drop` with `files` array +
 *     `transferId`, `file.parallel.init`, `file.parallel.chunk` with base64 +
 *     per-chunk SHA-256 + concurrency, `file.parallel.ack`, `file.parallel.resume`
 *     missing-chunk resume without re-uploading completed chunks, and path jail).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  Clipboard,
  MAX_CLIPBOARD_IMAGE_BYTES,
  hasCommand,
  type ClipboardSpawnFn,
} from "../packages/agent/src/clipboard.ts";
import {
  MAX_RICH_CLIPBOARD_BYTES,
  ParallelChunkedTransferEngine,
  RichClipboardEngine,
  TokenBucketLimiter,
} from "../packages/agent/src/v11-rich-clipboard-transfer.ts";
import {
  v11ClipMimeOf,
  handleV11ClipFormatList,
  handleV11ClipAsk,
  handleV11ClipConfirm,
  handleV11ClipBlock,
  handleV11ClipBlockConfirm,
  handleV11ClipTextChange,
  handleV11OleDrop,
  handleV11ParallelInit,
  handleV11ParallelChunk,
  handleV11ParallelResume,
  type V11ClipTransferContext,
} from "../packages/agent/src/v11-clip-transfer-handlers.ts";
import {
  isV11ControlMessage,
  isV11ClipBlockConfirmMsg,
  isV11FileOleDropMsg,
  isV11FileParallelAckMsg,
  isV11FileParallelChunkMsg,
  isV11FileParallelInitMsg,
} from "../packages/protocol/src/v11-types.ts";

const UMD_SRC = fs.readFileSync(new URL("../apps/controller/v11-multimon-pip.js", import.meta.url), "utf8");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = Record<string, any>;
function loadUmdCjs(): AnyObj {
  const mod: AnyObj = { exports: {} };
  const wrapper = new Function("exports", "require", "module", "__filename", "__dirname", UMD_SRC);
  wrapper(mod.exports, () => ({}), mod, "v11-multimon-pip.js", ".");
  return mod.exports;
}
const { CanvasDropAndRichPasteV11 } = loadUmdCjs();

function sha256(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeInMemoryClipboard(): Clipboard {
  return new Clipboard({ platform: "linux", hasCommand: () => false });
}

function makeAgentHarness(opts: {
  root: string;
  chunkSize?: number;
  clipLimiter?: TokenBucketLimiter;
  fileLimiter?: TokenBucketLimiter;
  clipboard?: Clipboard;
  onAgentSend: (msg: Record<string, unknown>) => void;
}) {
  const clipboard = opts.clipboard ?? makeInMemoryClipboard();
  const richClip = new RichClipboardEngine({
    chunkSize: opts.chunkSize ?? 1024,
    limiter: opts.clipLimiter,
    onRemoteApplied: (formatName, data) => {
      if (formatName === "text/plain") clipboard.write(data.toString("utf8"));
      else if (formatName === "image/png" || formatName === "image/jpeg" || formatName === "image/webp") {
        clipboard.writeImage(formatName, data);
      }
    },
  });
  const parallelXfer = new ParallelChunkedTransferEngine({
    root: opts.root,
    chunkSize: opts.chunkSize ?? 1024,
    limiter: opts.fileLimiter,
  });
  const ctx: V11ClipTransferContext = {
    roomId: "room-e2e",
    richClip,
    parallelXfer,
    clipboard,
    captureWidth: 1920,
    captureHeight: 1080,
    send: opts.onAgentSend,
  };
  const dispatch = (msg: Record<string, unknown>) => {
    switch (msg.type) {
      case "clip.format_list":
        handleV11ClipFormatList(ctx, msg);
        break;
      case "clip.ask":
        handleV11ClipAsk(ctx, msg);
        break;
      case "clip.confirm":
        handleV11ClipConfirm(ctx, msg);
        break;
      case "clip.block":
        handleV11ClipBlock(ctx, msg);
        break;
      case "clip.block_confirm":
        handleV11ClipBlockConfirm(ctx, msg);
        break;
      case "clip.text_change":
        handleV11ClipTextChange(ctx, msg);
        break;
      case "file.ole_drop":
        handleV11OleDrop(ctx, msg);
        break;
      case "file.parallel.init":
        handleV11ParallelInit(ctx, msg);
        break;
      case "file.parallel.chunk":
        handleV11ParallelChunk(ctx, msg);
        break;
      case "file.parallel.resume":
        handleV11ParallelResume(ctx, msg);
        break;
    }
  };
  return { ctx, clipboard, richClip, parallelXfer, dispatch };
}

function fakeFile(name: string, bytes: Uint8Array, type = "application/octet-stream"): AnyObj {
  return {
    name,
    type,
    size: bytes.length,
    _bytes: bytes,
    slice(start: number, end: number) {
      const sub = bytes.subarray(start, end);
      return {
        size: sub.length,
        _bytes: sub,
        async arrayBuffer() {
          return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Rich Clipboard Handshake End-to-End
// ---------------------------------------------------------------------------

describe("Rich clipboard handshake end-to-end", () => {
  it("v11ClipMimeOf reads mime, formatName, name, and plain strings", () => {
    assert.equal(v11ClipMimeOf("image/png"), "image/png");
    assert.equal(v11ClipMimeOf({ mime: "image/jpeg" }), "image/jpeg");
    assert.equal(v11ClipMimeOf({ formatName: "image/webp" }), "image/webp");
    assert.equal(v11ClipMimeOf({ name: "image/png" }), "image/png");
    assert.equal(v11ClipMimeOf({ mime: "image/jpeg", formatName: "image/png", name: "text/plain" }), "image/jpeg");
    assert.equal(v11ClipMimeOf({}), "text/plain");
  });

  for (const mime of ["image/png", "image/jpeg", "image/webp"] as const) {
    it(`completes clip.format_list -> clip.ask -> clip.confirm -> clip.block -> clip.block_confirm for ${mime}`, async () => {
      const tmp = makeTempDir("yoyo-clip-e2e-");
      try {
        const wireLog: AnyObj[] = [];
        let controller: AnyObj;
        const agent = makeAgentHarness({
          root: tmp,
          chunkSize: 1024,
          onAgentSend: (msg) => {
            wireLog.push({ dir: "agent->ctrl", ...msg });
            controller.handleRemoteMessage(msg);
          },
        });
        controller = new CanvasDropAndRichPasteV11({
          roomId: "room-e2e",
          chunkSize: 1024,
          clipHandshake: true,
          send: (msg: AnyObj) => {
            wireLog.push({ dir: "ctrl->agent", ...msg });
            agent.dispatch(msg);
          },
        });

        const payload = Buffer.alloc(2500);
        for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;

        const res = await controller.sendImagePaste(payload, mime);
        assert.equal(res.ok, true);
        // Allow async handleClipAsk -> _buildClipBlockMessages promises to flush.
        await new Promise((r) => setTimeout(r, 30));

        const types = wireLog.map((m) => `${m.dir}:${m.type}`);
        assert.ok(types.includes("ctrl->agent:clip.format_list"));
        assert.ok(types.includes("agent->ctrl:clip.ask"));
        assert.ok(types.includes("ctrl->agent:clip.confirm"));
        assert.equal(wireLog.filter((m) => m.type === "clip.block").length, 3);
        assert.equal(wireLog.filter((m) => m.type === "clip.block_confirm").length, 3);

        // Verify all block_confirm messages pass protocol validator and report ok.
        const confirms = wireLog.filter((m) => m.type === "clip.block_confirm");
        assert.ok(confirms.every((c) => isV11ClipBlockConfirmMsg(c) && c.ok === true));
        assert.equal(confirms[confirms.length - 1].complete, true);

        // Verify agent OS/memory clipboard was updated with byte-exact image and SHA-256.
        const stored = agent.clipboard.readImage();
        assert.ok(stored, "agent clipboard should hold the reassembled image");
        assert.equal(stored.mime, mime);
        assert.equal(stored.sha256, sha256(payload));
        assert.deepEqual(stored.data, payload);

        // Verify controller recorded block confirmations.
        assert.equal(controller.blocksConfirmed, 3);

        // Verify echo suppression on both controller and agent.
        assert.equal(agent.richClip.isEcho(payload), true);
        assert.equal(agent.clipboard.isImageEcho(payload), true);
        const dup = await controller.sendImagePaste(payload, mime);
        assert.equal(dup.ok, false);
        assert.equal(dup.deduped, true);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  }

  it("rejects corrupted clip.block SHA-256 with CB_FAILED and never corrupts host clipboard", async () => {
    const tmp = makeTempDir("yoyo-clip-corrupt-");
    try {
      const replies: AnyObj[] = [];
      const agent = makeAgentHarness({
        root: tmp,
        chunkSize: 1024,
        onAgentSend: (msg) => replies.push(msg),
      });

      const original = Buffer.from("valid-png-bytes-1234567890");
      agent.dispatch({
        v: 1,
        type: "clip.format_list",
        roomId: "room-e2e",
        transferId: "t-bad",
        formats: [{ mime: "image/png", size: original.length }],
      });
      agent.dispatch({
        v: 1,
        type: "clip.confirm",
        roomId: "room-e2e",
        transferId: "t-bad",
        mime: "image/png",
        accepted: true,
        blockCount: 1,
        totalBytes: original.length,
        sha256: sha256(original),
      });

      // Corrupt one byte while sending the original SHA-256.
      const tampered = Buffer.from(original);
      tampered[0] ^= 0xff;
      agent.dispatch({
        v: 1,
        type: "clip.block",
        roomId: "room-e2e",
        transferId: "t-bad",
        index: 0,
        mime: "image/png",
        dataB64: tampered.toString("base64"),
        sha256: sha256(original),
      });

      const blockConfirm = replies.find((m) => m.type === "clip.block_confirm");
      assert.ok(blockConfirm);
      assert.equal(blockConfirm.ok, false);
      assert.equal(blockConfirm.err, "CB_FAILED");
      assert.equal(agent.clipboard.readImage(), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces 10 MiB cap and image MIME allowlist on both controller and agent", async () => {
    const tmp = makeTempDir("yoyo-clip-limits-");
    try {
      const sent: AnyObj[] = [];
      const controller = new CanvasDropAndRichPasteV11({
        roomId: "room-e2e",
        send: (m: AnyObj) => sent.push(m),
      });

      // Disallowed MIME on controller
      const badMime = await controller.sendImagePaste(new Uint8Array([1, 2, 3, 4]), "image/gif");
      assert.equal(badMime.ok, false);
      assert.equal(badMime.reason, "unsupported_mime");
      assert.equal(sent.length, 0);

      // Oversized (> 10 MiB) on controller
      const tooBig = new Uint8Array(MAX_CLIPBOARD_IMAGE_BYTES + 1);
      const bigRes = await controller.sendImagePaste(tooBig, "image/png");
      assert.equal(bigRes.ok, false);
      assert.equal(bigRes.reason, "too_large");
      assert.equal(sent.length, 0);

      // Agent rejects > 10 MiB confirm and disallowed image MIME
      const agentReplies: AnyObj[] = [];
      const agent = makeAgentHarness({
        root: tmp,
        onAgentSend: (m) => agentReplies.push(m),
      });
      assert.equal(MAX_CLIPBOARD_IMAGE_BYTES, MAX_RICH_CLIPBOARD_BYTES);

      agent.dispatch({
        v: 1,
        type: "clip.confirm",
        roomId: "room-e2e",
        transferId: "t-big",
        mime: "image/png",
        accepted: true,
        blockCount: 50,
        totalBytes: MAX_RICH_CLIPBOARD_BYTES + 1,
        sha256: "a".repeat(64),
      });
      agent.dispatch({
        v: 1,
        type: "clip.block",
        roomId: "room-e2e",
        transferId: "t-big",
        index: 0,
        mime: "image/png",
        dataB64: Buffer.from("abc").toString("base64"),
      });
      const rejBig = agentReplies.find((m) => m.type === "clip.block_confirm" && m.transferId === "t-big");
      assert.equal(rejBig?.ok, false);
      assert.equal(rejBig?.err, "CB_FAILED");

      agent.dispatch({
        v: 1,
        type: "clip.format_list",
        roomId: "room-e2e",
        transferId: "t-gif",
        formats: [{ mime: "image/gif" }],
      });
      assert.equal(agentReplies.some((m) => m.type === "clip.ask" && m.transferId === "t-gif"), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps clipboard and file transfer on separate TokenBucketLimiter instances", () => {
    const tmp = makeTempDir("yoyo-clip-buckets-");
    try {
      const fixedNow = () => 1_000_000;
      const clipLimiter = new TokenBucketLimiter({ bytesPerSec: 100_000, burstBytes: 100_000, now: fixedNow });
      const fileLimiter = new TokenBucketLimiter({ bytesPerSec: 100_000, burstBytes: 100_000, now: fixedNow });
      const agent = makeAgentHarness({
        root: tmp,
        clipLimiter,
        fileLimiter,
        onAgentSend: () => {},
      });
      assert.notEqual(agent.richClip.clipboardLimiter, agent.parallelXfer.fileLimiter);
      assert.equal(agent.richClip.clipboardLimiter.tryAcquire(100_000), true);
      assert.equal(agent.richClip.clipboardLimiter.tryAcquire(1), false);
      // File limiter is completely unaffected by exhausted clipboard bucket.
      assert.equal(agent.parallelXfer.fileLimiter.tryAcquire(100_000), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports agent -> controller rich image transfer with controller echo suppression", async () => {
    const tmp = makeTempDir("yoyo-clip-rev-");
    try {
      const receivedImages: AnyObj[] = [];
      let controller: AnyObj;
      const agent = makeAgentHarness({
        root: tmp,
        chunkSize: 1024,
        onAgentSend: (msg) => {
          controller.handleRemoteMessage(msg);
        },
      });
      controller = new CanvasDropAndRichPasteV11({
        roomId: "room-e2e",
        chunkSize: 1024,
        clipHandshake: true,
        onRemoteImage: (img: AnyObj) => receivedImages.push(img),
        send: (msg: AnyObj) => {
          agent.dispatch(msg);
        },
      });

      const hostImg = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42, 43, 44, 45]);
      agent.richClip.setLocalContent("image/png", hostImg);
      controller.handleRemoteMessage({
        v: 1,
        type: "clip.format_list",
        roomId: "room-e2e",
        transferId: "host-img-1",
        formats: [{ mime: "image/png", size: hostImg.length }],
      });
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(receivedImages.length, 1);
      assert.equal(receivedImages[0].mime, "image/png");
      assert.deepEqual(Buffer.from(receivedImages[0].data), hostImg);
      // Echo back to host is suppressed on the controller.
      const echoAttempt = await controller.sendImagePaste(hostImg, "image/png");
      assert.equal(echoAttempt.ok, false);
      assert.equal(echoAttempt.deduped, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Cross-Platform OS Clipboard Adapters
// ---------------------------------------------------------------------------

describe("Cross-platform OS clipboard adapters", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const WEBP = Buffer.from("RIFF....WEBPVP8 ");

  it("hasCommand uses path.delimiter for POSIX (:) and Windows (; + PATHEXT)", () => {
    const posixFiles = new Set(["/usr/local/bin/xclip", "/usr/bin/wl-paste"]);
    assert.equal(
      hasCommand("xclip", {
        pathEnv: "/bin:/usr/local/bin:/usr/bin",
        delimiter: ":",
        platform: "linux",
        isFile: (p) => posixFiles.has(p),
      }),
      true,
    );
    assert.equal(
      hasCommand("missing", {
        pathEnv: "/bin:/usr/local/bin",
        delimiter: ":",
        platform: "linux",
        isFile: (p) => posixFiles.has(p),
      }),
      false,
    );

    const winFiles = new Set([path.join("C:\\Windows\\System32\\WindowsPowerShell\\v1.0", "powershell.exe")]);
    assert.equal(
      hasCommand("powershell", {
        pathEnv: "C:\\Tools;C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
        delimiter: ";",
        platform: "win32",
        pathext: ".EXE;.CMD;.BAT",
        isFile: (p) => winFiles.has(p),
      }),
      true,
    );
  });

  it("Linux X11 adapter queries TARGETS (not targetsa) and reads/writes text and images", () => {
    const calls: Array<{ cmd: string; args: readonly string[]; shell?: unknown; timeout?: number; input?: unknown }> = [];
    let storedText = "x11-initial";
    let storedImg: Buffer = PNG;

    const mockSpawn: ClipboardSpawnFn = (cmd, args, opts) => {
      calls.push({ cmd, args, shell: opts?.shell, timeout: opts?.timeout, input: opts?.input });
      if (cmd === "xclip" && args.includes("-out") && !args.includes("-t")) {
        return { status: 0, stdout: storedText, stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "xclip" && args.includes("-in")) {
        storedText = String(opts?.input ?? "");
        return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "xclip" && args.includes("TARGETS")) {
        return { status: 0, stdout: "TIMESTAMP\nTARGETS\nimage/png\n", stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "xclip" && args.includes("image/png") && args.includes("-o")) {
        return { status: 0, stdout: storedImg, stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "xclip" && args.includes("-i")) {
        storedImg = Buffer.from(opts?.input as Buffer);
        return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
      }
      return { status: 1, stdout: "", stderr: "", pid: 1, output: [], signal: null };
    };

    const clip = new Clipboard({
      platform: "linux",
      hasCommand: (c) => c === "xclip",
      spawnSync: mockSpawn,
      timeoutMs: 2500,
    });

    assert.equal(clip.readText(), "x11-initial");
    assert.equal(clip.writeText("x11-updated"), true);
    assert.equal(clip.readText(), "x11-updated");

    const img = clip.readImage();
    assert.ok(img);
    assert.equal(img.mime, "image/png");
    assert.deepEqual(img.data, PNG);

    const targetsCall = calls.find((c) => c.cmd === "xclip" && c.args.includes("-t") && c.args.includes("-out"));
    assert.ok(targetsCall, "expected xclip TARGETS query");
    assert.ok(targetsCall.args.includes("TARGETS"), "must pass TARGETS, not targetsa");
    assert.equal(targetsCall.args.includes("targetsa"), false);
    assert.ok(calls.every((c) => c.shell === false && c.timeout === 2500));

    assert.equal(clip.writeImage("image/webp", WEBP).ok, true);
    assert.ok(calls.some((c) => c.cmd === "xclip" && c.args.includes("image/webp") && c.args.includes("-i")));
  });

  it("Linux Wayland adapter uses wl-paste --list-types and wl-copy --type", () => {
    const calls: Array<{ cmd: string; args: readonly string[]; shell?: unknown; timeout?: number }> = [];
    const mockSpawn: ClipboardSpawnFn = (cmd, args, opts) => {
      calls.push({ cmd, args, shell: opts?.shell, timeout: opts?.timeout });
      if (cmd === "wl-paste" && args.includes("--list-types")) {
        return { status: 0, stdout: "text/plain\nimage/webp\n", stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "wl-paste" && args.includes("--type") && args.includes("image/webp")) {
        return { status: 0, stdout: WEBP, stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "wl-paste") {
        return { status: 0, stdout: "wayland-text", stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "wl-copy") {
        return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
      }
      return { status: 1, stdout: "", stderr: "", pid: 1, output: [], signal: null };
    };

    const clip = new Clipboard({
      platform: "linux",
      hasCommand: (c) => c === "wl-paste" || c === "wl-copy",
      spawnSync: mockSpawn,
    });

    assert.equal(clip.readText(), "wayland-text");
    const img = clip.readImage();
    assert.ok(img);
    assert.equal(img.mime, "image/webp");
    assert.deepEqual(img.data, WEBP);
    assert.ok(calls.some((c) => c.cmd === "wl-paste" && c.args.includes("--list-types")));
    assert.equal(clip.writeImage("image/png", PNG).ok, true);
    assert.ok(calls.some((c) => c.cmd === "wl-copy" && c.args.includes("--type") && c.args.includes("image/png")));
    assert.ok(calls.every((c) => c.shell === false && typeof c.timeout === "number" && c.timeout > 0));
  });

  it("Windows adapter uses powershell with stdin piping (no shell interpolation) and strict timeouts", () => {
    const calls: Array<{ cmd: string; args: readonly string[]; shell?: unknown; timeout?: number; input?: unknown }> = [];
    let winText = "win-hello";
    let winImgB64 = PNG.toString("base64");

    const mockSpawn: ClipboardSpawnFn = (cmd, args, opts) => {
      calls.push({ cmd, args, shell: opts?.shell, timeout: opts?.timeout, input: opts?.input });
      const script = args[args.length - 1] ?? "";
      if (cmd === "powershell" && script.includes("Get-Clipboard")) {
        return { status: 0, stdout: winText, stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "powershell" && script.includes("Set-Clipboard")) {
        winText = String(opts?.input ?? "");
        return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "powershell" && script.includes("GetImage")) {
        return { status: 0, stdout: winImgB64, stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "powershell" && script.includes("SetImage")) {
        winImgB64 = String(opts?.input ?? "");
        return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
      }
      return { status: 1, stdout: "", stderr: "", pid: 1, output: [], signal: null };
    };

    const clip = new Clipboard({
      platform: "win32",
      hasCommand: (c) => c === "powershell",
      spawnSync: mockSpawn,
      timeoutMs: 3000,
    });

    assert.equal(clip.readText(), "win-hello");
    const dangerous = 'hello "; calc.exe; $(whoami)';
    assert.equal(clip.writeText(dangerous), true);
    assert.equal(clip.readText(), dangerous);
    // Ensure untrusted text was piped via stdin and NEVER interpolated into PowerShell args.
    assert.ok(calls.every((c) => !c.args.join(" ").includes("calc.exe")));
    assert.ok(calls.every((c) => c.shell === false && c.timeout === 3000));

    const img = clip.readImage();
    assert.ok(img);
    assert.equal(img.mime, "image/png");
    assert.deepEqual(img.data, PNG);

    const nextPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
    assert.equal(clip.writeImage("image/png", nextPng).ok, true);
    assert.equal(winImgB64, nextPng.toString("base64"));
  });

  it("macOS adapter uses pbpaste/pbcopy for text and osascript for images without shell interpolation", () => {
    const calls: Array<{ cmd: string; args: readonly string[]; shell?: unknown; timeout?: number; input?: unknown }> = [];
    let macText = "mac-hello";
    let macImgOut = `image/jpeg\n${PNG.toString("base64")}`;

    const mockSpawn: ClipboardSpawnFn = (cmd, args, opts) => {
      calls.push({ cmd, args, shell: opts?.shell, timeout: opts?.timeout, input: opts?.input });
      if (cmd === "pbpaste") {
        return { status: 0, stdout: macText, stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "pbcopy") {
        macText = String(opts?.input ?? "");
        return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
      }
      if (cmd === "osascript") {
        const script = args[args.length - 1] ?? "";
        if (script.includes("setDataForType")) {
          const b64 = String(opts?.input ?? "");
          macImgOut = `image/png\n${b64}`;
          return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
        }
        return { status: 0, stdout: macImgOut, stderr: "", pid: 1, output: [], signal: null };
      }
      return { status: 1, stdout: "", stderr: "", pid: 1, output: [], signal: null };
    };

    const clip = new Clipboard({
      platform: "darwin",
      hasCommand: (c) => c === "pbpaste" || c === "pbcopy" || c === "osascript",
      spawnSync: mockSpawn,
      timeoutMs: 3000,
    });

    assert.equal(clip.readText(), "mac-hello");
    assert.equal(clip.writeText("mac-updated $(rm -rf /)"), true);
    assert.equal(clip.readText(), "mac-updated $(rm -rf /)");
    assert.ok(calls.every((c) => !c.args.join(" ").includes("rm -rf")));
    assert.ok(calls.every((c) => c.shell === false && c.timeout === 3000));

    const img = clip.readImage();
    assert.ok(img);
    assert.equal(img.mime, "image/jpeg");
    assert.deepEqual(img.data, PNG);

    assert.equal(clip.writeImage("image/png", WEBP).ok, true);
    const updated = clip.readImage();
    assert.equal(updated?.mime, "image/png");
    assert.deepEqual(updated?.data, WEBP);
  });

  it("falls back to in-memory storage when no OS clipboard tool is available", () => {
    const clip = new Clipboard({ platform: "win32", hasCommand: () => false });
    assert.equal(clip.readText(), null);
    assert.equal(clip.writeText("headless"), true);
    assert.equal(clip.readText(), "headless");
    assert.equal(clip.writeImage("image/png", PNG).ok, true);
    assert.deepEqual(clip.readImage()?.data, PNG);
  });
});

// ---------------------------------------------------------------------------
// 3. Parallel File Transfer (`file.ole_drop` + `file.parallel.*`) End-to-End
// ---------------------------------------------------------------------------

describe("Parallel file transfer end-to-end with resume", () => {
  it("completes file.ole_drop -> file.parallel.init -> file.parallel.chunk -> file.parallel.ack -> atomic rename", async () => {
    const tmp = makeTempDir("yoyo-parallel-e2e-");
    try {
      const wireLog: AnyObj[] = [];
      const toasts: AnyObj[] = [];
      let controller: AnyObj;

      const agent = makeAgentHarness({
        root: tmp,
        chunkSize: 1024,
        onAgentSend: (msg) => {
          wireLog.push({ dir: "agent->ctrl", ...msg });
          controller.handleRemoteMessage(msg);
        },
      });

      controller = new CanvasDropAndRichPasteV11({
        roomId: "room-e2e",
        screenId: "s1",
        chunkSize: 1024,
        parallelism: 4,
        waitForInitAck: true,
        onProgress: (t: AnyObj) => toasts.push(t),
        send: (msg: AnyObj) => {
          wireLog.push({ dir: "ctrl->agent", ...msg });
          agent.dispatch(msg);
        },
      });

      const content = Buffer.alloc(1024 * 5 + 321);
      for (let i = 0; i < content.length; i++) content[i] = (i * 17 + 3) & 0xff;
      const file = fakeFile("report.bin", content, "application/octet-stream");

      const dropRes = await controller.handleDrop({
        clientX: 400,
        clientY: 300,
        preventDefault() {},
        dataTransfer: { files: [file] },
      });
      assert.equal(dropRes.ok, true);
      assert.equal(dropRes.files.length, 1);
      assert.equal(dropRes.files[0].ok, true);

      // 1. file.ole_drop conforms to V11FileOleDropMsg schema (`files` array + `transferId`).
      const oleDrop = wireLog.find((m) => m.type === "file.ole_drop");
      assert.ok(oleDrop);
      assert.equal(isV11FileOleDropMsg(oleDrop), true);
      assert.equal(oleDrop.files.length, 1);
      assert.equal(oleDrop.files[0].name, "report.bin");
      assert.equal(oleDrop.files[0].size, content.length);
      assert.ok(typeof oleDrop.transferId === "string" && oleDrop.transferId.length > 0);

      // 2. file.parallel.init and file.parallel.chunk conform to v11 protocol validators.
      const initMsg = wireLog.find((m) => m.type === "file.parallel.init");
      assert.ok(initMsg && isV11FileParallelInitMsg(initMsg));
      const chunkMsgs = wireLog.filter((m) => m.type === "file.parallel.chunk");
      assert.equal(chunkMsgs.length, 6);
      assert.ok(chunkMsgs.every((c) => isV11FileParallelChunkMsg(c) && typeof c.sha256 === "string" && c.sha256.length === 64));

      // 3. All file.parallel.ack replies pass protocol validator (including index: -1 init & complete).
      const acks = wireLog.filter((m) => m.type === "file.parallel.ack");
      assert.ok(acks.length >= 8); // 1 init + 6 chunks + 1 complete
      assert.ok(acks.every((a) => isV11FileParallelAckMsg(a) && isV11ControlMessage(a)));

      // 4. Verified progress toasts reflect agent acknowledgments and end with done: true.
      const verifiedToasts = toasts.filter((t) => t.type === "transfer.progress" && t.verified === true);
      assert.ok(verifiedToasts.length >= 7);
      const finalToast = verifiedToasts[verifiedToasts.length - 1];
      assert.equal(finalToast.done, true);
      assert.equal(finalToast.percent, 1);
      assert.equal(finalToast.sha256, sha256(content));

      // 5. File is atomically renamed from .yoyopart onto final destPath and is byte-exact.
      const finalPath = path.join(tmp, "report.bin");
      assert.equal(fs.existsSync(finalPath), true);
      assert.equal(fs.existsSync(`${finalPath}.yoyopart`), false);
      assert.equal(fs.existsSync(`${finalPath}.yoyopart.json`), false);
      assert.deepEqual(fs.readFileSync(finalPath), content);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resumes interrupted transfer from missingChunks without re-uploading completed chunks", async () => {
    const tmp = makeTempDir("yoyo-parallel-resume-");
    try {
      const content = Buffer.alloc(1024 * 6);
      for (let i = 0; i < content.length; i++) content[i] = (i * 13 + 5) & 0xff;
      const file = fakeFile("video.dat", content);

      // Phase 1: Drop connection after chunks 0, 1, 2 are received on the agent.
      const agent = makeAgentHarness({
        root: tmp,
        chunkSize: 1024,
        onAgentSend: () => {},
      });
      agent.dispatch({
        v: 1,
        type: "file.parallel.init",
        roomId: "room-e2e",
        transferId: "xfer-resume-1",
        fileName: "video.dat",
        sizeBytes: content.length,
        chunkSize: 1024,
        parallelism: 4,
      });
      for (const idx of [0, 1, 2]) {
        const slice = content.subarray(idx * 1024, (idx + 1) * 1024);
        agent.dispatch({
          v: 1,
          type: "file.parallel.chunk",
          roomId: "room-e2e",
          transferId: "xfer-resume-1",
          index: idx,
          offset: idx * 1024,
          dataB64: slice.toString("base64"),
          sha256: sha256(slice),
        });
      }
      // Simulate mid-transfer disconnect (keeps .yoyopart + .yoyopart.json sidecar).
      const dropped = agent.parallelXfer.dropConnection("xfer-resume-1");
      assert.equal(dropped.ok, true);
      assert.deepEqual(dropped.missingChunks, [3, 4, 5]);

      // Phase 2: Re-initiate upload via CanvasDropAndRichPasteV11 with waitForInitAck: true.
      const resumedSentChunks: number[] = [];
      let controller: AnyObj;
      const agent2 = makeAgentHarness({
        root: tmp,
        chunkSize: 1024,
        onAgentSend: (msg) => {
          controller.handleRemoteMessage(msg);
        },
      });
      controller = new CanvasDropAndRichPasteV11({
        roomId: "room-e2e",
        chunkSize: 1024,
        parallelism: 2,
        waitForInitAck: true,
        send: (msg: AnyObj) => {
          if (msg.type === "file.parallel.chunk") resumedSentChunks.push(msg.index);
          agent2.dispatch(msg);
        },
      });

      const res = await controller.uploadFile(file, { targetX: 0.5, targetY: 0.5 }, 0, {
        transferId: "xfer-resume-2",
        sha256: sha256(content),
      });
      assert.equal(res.ok, true);
      assert.equal(res.resumed, true);
      // ONLY missing chunks [3, 4, 5] were uploaded; [0, 1, 2] were NOT re-uploaded!
      assert.deepEqual(resumedSentChunks.sort((a, b) => a - b), [3, 4, 5]);

      const finalPath = path.join(tmp, "video.dat");
      assert.equal(fs.existsSync(finalPath), true);
      assert.deepEqual(fs.readFileSync(finalPath), content);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles file.parallel.resume reply by retrying only missingChunks", async () => {
    const tmp = makeTempDir("yoyo-parallel-resume-msg-");
    try {
      const content = Buffer.alloc(1024 * 4);
      for (let i = 0; i < content.length; i++) content[i] = (i * 7 + 1) & 0xff;
      const file = fakeFile("archive.tar", content);

      const sentIndices: number[] = [];
      let dropChunk2Once = true;
      let controller: AnyObj;

      const agent = makeAgentHarness({
        root: tmp,
        chunkSize: 1024,
        onAgentSend: (msg) => {
          controller.handleRemoteMessage(msg);
        },
      });

      controller = new CanvasDropAndRichPasteV11({
        roomId: "room-e2e",
        chunkSize: 1024,
        parallelism: 4,
        waitForInitAck: true,
        send: (msg: AnyObj) => {
          if (msg.type === "file.parallel.chunk") {
            if (msg.index === 2 && dropChunk2Once) {
              dropChunk2Once = false;
              return; // simulate packet loss of chunk 2
            }
            sentIndices.push(msg.index);
          }
          agent.dispatch(msg);
        },
      });

      const res = await controller.uploadFile(file, { targetX: 0.1, targetY: 0.2 }, 0, {
        transferId: "xfer-loss-1",
      });
      assert.equal(res.ok, true);
      assert.deepEqual(sentIndices.sort((a, b) => a - b), [0, 1, 3]);
      assert.equal(fs.existsSync(path.join(tmp, "archive.tar")), false);

      // Now request resume -> agent replies with file.parallel.resume { missingChunks: [2] }
      // -> controller retries ONLY chunk 2 -> transfer completes atomically!
      sentIndices.length = 0;
      controller.requestParallelResume("xfer-loss-1");
      await new Promise((r) => setTimeout(r, 30));

      assert.deepEqual(sentIndices, [2]);
      assert.equal(controller.resumesHandled, 1);
      assert.deepEqual(fs.readFileSync(path.join(tmp, "archive.tar")), content);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves ParallelChunkedTransferEngine path-traversal jail", () => {
    const tmp = makeTempDir("yoyo-parallel-jail-");
    try {
      const replies: AnyObj[] = [];
      const agent = makeAgentHarness({
        root: tmp,
        onAgentSend: (msg) => replies.push(msg),
      });
      agent.dispatch({
        v: 1,
        type: "file.parallel.init",
        roomId: "room-e2e",
        transferId: "xfer-evil",
        fileName: "../../etc/passwd",
        sizeBytes: 16,
        chunkSize: 1024,
      });
      const ack = replies.find((m) => m.type === "file.parallel.ack" && m.transferId === "xfer-evil");
      assert.ok(ack);
      assert.equal(ack.ok, false);
      assert.ok(typeof ack.error === "string" && ack.error.length > 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
