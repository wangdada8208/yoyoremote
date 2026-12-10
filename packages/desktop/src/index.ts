#!/usr/bin/env node
/**
 * YoYoRemote v9 — `yoyo-tray` CLI entry point.
 *
 * Launches the loopback-only local control console daemon
 * ({@link TrayDaemon}) and, unless `--no-open` is given, opens the console
 * in the user's browser on this machine.
 */
import { execFile } from "node:child_process";
import { platform as osPlatform } from "node:os";
import { TrayDaemon, parseTrayCliArgs, TRAY_CLI_HELP } from "./tray-daemon.ts";

function openBrowser(url: string): void {
  const plat = osPlatform();
  const [command, args] =
    plat === "darwin"
      ? ["open", [url]]
      : plat === "win32"
        ? ["cmd.exe", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  execFile(command, args, { timeout: 5000 }, () => {
    // Best-effort: the URL is printed to stdout regardless.
  });
}

async function main(argv: string[]): Promise<void> {
  let args: ReturnType<typeof parseTrayCliArgs>;
  try {
    args = parseTrayCliArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(TRAY_CLI_HELP);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    console.log(TRAY_CLI_HELP);
    return;
  }

  const daemon = new TrayDaemon({
    port: args.port || 0,
    deviceId: args.deviceId,
    deviceName: args.deviceName,
  });
  const { url } = await daemon.start();
  console.log(`YoYoRemote tray console: ${url}`);
  console.log(`Device: ${daemon.deviceName} (${daemon.deviceId})`);
  if (!args.noOpen) openBrowser(url);

  const shutdown = () => {
    void daemon.stop().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const isMain = (() => {
  const entry = process.argv[1] || "";
  return /(?:^|[/\\])index\.ts$/.test(entry) || /(?:^|[/\\])index\.js$/.test(entry);
})();

if (isMain) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

export { TrayDaemon, parseTrayCliArgs, TRAY_CLI_HELP } from "./tray-daemon.ts";
export { renderTrayHtml, formatAssistCode } from "./tray-ui.ts";
