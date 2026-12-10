import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import * as P from "../packages/protocol/src/index.ts";

const ROOM = "room-v8-1";

describe("YRP v8 binary frame codecs", () => {
  it("registers frozen v8 FrameType values 9..13", () => {
    assert.equal(P.FrameType.VIDEO_H265, 9);
    assert.equal(P.FrameType.VIDEO_AV1, 10);
    assert.equal(P.FrameType.CURSOR_SHAPE, 11);
    assert.equal(P.FrameType.MEDIA_FEEDBACK, 12);
    assert.equal(P.FrameType.AUDIO_MIC_OPUS, 13);
    // v1..v7 values stay byte-identical.
    assert.equal(P.FrameType.VIDEO_RGBA, 1);
    assert.equal(P.FrameType.VIDEO_TILE_DIFF, 2);
    assert.equal(P.FrameType.VIDEO_JPEG, 3);
    assert.equal(P.FrameType.VIDEO_H264, 4);
    assert.equal(P.FrameType.AUDIO_OPUS, 5);
    assert.equal(P.FrameType.FILE_CHUNK, 6);
    assert.equal(P.FrameType.E2EE_WRAPPED, 7);
    assert.equal(P.FrameType.TUNNEL_DATA, 8);
    assert.equal(P.CursorFormat.RGBA, 0);
    assert.equal(P.CursorFormat.DEFLATE_RGBA, 1);
    assert.equal(P.CursorFormat.HIDDEN, 2);
    assert.equal(P.CursorFormat.SYSTEM, 3);
    assert.equal(P.MediaFeedbackKind.NACK, 1);
    assert.equal(P.MediaFeedbackKind.PLI, 2);
    assert.equal(P.MediaFeedbackKind.FIR, 3);
    assert.equal(P.MediaFeedbackKind.FEC_REPAIR, 4);
  });

  it("round-trips H265 frames and rejects empty NAL units", () => {
    const nal = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01]);
    const buf = P.encodeH265Frame({
      seq: 42, timestampMs: 1234, roomId: ROOM, width: 1920, height: 1080, nalUnit: nal, keyframe: true, lowLatency: true,
    });
    const dec = P.decodeMediaFrame(buf);
    assert.ok(dec);
    assert.equal(dec.type, P.FrameType.VIDEO_H265);
    assert.equal(dec.width, 1920);
    assert.equal(dec.height, 1080);
    assert.equal(dec.flags & P.FrameFlags.KEYFRAME, P.FrameFlags.KEYFRAME);
    assert.equal(dec.flags & P.FrameFlags.LOW_LATENCY, P.FrameFlags.LOW_LATENCY);
    const h = P.decodeH265Frame(dec);
    assert.ok(h);
    assert.equal(h.width, 1920);
    assert.deepEqual([...h.nalUnit], [...nal]);
    assert.throws(() =>
      P.encodeH265Frame({ seq: 1, timestampMs: 0, roomId: ROOM, width: 0, height: 0, nalUnit: new Uint8Array(0) }),
    );
    // Wrong frame type decodes to null.
    const av1 = P.decodeMediaFrame(P.encodeAv1Frame({ seq: 1, timestampMs: 0, roomId: ROOM, width: 2, height: 2, obu: new Uint8Array([1]) }));
    assert.ok(av1);
    assert.equal(P.decodeH265Frame(av1), null);
  });

  it("round-trips AV1 frames and rejects empty OBU", () => {
    const obu = new Uint8Array([0x12, 0x00, 0x00, 0x00, 0x08, 0xde, 0xad, 0xbe, 0xef]);
    const buf = P.encodeAv1Frame({ seq: 7, timestampMs: 99, roomId: ROOM, width: 1280, height: 720, obu });
    const dec = P.decodeAv1Frame(P.decodeMediaFrame(buf)!);
    assert.ok(dec);
    assert.equal(dec.width, 1280);
    assert.equal(dec.height, 720);
    assert.deepEqual([...dec.obu], [...obu]);
    assert.throws(() =>
      P.encodeAv1Frame({ seq: 1, timestampMs: 0, roomId: ROOM, width: 0, height: 0, obu: new Uint8Array(0) }),
    );
  });

  it("round-trips CURSOR_SHAPE RGBA/deflate/hidden/system and validates bounds", () => {
    const rgba = new Uint8Array(4 * 3 * 4);
    for (let i = 0; i < rgba.length; i++) rgba[i] = i % 251;
    const base = { seq: 5, timestampMs: 100, roomId: ROOM, cursorW: 4, cursorH: 3, shapeId: 77, hotX: 1, hotY: 2 };
    const buf = P.encodeCursorShapeFrame({ ...base, format: P.CursorFormat.RGBA, pixels: rgba });
    const dec = P.decodeCursorShapeFrame(P.decodeMediaFrame(buf)!);
    assert.ok(dec);
    assert.equal(dec.width, 4);
    assert.equal(dec.height, 3);
    assert.equal(dec.shapeId, 77);
    assert.equal(dec.hotX, 1);
    assert.equal(dec.hotY, 2);
    assert.equal(dec.format, 0);
    assert.deepEqual([...dec.data], [...rgba]);

    const deflated = deflateRawSync(rgba, { level: 6 });
    const buf2 = P.encodeCursorShapeFrame({ ...base, shapeId: 78, format: P.CursorFormat.DEFLATE_RGBA, pixels: deflated });
    const dec2 = P.decodeCursorShapeFrame(P.decodeMediaFrame(buf2)!);
    assert.ok(dec2);
    assert.equal(dec2.format, 1);
    assert.deepEqual([...dec2.data], [...deflated]);

    const hidden = P.decodeCursorShapeFrame(
      P.decodeMediaFrame(P.encodeCursorShapeFrame({ ...base, format: P.CursorFormat.HIDDEN }))!,
    );
    assert.ok(hidden);
    assert.equal(hidden.format, 2);
    assert.equal(hidden.data.length, 0);

    const sys = P.decodeCursorShapeFrame(
      P.decodeMediaFrame(P.encodeCursorShapeFrame({ ...base, shapeId: 0, format: P.CursorFormat.SYSTEM, systemCursorId: 9 }))!,
    );
    assert.ok(sys);
    assert.equal(sys.format, 3);
    assert.equal(sys.systemCursorId, 9);

    // Encode-side bounds.
    assert.throws(() => P.encodeCursorShapeFrame({ ...base, format: P.CursorFormat.RGBA, pixels: new Uint8Array(3) }));
    assert.throws(() => P.encodeCursorShapeFrame({ ...base, format: P.CursorFormat.HIDDEN, pixels: rgba }));
    assert.throws(() => P.encodeCursorShapeFrame({ ...base, format: 9, pixels: rgba }));
    assert.throws(() => P.encodeCursorShapeFrame({ ...base, hotX: 70_000, format: P.CursorFormat.RGBA, pixels: rgba }));
    assert.throws(() => P.encodeCursorShapeFrame({ ...base, cursorW: 0, format: P.CursorFormat.RGBA, pixels: new Uint8Array(0) }));

    // Decode-side malformed: truncated prefix, bad format, short RGBA, junk deflate, trailing bytes.
    const header = P.decodeMediaFrame(buf)!;
    assert.equal(P.decodeCursorShapeFrame({ ...header, payload: header.payload.subarray(0, 5) }), null);
    const badFmt = Buffer.from(header.payload);
    badFmt[8] = 7;
    assert.equal(P.decodeCursorShapeFrame({ ...header, payload: badFmt }), null);
    assert.equal(P.decodeCursorShapeFrame({ ...header, payload: header.payload.subarray(0, header.payload.length - 1) }), null);
    const badDeflate = P.decodeMediaFrame(P.encodeCursorShapeFrame({ ...base, format: P.CursorFormat.DEFLATE_RGBA, pixels: deflated }))!;
    const junk = Buffer.from(badDeflate.payload);
    junk.fill(0xff, 10);
    assert.equal(P.decodeCursorShapeFrame({ ...badDeflate, payload: junk }), null);
    const hiddenFrame = P.decodeMediaFrame(P.encodeCursorShapeFrame({ ...base, format: P.CursorFormat.HIDDEN }))!;
    const withTail = Buffer.concat([Buffer.from(hiddenFrame.payload), Buffer.from([1, 2])]);
    assert.equal(P.decodeCursorShapeFrame({ ...hiddenFrame, payload: withTail }), null);
    // Non-cursor frames decode to null.
    assert.equal(P.decodeCursorShapeFrame(P.decodeMediaFrame(P.encodeH265Frame({ seq: 1, timestampMs: 0, roomId: ROOM, width: 1, height: 1, nalUnit: new Uint8Array([1]) }))!), null);
  });

  it("round-trips MEDIA_FEEDBACK NACK/PLI/FIR/FEC_REPAIR and validates bounds", () => {
    const nack = P.decodeMediaFeedbackFrame(
      P.decodeMediaFrame(P.encodeMediaFeedbackFrame({ seq: 1, timestampMs: 10, roomId: ROOM, kind: P.MediaFeedbackKind.NACK, seqs: [1001, 1002, 4294967295] }))!,
    );
    assert.ok(nack);
    assert.equal(nack.kind, 1);
    assert.deepEqual(nack.seqs, [1001, 1002, 4294967295]);

    const pli = P.decodeMediaFeedbackFrame(
      P.decodeMediaFrame(P.encodeMediaFeedbackFrame({ seq: 2, timestampMs: 11, roomId: ROOM, kind: P.MediaFeedbackKind.PLI, extra: 555 }))!,
    );
    assert.ok(pli);
    assert.equal(pli.kind, 2);
    assert.equal(pli.extra, 555);

    const fir = P.decodeMediaFeedbackFrame(
      P.decodeMediaFrame(P.encodeMediaFeedbackFrame({ seq: 3, timestampMs: 12, roomId: ROOM, kind: P.MediaFeedbackKind.FIR }))!,
    );
    assert.ok(fir);
    assert.equal(fir.kind, 3);
    assert.equal(fir.extra, 0);

    const parity = new Uint8Array([9, 8, 7, 6, 5]);
    const fec = P.decodeMediaFeedbackFrame(
      P.decodeMediaFrame(P.encodeMediaFeedbackFrame({ seq: 4, timestampMs: 13, roomId: ROOM, kind: P.MediaFeedbackKind.FEC_REPAIR, baseSeq: 2000, groupSize: 16, repairIdx: 2, parity }))!,
    );
    assert.ok(fec);
    assert.equal(fec.kind, 4);
    assert.equal(fec.baseSeq, 2000);
    assert.equal(fec.groupSize, 16);
    assert.equal(fec.repairIdx, 2);
    assert.deepEqual([...fec.parity!], [...parity]);

    const h = P.decodeMediaFrame(P.encodeMediaFeedbackFrame({ seq: 9, timestampMs: 0, roomId: ROOM, kind: P.MediaFeedbackKind.PLI }));
    assert.ok(h);
    assert.equal(h.type, P.FrameType.MEDIA_FEEDBACK);
    assert.equal(h.width, 2); // header width = subType
    assert.equal(h.payloadLen, 0);

    // Encode-side bounds.
    assert.throws(() => P.encodeMediaFeedbackFrame({ seq: 1, timestampMs: 0, roomId: ROOM, kind: P.MediaFeedbackKind.NACK, seqs: [] }));
    assert.throws(() => P.encodeMediaFeedbackFrame({ seq: 1, timestampMs: 0, roomId: ROOM, kind: P.MediaFeedbackKind.NACK, seqs: new Array(1025).fill(1) }));
    assert.throws(() => P.encodeMediaFeedbackFrame({ seq: 1, timestampMs: 0, roomId: ROOM, kind: 99 }));
    assert.throws(() => P.encodeMediaFeedbackFrame({ seq: 1, timestampMs: 0, roomId: ROOM, kind: P.MediaFeedbackKind.FEC_REPAIR, baseSeq: 1, groupSize: 0, repairIdx: 0, parity }));
    assert.throws(() => P.encodeMediaFeedbackFrame({ seq: 1, timestampMs: 0, roomId: ROOM, kind: P.MediaFeedbackKind.FEC_REPAIR, baseSeq: 1, groupSize: 4, repairIdx: 0, parity: new Uint8Array(0) }));

    // Decode-side malformed.
    const nackFrame = P.decodeMediaFrame(P.encodeMediaFeedbackFrame({ seq: 1, timestampMs: 0, roomId: ROOM, kind: P.MediaFeedbackKind.NACK, seqs: [1, 2] }))!;
    assert.equal(P.decodeMediaFeedbackFrame({ ...nackFrame, payload: nackFrame.payload.subarray(0, nackFrame.payload.length - 2) }), null);
    assert.equal(P.decodeMediaFeedbackFrame({ ...nackFrame, width: 77 }), null); // unknown kind
    const pliFrame = P.decodeMediaFrame(P.encodeMediaFeedbackFrame({ seq: 1, timestampMs: 0, roomId: ROOM, kind: P.MediaFeedbackKind.PLI }))!;
    assert.equal(P.decodeMediaFeedbackFrame({ ...pliFrame, payload: new Uint8Array([1]) }), null);
    const fecFrame = P.decodeMediaFrame(P.encodeMediaFeedbackFrame({ seq: 1, timestampMs: 0, roomId: ROOM, kind: P.MediaFeedbackKind.FEC_REPAIR, baseSeq: 1, groupSize: 4, repairIdx: 0, parity }))!;
    assert.equal(P.decodeMediaFeedbackFrame({ ...fecFrame, payload: fecFrame.payload.subarray(0, 8) }), null);
  });

  it("round-trips AUDIO_MIC_OPUS and validates channels/rate/packet", () => {
    const packet = new Uint8Array([0xf8, 0xff, 0xfe, 1, 2, 3]);
    const buf = P.encodeMicOpusFrame({ seq: 11, timestampMs: 200, roomId: ROOM, channels: 2, sampleRateHz: 48000, opusPacket: packet });
    const dec = P.decodeMediaFrame(buf)!;
    assert.equal(dec.type, P.FrameType.AUDIO_MIC_OPUS);
    assert.equal(dec.width, 2);
    assert.equal(dec.height, 48000);
    const mic = P.decodeMicOpusFrame(dec);
    assert.ok(mic);
    assert.equal(mic.channels, 2);
    assert.equal(mic.sampleRateHz, 48000);
    assert.deepEqual([...mic.opusPacket], [...packet]);

    assert.throws(() => P.encodeMicOpusFrame({ seq: 1, timestampMs: 0, roomId: ROOM, channels: 0, sampleRateHz: 48000, opusPacket: packet }));
    assert.throws(() => P.encodeMicOpusFrame({ seq: 1, timestampMs: 0, roomId: ROOM, channels: 9, sampleRateHz: 48000, opusPacket: packet }));
    assert.throws(() => P.encodeMicOpusFrame({ seq: 1, timestampMs: 0, roomId: ROOM, channels: 1, sampleRateHz: 44100, opusPacket: packet }));
    assert.throws(() => P.encodeMicOpusFrame({ seq: 1, timestampMs: 0, roomId: ROOM, channels: 1, sampleRateHz: 48000, opusPacket: new Uint8Array(0) }));
    assert.equal(P.decodeMicOpusFrame(P.decodeMediaFrame(P.encodeAudioOpusFrame({ seq: 1, timestampMs: 0, roomId: ROOM, channels: 1, sampleRateHz: 48000, opusPacket: packet }))!), null);
  });
});

describe("YRP v8 control-plane types & runtime validators", () => {
  it("registers all 46 v8 message types in V8_VALIDATORS", () => {
    assert.equal(P.V8_MESSAGE_TYPES.length, 46);
    for (const t of P.V8_MESSAGE_TYPES) {
      assert.equal(P.isV8MessageType(t), true, `expected ${t} to be a v8 type`);
      assert.equal(typeof P.V8_VALIDATORS[t], "function", `missing validator for ${t}`);
    }
    assert.equal(P.isV8MessageType("assist.info2"), false);
    assert.equal(P.isV8MessageType(""), false);
    assert.equal(P.isV8MessageType(null), false);
    assert.equal(P.isV8MessageType(undefined), false);
    assert.equal(P.V8_ASSIST_MODES.length, 3);
    assert.equal(P.V8_FS_CONFLICT_POLICIES.length, 4);
    assert.equal(P.V8_MOUSE_MODES.length, 4);
    assert.equal(P.V8_VIDEO_CODECS.length, 7);
    assert.equal(P.V8_KEYMAP_ACTION_KINDS.length, 5);
    assert.equal(P.V8_FLEET_JOB_STATUSES.length, 5);
  });

  it("validates guest quick-assist messages", () => {
    const info = {
      v: 1, type: "assist.info", deviceId: "dev-1", deviceCode: "123456789", hostName: "Office PC",
      platform: "linux", pinMode: "temporary", controlMode: "control", confirmTimeoutSec: 30,
    };
    assert.equal(P.isAssistInfoMsg(info), true);
    assert.equal(P.isV8ControlMessage(info), true);
    assert.equal(P.isAssistInfoMsg({ ...info, deviceCode: "12345678" }), false); // 8 digits
    assert.equal(P.isAssistInfoMsg({ ...info, deviceCode: "12345678a" }), false);
    assert.equal(P.isAssistInfoMsg({ ...info, pinMode: "forever" }), false);
    assert.equal(P.isAssistInfoMsg({ ...info, confirmTimeoutSec: 300 }), false);
    assert.equal(P.isAssistInfoMsg({ ...info, controlMode: "admin" }), false);

    assert.equal(P.isAssistRefreshMsg({ v: 1, type: "assist.refresh", deviceId: "dev-1", deviceCode: "987654321", pinMode: "custom", controlMode: "view" }), true);
    assert.equal(P.isAssistRefreshMsg({ v: 1, type: "assist.refresh", deviceId: "dev-1", deviceCode: "98765" }), false);

    assert.equal(P.isAssistJoinMsg({ v: 1, type: "assist.join", deviceCode: "123456789", pin: "4821", guestId: "g-1", guestName: "Bob", requestedMode: "control" }), true);
    assert.equal(P.isAssistJoinMsg({ v: 1, type: "assist.join", deviceCode: "123456789", pin: "12", guestId: "g-1", guestName: "Bob" }), false);
    assert.equal(P.isAssistJoinMsg({ v: 1, type: "assist.join", deviceCode: "12345", guestId: "g-1", guestName: "Bob" }), false);

    assert.equal(P.isAssistConfirmMsg({ v: 1, type: "assist.confirm", roomId: ROOM, deviceId: "dev-1", guestId: "g-1", approved: true, mode: "control", countdownSec: 12 }), true);
    assert.equal(P.isAssistConfirmMsg({ v: 1, type: "assist.confirm", roomId: ROOM, deviceId: "dev-1", guestId: "g-1", approved: true, mode: "root" }), false);

    assert.equal(P.isAssistControlModeMsg({ v: 1, type: "assist.control_mode", roomId: ROOM, deviceId: "dev-1", guestId: "g-1", mode: "view", previousMode: "control" }), true);
    assert.equal(P.isAssistControlModeMsg({ v: 1, type: "assist.control_mode", roomId: ROOM, deviceId: "dev-1", guestId: "g-1", mode: "view", previousMode: "full" }), false);

    assert.equal(P.isAssistCancelMsg({ v: 1, type: "assist.cancel", deviceId: "dev-1", guestId: "g-1", reason: "timeout" }), true);
    assert.equal(P.isAssistCancelMsg({ v: 1, type: "assist.cancel", deviceId: "" }), false);
  });

  it("validates file manager and transfer config messages", () => {
    assert.equal(P.isFsListReq({ v: 1, type: "fs.list", roomId: ROOM, path: "/home/user", recursive: false }), true);
    assert.equal(P.isFsListReq({ v: 1, type: "fs.list", roomId: ROOM, path: "" }), false);

    const res = {
      v: 1, type: "fs.list.res", roomId: ROOM, path: "/srv",
      entries: [{ name: "a.txt", path: "/srv/a.txt", isDir: false, size: 120, mtime: 1700000000000 }, { name: "sub", path: "/srv/sub", isDir: true, size: 0 }],
      totalCount: 2,
    };
    assert.equal(P.isFsListRes(res), true);
    assert.equal(P.isFsListRes({ ...res, entries: [{ name: "x", path: "/x", isDir: false, size: -1 }] }), false);
    assert.equal(P.isFsListRes({ ...res, entries: [{ name: "x", path: "/x", isDir: "yes", size: 1 }] }), false);

    assert.equal(P.isFsMkdir({ v: 1, type: "fs.mkdir", roomId: ROOM, path: "/srv/new", recursive: true }), true);
    assert.equal(P.isFsRename({ v: 1, type: "fs.rename", roomId: ROOM, from: "/srv/a", to: "/srv/b" }), true);
    assert.equal(P.isFsRename({ v: 1, type: "fs.rename", roomId: ROOM, from: "/srv/a" }), false);
    assert.equal(P.isFsRemove({ v: 1, type: "fs.remove", roomId: ROOM, path: "/srv/old", recursive: false }), true);
    assert.equal(P.isFsStat({ v: 1, type: "fs.stat", roomId: ROOM, path: "/srv/a.txt" }), true);

    assert.equal(P.isFsOpRes({ v: 1, type: "fs.op.res", roomId: ROOM, op: "stat", ok: true, entry: { name: "a.txt", path: "/srv/a.txt", isDir: false, size: 10 } }), true);
    assert.equal(P.isFsOpRes({ v: 1, type: "fs.op.res", roomId: ROOM, op: "chmod", ok: true }), false);

    const cfg = { v: 1, type: "file.transfer.config", roomId: ROOM, transferId: "tx-1", conflictPolicy: "resume", maxBytesPerSec: 5_000_000, parallelStreams: 8, bitmapAck: true, chunkSize: 65536 };
    assert.equal(P.isFileTransferConfigMsg(cfg), true);
    assert.equal(P.isFileTransferConfigMsg({ ...cfg, conflictPolicy: "merge" }), false);
    assert.equal(P.isFileTransferConfigMsg({ ...cfg, parallelStreams: 64 }), false);
    assert.equal(P.isFileTransferConfigMsg({ ...cfg, chunkSize: 512 }), false);
  });

  it("validates multi-pane terminal mux messages", () => {
    assert.equal(P.isPtyWindowNewMsg({ v: 1, type: "pty.window.new", roomId: ROOM, windowId: "w-1", shell: "/bin/bash", cols: 120, rows: 40, cwd: "/tmp" }), true);
    assert.equal(P.isPtyWindowNewMsg({ v: 1, type: "pty.window.new", roomId: ROOM, windowId: "w-1", cols: 0 }), false);
    assert.equal(P.isPtyWindowCloseMsg({ v: 1, type: "pty.window.close", roomId: ROOM, windowId: "w-1" }), true);

    assert.equal(P.isPtyPaneSplitMsg({ v: 1, type: "pty.pane.split", roomId: ROOM, windowId: "w-1", paneId: "p-1", direction: "vertical", ratio: 0.5 }), true);
    assert.equal(P.isPtyPaneSplitMsg({ v: 1, type: "pty.pane.split", roomId: ROOM, windowId: "w-1", paneId: "p-1", direction: "diagonal" }), false);
    assert.equal(P.isPtyPaneSplitMsg({ v: 1, type: "pty.pane.split", roomId: ROOM, windowId: "w-1", paneId: "p-1", direction: "horizontal", ratio: 0.99 }), false);
    assert.equal(P.isPtyPaneCloseMsg({ v: 1, type: "pty.pane.close", roomId: ROOM, windowId: "w-1", paneId: "p-1" }), true);
    assert.equal(P.isPtyPaneFocusMsg({ v: 1, type: "pty.pane.focus", roomId: ROOM, windowId: "w-1", paneId: "p-2" }), true);

    const layout = {
      v: 1, type: "pty.layout.sync", roomId: ROOM,
      windows: [{ windowId: "w-1", focusedPaneId: "p-1", panes: [{ paneId: "p-1", cols: 80, rows: 24 }, { paneId: "p-2", cols: 80, rows: 24, x: 80 }] }],
    };
    assert.equal(P.isPtyLayoutSyncMsg(layout), true);
    assert.equal(P.isPtyLayoutSyncMsg({ ...layout, windows: [{ windowId: "w-1", panes: [] }] }), false);
    assert.equal(P.isPtyLayoutSyncMsg({ ...layout, windows: [{ windowId: "w-1", panes: [{ paneId: "p-1", cols: 0, rows: 24 }] }] }), false);

    assert.equal(P.isPtyCaptureMsg({ v: 1, type: "pty.capture", roomId: ROOM, windowId: "w-1", paneId: "p-1", format: "ansi", includeScrollback: true }), true);
    assert.equal(P.isPtyCaptureMsg({ v: 1, type: "pty.capture", roomId: ROOM, windowId: "w-1", paneId: "p-1", format: "html" }), false);
  });

  it("validates mouse modes, cursor meta and audio mixer messages", () => {
    assert.equal(P.isInputMouseModeMsg({ v: 1, type: "input.mouse_mode", roomId: ROOM, mode: "smart_mouse", sensitivity: 1.5, lock: true }), true);
    assert.equal(P.isInputMouseModeMsg({ v: 1, type: "input.mouse_mode", roomId: ROOM, mode: "absolute" }), false);
    assert.equal(P.isInputMouseModeMsg({ v: 1, type: "input.mouse_mode", roomId: ROOM, mode: "pad_touch", sensitivity: 9 }), false);

    assert.equal(P.isCursorShapeMetaMsg({ v: 1, type: "cursor.shape.meta", roomId: ROOM, shapeId: 7, format: "deflate-rgba", width: 32, height: 32, hotX: 4, hotY: 2 }), true);
    assert.equal(P.isCursorShapeMetaMsg({ v: 1, type: "cursor.shape.meta", roomId: ROOM, shapeId: 7, format: "svg", width: 32, height: 32, hotX: 4, hotY: 2 }), false);
    assert.equal(P.isCursorShapeMetaMsg({ v: 1, type: "cursor.shape.meta", roomId: ROOM, shapeId: -1, format: "rgba", width: 32, height: 32, hotX: 4, hotY: 2 }), false);

    assert.equal(P.isAudioMicStateMsg({ v: 1, type: "audio.mic.state", roomId: ROOM, enabled: true, muted: false, deviceLabel: "USB Mic", channels: 1, sampleRateHz: 48000 }), true);
    assert.equal(P.isAudioMicStateMsg({ v: 1, type: "audio.mic.state", roomId: ROOM, enabled: true, sampleRateHz: 44100 }), false);
    assert.equal(P.isAudioMicStateMsg({ v: 1, type: "audio.mic.state", roomId: ROOM, enabled: "yes" }), false);

    const mixer = { v: 1, type: "audio.mixer.set", roomId: ROOM, masterGain: 0.8, micGain: 1.2, systemMute: false, micMute: false, aecEnabled: true, vadThreshold: 0.4 };
    assert.equal(P.isAudioMixerSetMsg(mixer), true);
    assert.equal(P.isAudioMixerSetMsg({ ...mixer, masterGain: 3 }), false);
    assert.equal(P.isAudioMixerSetMsg({ ...mixer, vadThreshold: 1.5 }), false);
  });

  it("validates media codec / FEC / NACK / PLI negotiation messages", () => {
    const offer = {
      v: 1, type: "media.codec.offer", roomId: ROOM, prefer: "av1", fec: true,
      codecs: [{ codec: "h264", width: 1920, height: 1080, fps: 60, bitrateKbps: 8000 }, { codec: "av1", profile: "Main" }, { codec: "h265" }],
    };
    assert.equal(P.isMediaCodecOfferMsg(offer), true);
    assert.equal(P.isMediaCodecOfferMsg({ ...offer, prefer: "vp9" }), false); // not in offered list
    assert.equal(P.isMediaCodecOfferMsg({ ...offer, codecs: [] }), false);
    assert.equal(P.isMediaCodecOfferMsg({ ...offer, codecs: [{ codec: "h266" }] }), false);

    assert.equal(P.isMediaCodecAnswerMsg({ v: 1, type: "media.codec.answer", roomId: ROOM, codec: "h265", width: 2560, height: 1440, fps: 120, bitrateKbps: 20000 }), true);
    assert.equal(P.isMediaCodecAnswerMsg({ v: 1, type: "media.codec.answer", roomId: ROOM, codec: "h266" }), false);

    assert.equal(P.isMediaNackMsg({ v: 1, type: "media.nack", roomId: ROOM, seqs: [10, 11, 12] }), true);
    assert.equal(P.isMediaNackMsg({ v: 1, type: "media.nack", roomId: ROOM, seqs: [] }), false);
    assert.equal(P.isMediaNackMsg({ v: 1, type: "media.nack", roomId: ROOM, seqs: [-1] }), false);

    assert.equal(P.isMediaPliMsg({ v: 1, type: "media.pli", roomId: ROOM, seq: 42, reason: "freeze" }), true);
    assert.equal(P.isMediaPliMsg({ v: 1, type: "media.pli", roomId: ROOM, seq: -1 }), false);

    const fecCfg = { v: 1, type: "media.fec.config", roomId: ROOM, enabled: true, groupSize: 16, repairRatio: 0.25, parityBytes: 1024, maxRetransmits: 3 };
    assert.equal(P.isMediaFecConfigMsg(fecCfg), true);
    assert.equal(P.isMediaFecConfigMsg({ ...fecCfg, repairRatio: 1.5 }), false);
    assert.equal(P.isMediaFecConfigMsg({ ...fecCfg, groupSize: 0 }), false);
  });

  it("validates RemoteApp catalog and fleet wall messages", () => {
    assert.equal(P.isAppCatalogQueryMsg({ v: 1, type: "app.catalog.query", deviceId: "dev-1", query: "term" }), true);
    const report = { v: 1, type: "app.catalog.report", deviceId: "dev-1", checkedAt: 1700000000000, apps: [{ appId: "term", name: "Terminal", icon: "i.png", pinned: true, running: false }] };
    assert.equal(P.isAppCatalogReportMsg(report), true);
    assert.equal(P.isAppCatalogReportMsg({ ...report, apps: [{ appId: "", name: "X" }] }), false);
    assert.equal(P.isAppPinMsg({ v: 1, type: "app.pin", deviceId: "dev-1", appId: "term", pinned: true }), true);
    assert.equal(P.isAppPinMsg({ v: 1, type: "app.pin", deviceId: "dev-1", appId: "term", pinned: 1 }), false);
    assert.equal(P.isAppLaunchMsg({ v: 1, type: "app.launch", roomId: ROOM, deviceId: "dev-1", appId: "editor", args: ["--new"], cwd: "/tmp" }), true);
    assert.equal(P.isAppActionMsg({ v: 1, type: "app.action", roomId: ROOM, deviceId: "dev-1", appId: "editor", action: "focus", params: { windowId: "w9" } }), true);
    assert.equal(P.isAppActionMsg({ v: 1, type: "app.action", roomId: ROOM, deviceId: "dev-1", appId: "editor", action: "" }), false);

    assert.equal(
      P.isFleetBroadcastInputMsg({ v: 1, type: "fleet.broadcast.input", fleetId: "f-1", deviceIds: ["dev-1", "dev-2"], input: { kind: "key", data: { key: "Enter" } } }),
      true,
    );
    assert.equal(P.isFleetBroadcastInputMsg({ v: 1, type: "fleet.broadcast.input", fleetId: "f-1", deviceIds: [], input: { kind: "key" } }), false);
    assert.equal(P.isFleetBroadcastInputMsg({ v: 1, type: "fleet.broadcast.input", fleetId: "f-1", deviceIds: ["dev-1"], input: {} }), false);

    assert.equal(P.isFleetJobDispatchMsg({ v: 1, type: "fleet.job.dispatch", fleetId: "f-1", jobId: "j-1", deviceId: "dev-1", jobType: "reboot", payload: { delaySec: 0 }, timeoutMs: 60000 }), true);
    assert.equal(P.isFleetJobStatusMsg({ v: 1, type: "fleet.job.status", fleetId: "f-1", jobId: "j-1", deviceId: "dev-1", status: "running", progressPct: 42, timestamp: 1700000000000 }), true);
    assert.equal(P.isFleetJobStatusMsg({ v: 1, type: "fleet.job.status", fleetId: "f-1", jobId: "j-1", deviceId: "dev-1", status: "done", timestamp: 1700000000000 }), false);
  });

  it("validates keymapping v2 studio messages", () => {
    const sync = {
      v: 1, type: "keymap.profile.sync", roomId: ROOM, profileId: "prof-fps", name: "FPS", version: 3,
      bindings: [
        { source: "KeyW:up", action: { kind: "direction_swipehold", durationMs: 250 } },
        { source: "Wheel:down", action: { kind: "directional_mouse_scroll", delta: -3 } },
        { source: "KeyR", action: { kind: "macro_sequence", steps: [{ action: "key_down", key: "r" }, { action: "key_up", key: "r", delayMs: 40 }] } },
        { source: "Dial", action: { kind: "radial_wheel", wheelSegments: 8, angleDeg: -90 } },
        { source: "KeyE", action: { kind: "single_key", key: "e" } },
      ],
    };
    assert.equal(P.isKeymapProfileSyncMsg(sync), true);
    assert.equal(P.isV8ControlMessage(sync), true);
    assert.equal(P.isKeymapProfileSyncMsg({ ...sync, bindings: [{ source: "KeyE", action: { kind: "teleport" } }] }), false);
    assert.equal(P.isKeymapProfileSyncMsg({ ...sync, bindings: [] }), false);

    assert.equal(P.isKeymapShareCodeMsg({ v: 1, type: "keymap.share.code", roomId: ROOM, code: "KM-8F3K-2Q", profileId: "prof-fps", expiresAt: 1900000000000 }), true);
    assert.equal(P.isKeymapShareCodeMsg({ v: 1, type: "keymap.share.code", roomId: ROOM, code: "", profileId: "prof-fps" }), false);
  });

  it("validates process manager and zero-trust security messages", () => {
    assert.equal(P.isProcListReqMsg({ v: 1, type: "proc.list.req", roomId: ROOM, filter: "node" }), true);
    const procs = { v: 1, type: "proc.list.res", roomId: ROOM, timestamp: 1700000000000, processes: [{ pid: 4242, name: "agy", ppid: 1, cpuPct: 12.5, memMb: 240, user: "seoul" }] };
    assert.equal(P.isProcListResMsg(procs), true);
    assert.equal(P.isProcListResMsg({ ...procs, processes: [{ pid: -1, name: "x" }] }), false);
    assert.equal(P.isProcKillMsg({ v: 1, type: "proc.kill", roomId: ROOM, pid: 4242, signal: "TERM", force: false }), true);
    assert.equal(P.isProcKillMsg({ v: 1, type: "proc.kill", roomId: ROOM, pid: 0 }), false);
    assert.equal(P.isProcKillMsg({ v: 1, type: "proc.kill", roomId: ROOM, pid: 4242, signal: "STOP" }), false);

    const rekey = { v: 1, type: "e2ee.rekey", roomId: ROOM, epoch: 5, saltHex: "00112233445566778899aabbccddeeff", hkdfInfo: "yoyoremote-e2ee-v8" };
    assert.equal(P.isE2eeRekeyMsg(rekey), true);
    assert.equal(P.isE2eeRekeyMsg({ ...rekey, epoch: 0 }), false);
    assert.equal(P.isE2eeRekeyMsg({ ...rekey, saltHex: "zz112233445566778899aabbccddeeff" }), false);
    assert.equal(P.isE2eeRekeyMsg({ ...rekey, saltHex: "0011" }), false);
    assert.equal(P.isE2eeRekeyAckMsg({ v: 1, type: "e2ee.rekey.ack", roomId: ROOM, epoch: 5, ok: true }), true);
    assert.equal(P.isE2eeRekeyAckMsg({ v: 1, type: "e2ee.rekey.ack", roomId: ROOM, epoch: 5, ok: "yes" }), false);

    const wm = { v: 1, type: "security.watermark.config", roomId: ROOM, enabled: true, text: "dev-1 • g-7", opacity: 0.18, density: 0.5, rotateDeg: -30 };
    assert.equal(P.isSecurityWatermarkConfigMsg(wm), true);
    assert.equal(P.isSecurityWatermarkConfigMsg({ ...wm, opacity: 1.5 }), false);
    assert.equal(P.isSecurityWatermarkConfigMsg({ ...wm, rotateDeg: 270 }), false);
    assert.equal(P.isSecurityWatermarkConfigMsg({ ...wm, text: "x".repeat(200) }), false);
  });

  it("rejects wrong version, wrong type and non-objects via validators and dispatch", () => {
    const good = { v: 1, type: "media.pli", roomId: ROOM };
    assert.equal(P.isMediaPliMsg(good), true);
    assert.equal(P.isMediaPliMsg({ ...good, v: 2 }), false);
    assert.equal(P.isMediaPliMsg({ ...good, type: "media.nack" }), false);
    assert.equal(P.isMediaPliMsg(null), false);
    assert.equal(P.isMediaPliMsg("media.pli"), false);
    assert.equal(P.isMediaPliMsg([good]), false);
    assert.equal(P.isV8ControlMessage(null), false);
    assert.equal(P.isV8ControlMessage({ v: 1, type: "nope", roomId: ROOM }), false);
    assert.equal(P.isV8ControlMessage({ v: 2, type: "media.pli", roomId: ROOM }), false);
  });
});
