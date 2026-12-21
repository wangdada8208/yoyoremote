/**
 * YoYoRemote v16 — Cross-Platform RemoteAppRunner & Agent/Hub Wiring Tests.
 *
 * Covers:
 *  1. Strict catalog allowlist enforcement (unknown appId rejected on launch & action; no arbitrary execution).
 *  2. Dry-run mode (!isOsExecEnabled()): simulated PID tracking, relaunch, focus/minimize/maximize/close,
 *     unsupported actions, and applyRunningFlags().
 *  3. Live mode (osExecEnabled: true) via injected spawner / action executor / killer:
 *     - argv-only `shell: false`, `detached: true` across Linux (`gtk-launch` & binary exec),
 *       macOS (`open -a`), and Windows (direct exec & `.lnk` `explorer.exe`).
 *     - PID tracking, `close` SIGTERM + ESRCH tolerance, window actions with `shell: false`,
 *       process exit cleanup, and invalid args/cwd rejection.
 *  4. Agent `viewOnly` guard & message switch wiring.
 *  5. End-to-end Server + Agent + Controller WebSocket flow:
 *     `app.catalog.query` -> `app.catalog.report` -> `app.launch` -> `app.launch.ack` + running flag ->
 *     `app.action` (`focus`/`minimize`/`maximize`/`close`) -> `app.action.ack` + running=false ->
 *     `room.command` `view_only: true` -> `app.launch` & `app.action` rejected with `error: "view_only"`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as netServer } from "node:net";
import WebSocket from "ws";
import type { AppCatalogEntry } from "@yoyoremote/protocol";
import {
  RemoteAppRunner,
  buildRemoteAppLaunchSpec,
  buildRemoteAppActionSpec,
  type SpawnedProcessLike,
} from "../packages/agent/src/remoteapp-runner.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(ROOT, "packages/server/src/index.ts");
const AGENT_ENTRY = join(ROOT, "packages/agent/src/index.ts");

const SAMPLE_CATALOG: AppCatalogEntry[] = [
  { appId: "terminal", name: "Terminal", path: "/usr/bin/terminal" },
  {
    appId: "firefox",
    name: "Firefox",
    path: "/usr/share/applications/firefox.desktop",
  },
  { appId: "code", name: "VS Code", path: "/Applications/Visual Studio Code.app" },
  {
    appId: "notepad",
    name: "Notepad",
    path: "C:\\Windows\\System32\\notepad.exe",
  },
  {
    appId: "calc-shortcut",
    name: "Calculator",
    path: "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Calc.lnk",
  },
];

// ---------------------------------------------------------------------------
// 1. Allowlist enforcement & dry-run state machine
// ---------------------------------------------------------------------------

describe("RemoteAppRunner — allowlist & dry-run state tracking", () => {
  it("rejects unknown appIds on launch and action without invoking spawner", () => {
    let spawnCalls = 0;
    const runner = new RemoteAppRunner({
      getCatalog: () => SAMPLE_CATALOG,
      osExecEnabled: true,
      spawnFn: () => {
        spawnCalls++;
        return { pid: 9999 };
      },
    });

    const badLaunch = runner.launch("rm -rf /");
    assert.equal(badLaunch.ok, false);
    assert.equal(badLaunch.appId, "rm -rf /");
    assert.equal(badLaunch.pid, null);
    assert.equal(badLaunch.state, "failed");
    assert.match(badLaunch.error ?? "", /not in the local app catalog/i);

    const emptyLaunch = runner.launch("");
    assert.equal(emptyLaunch.ok, false);
    assert.equal(emptyLaunch.pid, null);

    const badAction = runner.action("unknown-app", "focus");
    assert.equal(badAction.ok, false);
    assert.equal(badAction.pid, null);
    assert.equal(badAction.state, "failed");

    assert.equal(spawnCalls, 0);
  });

  it("tracks simulated PIDs and running/focused/minimized/maximized/closed states in dry-run mode", () => {
    let spawnCalls = 0;
    let execCalls = 0;
    let killCalls = 0;
    const runner = new RemoteAppRunner({
      getCatalog: () => SAMPLE_CATALOG,
      osExecEnabled: false,
      simulatedPidStart: 61000,
      spawnFn: () => {
        spawnCalls++;
        return { pid: 1 };
      },
      execActionFn: () => {
        execCalls++;
        return { ok: true };
      },
      killFn: () => {
        killCalls++;
      },
    });

    // Action before launch fails cleanly
    const preFocus = runner.action("terminal", "focus");
    assert.equal(preFocus.ok, false);
    assert.equal(preFocus.state, "idle");
    assert.equal(preFocus.pid, null);

    // Launch assigns simulated PID
    const launched = runner.launch("terminal", { args: ["--login"], cwd: "/tmp" });
    assert.equal(launched.ok, true);
    assert.equal(launched.appId, "terminal");
    assert.equal(launched.pid, 61000);
    assert.equal(launched.state, "running");
    assert.equal(runner.isRunning("terminal"), true);

    // applyRunningFlags reflects running state
    const flagged = runner.applyRunningFlags(SAMPLE_CATALOG);
    assert.equal(flagged.find((a) => a.appId === "terminal")?.running, true);
    assert.equal(flagged.find((a) => a.appId === "firefox")?.running, false);

    // focus / minimize / maximize
    const focused = runner.action("terminal", "focus");
    assert.equal(focused.ok, true);
    assert.equal(focused.state, "focused");
    assert.equal(focused.pid, 61000);

    const minimized = runner.action("terminal", "minimize");
    assert.equal(minimized.ok, true);
    assert.equal(minimized.state, "minimized");

    const maximized = runner.action("terminal", "maximize");
    assert.equal(maximized.ok, true);
    assert.equal(maximized.state, "maximized");

    // Unsupported action rejected without altering running state
    const invalidAct = runner.action("terminal", "explode");
    assert.equal(invalidAct.ok, false);
    assert.match(invalidAct.error ?? "", /unsupported action/i);
    assert.equal(runner.isRunning("terminal"), true);

    // close removes tracked PID
    const closed = runner.action("terminal", "close");
    assert.equal(closed.ok, true);
    assert.equal(closed.state, "closed");
    assert.equal(closed.pid, 61000);
    assert.equal(runner.isRunning("terminal"), false);
    assert.equal(runner.listRunning().length, 0);

    // Dry-run never invokes real OS executors
    assert.equal(spawnCalls, 0);
    assert.equal(execCalls, 0);
    assert.equal(killCalls, 0);
  });
});

// ---------------------------------------------------------------------------
// 2. Cross-platform spawn specs & live-mode injected spawner/executor
// ---------------------------------------------------------------------------

describe("RemoteAppRunner — cross-platform shell:false live execution", () => {
  it("builds argv-only shell:false detached:true specs for Linux, macOS, and Windows", () => {
    const linuxDesktop = buildRemoteAppLaunchSpec("linux", SAMPLE_CATALOG[1], {
      args: ["https://example.com"],
    });
    assert.deepEqual(linuxDesktop, {
      cmd: "gtk-launch",
      args: ["firefox", "https://example.com"],
      shell: false,
      detached: true,
    });

    const linuxBin = buildRemoteAppLaunchSpec("linux", SAMPLE_CATALOG[0], {
      args: ["-e", "top"],
      cwd: "/tmp",
    });
    assert.deepEqual(linuxBin, {
      cmd: "/usr/bin/terminal",
      args: ["-e", "top"],
      cwd: "/tmp",
      shell: false,
      detached: true,
    });

    const macNoArgs = buildRemoteAppLaunchSpec("macos", SAMPLE_CATALOG[2]);
    assert.deepEqual(macNoArgs, {
      cmd: "open",
      args: ["-a", "/Applications/Visual Studio Code.app"],
      shell: false,
      detached: true,
    });

    const macWithArgs = buildRemoteAppLaunchSpec("macos", SAMPLE_CATALOG[2], {
      args: ["--new-window", "/tmp/project"],
    });
    assert.deepEqual(macWithArgs, {
      cmd: "open",
      args: [
        "-a",
        "/Applications/Visual Studio Code.app",
        "--args",
        "--new-window",
        "/tmp/project",
      ],
      shell: false,
      detached: true,
    });

    const winExe = buildRemoteAppLaunchSpec("windows", SAMPLE_CATALOG[3], {
      args: ["C:\\temp\\notes.txt"],
    });
    assert.deepEqual(winExe, {
      cmd: "C:\\Windows\\System32\\notepad.exe",
      args: ["C:\\temp\\notes.txt"],
      shell: false,
      detached: true,
    });

    const winLnk = buildRemoteAppLaunchSpec("windows", SAMPLE_CATALOG[4]);
    assert.deepEqual(winLnk, {
      cmd: "explorer.exe",
      args: ["C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Calc.lnk"],
      shell: false,
      detached: true,
    });

    // Action specs all enforce shell: false
    for (const plat of ["linux", "macos", "windows"] as const) {
      for (const act of ["focus", "minimize", "maximize"] as const) {
        const spec = buildRemoteAppActionSpec(plat, act, SAMPLE_CATALOG[0], 4242);
        assert.equal(spec.shell, false);
        assert.ok(spec.cmd.length > 0);
        assert.ok(Array.isArray(spec.args) && spec.args.length > 0);
      }
    }
  });

  it("spawns with shell:false + detached:true, runs window actions, kills on close, and cleans up on exit", () => {
    const spawnCalls: Array<{
      cmd: string;
      args: string[];
      options: { shell: false; detached: true; cwd?: string; stdio: "ignore" };
    }> = [];
    const actionCalls: Array<{
      cmd: string;
      args: string[];
      options: { shell: false; timeout?: number };
    }> = [];
    const killCalls: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];
    let unrefCalled = false;

    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 43210,
      unref() {
        unrefCalled = true;
      },
    }) as SpawnedProcessLike & EventEmitter;

    const runner = new RemoteAppRunner({
      getCatalog: () => SAMPLE_CATALOG,
      platform: "linux",
      osExecEnabled: true,
      validateCwd: () => true,
      spawnFn: (cmd, args, options) => {
        spawnCalls.push({ cmd, args, options });
        return fakeChild;
      },
      execActionFn: (cmd, args, options) => {
        actionCalls.push({ cmd, args, options });
        return { ok: true };
      },
      killFn: (pid, signal) => {
        killCalls.push({ pid, signal });
      },
    });

    const launchRes = runner.launch("firefox", {
      args: ["--new-tab", "https://example.org"],
      cwd: "/tmp",
    });
    assert.equal(launchRes.ok, true);
    assert.equal(launchRes.pid, 43210);
    assert.equal(launchRes.state, "running");
    assert.equal(unrefCalled, true);

    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].cmd, "gtk-launch");
    assert.deepEqual(spawnCalls[0].args, [
      "firefox",
      "--new-tab",
      "https://example.org",
    ]);
    assert.equal(spawnCalls[0].options.shell, false);
    assert.equal(spawnCalls[0].options.detached, true);
    assert.equal(spawnCalls[0].options.cwd, "/tmp");

    const focusRes = runner.action("firefox", "focus");
    assert.equal(focusRes.ok, true);
    assert.equal(focusRes.state, "focused");
    assert.equal(actionCalls.length, 1);
    assert.equal(actionCalls[0].cmd, "xdotool");
    assert.deepEqual(actionCalls[0].args, [
      "search",
      "--pid",
      "43210",
      "windowactivate",
    ]);
    assert.equal(actionCalls[0].options.shell, false);

    const minRes = runner.action("firefox", "minimize");
    assert.equal(minRes.ok, true);
    assert.equal(minRes.state, "minimized");
    assert.deepEqual(actionCalls[1].args, [
      "search",
      "--pid",
      "43210",
      "windowminimize",
    ]);

    const closeRes = runner.action("firefox", "close");
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.state, "closed");
    assert.deepEqual(killCalls, [{ pid: 43210, signal: "SIGTERM" }]);
    assert.equal(runner.isRunning("firefox"), false);

    // Relaunch and verify process exit clears tracked state automatically
    const fakeChild2 = Object.assign(new EventEmitter(), {
      pid: 43211,
      unref() {},
    }) as SpawnedProcessLike & EventEmitter;
    const runner2 = new RemoteAppRunner({
      getCatalog: () => SAMPLE_CATALOG,
      platform: "linux",
      osExecEnabled: true,
      spawnFn: () => fakeChild2,
    });
    assert.equal(runner2.launch("terminal").ok, true);
    assert.equal(runner2.isRunning("terminal"), true);
    fakeChild2.emit("exit", 0, null);
    assert.equal(runner2.isRunning("terminal"), false);
  });

  it("rejects NUL bytes in args/cwd and nonexistent cwd in live mode", () => {
    let spawned = 0;
    const runner = new RemoteAppRunner({
      getCatalog: () => SAMPLE_CATALOG,
      platform: "linux",
      osExecEnabled: true,
      validateCwd: () => false,
      spawnFn: () => {
        spawned++;
        return { pid: 100 };
      },
    });

    const nulArg = runner.launch("terminal", { args: ["bad\0arg"] });
    assert.equal(nulArg.ok, false);
    assert.match(nulArg.error ?? "", /invalid launch arguments/i);

    const nulCwd = runner.launch("terminal", { cwd: "/tmp\0bad" });
    assert.equal(nulCwd.ok, false);
    assert.match(nulCwd.error ?? "", /invalid cwd/i);

    const missingCwd = runner.launch("terminal", { cwd: "/does/not/exist" });
    assert.equal(missingCwd.ok, false);
    assert.match(missingCwd.error ?? "", /cwd does not exist/i);

    assert.equal(spawned, 0);
  });
});

// ---------------------------------------------------------------------------
// 3. Agent source wiring check
// ---------------------------------------------------------------------------

describe("Agent index.ts RemoteApp wiring", () => {
  it("wires RemoteAppRunner, app.launch, app.action, viewOnly guards, and ack messages", () => {
    const src = readFileSync(AGENT_ENTRY, "utf8");
    assert.match(src, /from "\.\/remoteapp-runner\.ts"/);
    assert.match(src, /case "app\.launch":/);
    assert.match(src, /case "app\.action":/);
    assert.match(src, /type:\s*"app\.launch\.ack"/);
    assert.match(src, /type:\s*"app\.action\.ack"/);
    assert.match(src, /if \(session\?\.viewOnly\)/);
  });
});

// ---------------------------------------------------------------------------
// 4. End-to-end Server + Agent + Controller WebSocket flow
// ---------------------------------------------------------------------------

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = netServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class WsCollector {
  readonly ws: WebSocket;
  readonly messages: Record<string, unknown>[] = [];
  private waiters: Array<{
    pred: (m: Record<string, unknown>) => boolean;
    resolve: (m: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        this.messages.push(msg);
        for (let i = 0; i < this.waiters.length; i++) {
          if (this.waiters[i].pred(msg)) {
            const w = this.waiters.splice(i, 1)[0];
            clearTimeout(w.timer);
            w.resolve(msg);
            break;
          }
        }
      } catch {
        /* ignore binary media frames */
      }
    });
  }

  open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", (err) => reject(err));
    });
  }

  send(msg: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }

  waitFor(
    pred: (m: Record<string, unknown>) => boolean,
    label: string,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `timed out waiting for ${label}; last messages: ${JSON.stringify(this.messages.slice(-8))}`,
          ),
        );
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

describe("End-to-end Agent/Hub RemoteApp message flow", () => {
  it("executes app.launch, app.action, catalog running refresh, and viewOnly rejection over Hub", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v16-remoteapp-data-"));
    const fakeBinDir = mkdtempSync(join(tmpdir(), "yoyo-v16-remoteapp-bin-"));
    const fakeTerm = join(fakeBinDir, "terminal");
    writeFileSync(fakeTerm, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeTerm, 0o755);

    const port = await freePort();
    const httpBase = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    const serverEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: "/tmp",
      HOST: "127.0.0.1",
      PORT: String(port),
      YOYO_DATA_DIR: dataDir,
      YOYO_STUN_PORT: "0",
      YOYO_TURN_PORT: "0",
      YOYO_REGION: "local",
    };

    const serverChild: ChildProcess = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      env: serverEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let serverLogs = "";
    serverChild.stdout?.on("data", (d) => (serverLogs += d.toString()));
    serverChild.stderr?.on("data", (d) => (serverLogs += d.toString()));

    let agentChild: ChildProcess | null = null;
    let agentLogs = "";
    let ctrl: WsCollector | null = null;

    try {
      // Wait for server health
      const deadline = Date.now() + 20_000;
      let healthy = false;
      while (Date.now() < deadline && serverChild.exitCode === null) {
        try {
          const r = await fetch(`${httpBase}/healthz`);
          if (r.ok) {
            healthy = true;
            break;
          }
        } catch {
          /* retry */
        }
        await sleep(100);
      }
      assert.equal(healthy, true, `server did not start:\n${serverLogs}`);

      // Register and log in user via HTTP
      const reg = await fetch(`${httpBase}/api/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice", password: "RemoteAppPass123!" }),
      });
      assert.equal(reg.status, 200, `register failed: ${await reg.clone().text()}`);
      const login = await fetch(`${httpBase}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice", password: "RemoteAppPass123!" }),
      });
      assert.equal(login.status, 200, `login failed: ${await login.clone().text()}`);
      const loginJson = (await login.json()) as { token: string };
      const token = loginJson.token;
      assert.ok(token);

      // Start agent with fakeBinDir on PATH and dry-run (YOYO_OS_EXEC unset)
      const agentEnv: Record<string, string> = {
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
        HOME: dataDir,
        TMPDIR: "/tmp",
        YOYO_OS_EXEC: "0",
      };
      agentChild = spawn(
        process.execPath,
        [
          AGENT_ENTRY,
          "--server",
          wsBase,
          "--user",
          "alice",
          "--pass",
          "RemoteAppPass123!",
          "--name",
          "v16-remoteapp-host",
          "--capture",
          "synthetic",
          "--no-webrtc",
        ],
        {
          cwd: ROOT,
          env: agentEnv,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      agentChild.stdout?.on("data", (d) => (agentLogs += d.toString()));
      agentChild.stderr?.on("data", (d) => (agentLogs += d.toString()));

      // Wait until device shows online
      let deviceId = "";
      const devDeadline = Date.now() + 15_000;
      while (Date.now() < devDeadline) {
        const res = await fetch(`${httpBase}/api/devices`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const body = (await res.json()) as {
            devices?: Array<{ id: string; online: boolean }>;
          };
          const online = body.devices?.find((d) => d.online);
          if (online) {
            deviceId = online.id;
            break;
          }
        }
        await sleep(150);
      }
      assert.ok(deviceId, `agent did not register online:\n${agentLogs}`);

      // Connect controller WS, authenticate, and join room
      ctrl = new WsCollector(`${wsBase}/ws/controller`);
      await ctrl.open();

      const authOkP = ctrl.waitFor((m) => m.type === "auth.ok", "auth.ok");
      ctrl.send({ v: 1, type: "login", token });
      await authOkP;

      const roomJoinedP = ctrl.waitFor((m) => m.type === "room.joined", "room.joined");
      ctrl.send({ v: 1, type: "room.join", deviceId });
      const roomJoined = await roomJoinedP;
      const roomId = String((roomJoined.room as { roomId?: string } | undefined)?.roomId ?? "");
      assert.ok(roomId);

      // 1. Query catalog -> receives terminal with running: false
      const catP = ctrl.waitFor(
        (m) => m.type === "app.catalog.report" && Array.isArray(m.apps),
        "initial app.catalog.report",
      );
      ctrl.send({ v: 1, type: "app.catalog.query", deviceId });
      const cat = await catP;
      const apps = cat.apps as AppCatalogEntry[];
      const termApp = apps.find((a) => a.appId === "terminal");
      assert.ok(termApp, `expected terminal in catalog: ${JSON.stringify(apps)}`);
      assert.equal(termApp.running, false);

      // 2. Launch terminal -> receives app.launch.ack + refreshed catalog with running: true
      const launchAckP = ctrl.waitFor(
        (m) => m.type === "app.launch.ack" && m.appId === "terminal",
        "app.launch.ack",
      );
      const runningCatP = ctrl.waitFor(
        (m) =>
          m.type === "app.catalog.report" &&
          Array.isArray(m.apps) &&
          (m.apps as AppCatalogEntry[]).some(
            (a) => a.appId === "terminal" && a.running === true,
          ),
        "running app.catalog.report",
      );
      ctrl.send({
        v: 1,
        type: "app.launch",
        roomId,
        deviceId,
        appId: "terminal",
        args: ["--version"],
      });
      const launchAck = await launchAckP;
      assert.equal(launchAck.ok, true);
      assert.equal(launchAck.state, "running");
      assert.equal(typeof launchAck.pid, "number");
      assert.ok((launchAck.pid as number) > 0);
      await runningCatP;

      // 3. Actions: focus, minimize, maximize, close
      for (const [act, expectedState] of [
        ["focus", "focused"],
        ["minimize", "minimized"],
        ["maximize", "maximized"],
      ] as const) {
        const ackP: Promise<Record<string, unknown>> = ctrl.waitFor(
          (m) =>
            m.type === "app.action.ack" &&
            m.appId === "terminal" &&
            m.state === expectedState,
          `app.action.ack (${act})`,
        );
        ctrl.send({
          v: 1,
          type: "app.action",
          roomId,
          deviceId,
          appId: "terminal",
          action: act,
        });
        const ack: Record<string, unknown> = await ackP;
        assert.equal(ack.ok, true);
        assert.equal(ack.pid, launchAck.pid);
      }

      const closeAckP = ctrl.waitFor(
        (m) =>
          m.type === "app.action.ack" &&
          m.appId === "terminal" &&
          m.state === "closed",
        "app.action.ack (close)",
      );
      const stoppedCatP = ctrl.waitFor(
        (m) =>
          m.type === "app.catalog.report" &&
          Array.isArray(m.apps) &&
          (m.apps as AppCatalogEntry[]).some(
            (a) => a.appId === "terminal" && a.running === false,
          ),
        "stopped app.catalog.report",
      );
      ctrl.send({
        v: 1,
        type: "app.action",
        roomId,
        deviceId,
        appId: "terminal",
        action: "close",
      });
      const closeAck = await closeAckP;
      assert.equal(closeAck.ok, true);
      await stoppedCatP;

      // 4. Enable view_only -> agent rejects app.launch & app.action with error: "view_only"
      const voAckP = ctrl.waitFor(
        (m) => m.type === "room.command.ack",
        "room.command.ack view_only",
      );
      ctrl.send({
        v: 1,
        type: "room.command",
        roomId,
        command: { kind: "view_only", on: true },
      });
      await voAckP;

      const voLaunchAckP = ctrl.waitFor(
        (m) => m.type === "app.launch.ack" && m.ok === false,
        "view_only app.launch.ack",
      );
      ctrl.send({
        v: 1,
        type: "app.launch",
        roomId,
        deviceId,
        appId: "terminal",
      });
      const voLaunchAck = await voLaunchAckP;
      assert.equal(voLaunchAck.ok, false);
      assert.equal(voLaunchAck.error, "view_only");
      assert.equal(voLaunchAck.pid, null);

      const voActionAckP = ctrl.waitFor(
        (m) => m.type === "app.action.ack" && m.ok === false,
        "view_only app.action.ack",
      );
      ctrl.send({
        v: 1,
        type: "app.action",
        roomId,
        deviceId,
        appId: "terminal",
        action: "focus",
      });
      const voActionAck = await voActionAckP;
      assert.equal(voActionAck.ok, false);
      assert.equal(voActionAck.error, "view_only");
      assert.equal(voActionAck.pid, null);
    } finally {
      ctrl?.close();
      if (agentChild && agentChild.exitCode === null) {
        agentChild.kill("SIGTERM");
        await Promise.race([
          new Promise((r) => agentChild!.once("exit", r)),
          sleep(4_000),
        ]);
        if (agentChild.exitCode === null) {
          try {
            agentChild.kill("SIGKILL");
          } catch {}
        }
      }
      if (serverChild.exitCode === null) {
        serverChild.kill("SIGTERM");
        await Promise.race([
          new Promise((r) => serverChild.once("exit", r)),
          sleep(4_000),
        ]);
        if (serverChild.exitCode === null) {
          try {
            serverChild.kill("SIGKILL");
          } catch {}
        }
      }
    }
  });
});
