import { execFile, spawn, type ChildProcess } from "node:child_process";
import { networkInterfaces, userInfo } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const RENEW_MS = 20_000;
const LID_HOLD = join(import.meta.dirname, "lid-hold.sh");
const SUDO_DENIED = 3;

export default function (pi: ExtensionAPI) {
  if (process.platform !== "darwin") return;

  let wifiDevice: string | undefined;
  let runStartedAt: number | null = null;
  let lastActivityAt = 0;
  let runningTools = 0;
  let prompting = false;
  let idleHold: ChildProcess | null = null;
  let lidHold: ChildProcess | null = null;
  let lidHoldDenied = false;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let ctx: ExtensionContext | undefined;

  execFile("networksetup", ["-listallhardwareports"], (_error, stdout) => {
    wifiDevice = /Hardware Port: Wi-Fi\nDevice: (\S+)/.exec(stdout)?.[1];
  });

  spawn("/bin/sh", [LID_HOLD, "sweep"], { detached: true, stdio: "ignore" })
    .on("error", () => {})
    .unref();

  const onWifi = (): boolean =>
    wifiDevice !== undefined &&
    (networkInterfaces()[wifiDevice] ?? []).some(({ family, address }) =>
      family === "IPv4" ? !address.startsWith("169.254.") : !address.startsWith("fe80:"),
    );

  const holdDeadline = (): number =>
    runStartedAt === null || prompting || !onWifi()
      ? 0
      : Math.min(
          runStartedAt + 100 * 60_000,
          runningTools > 0 ? Infinity : lastActivityAt + 5 * 60_000,
        );

  const release = (): void => {
    idleHold?.kill("SIGKILL");
    idleHold = null;
    lidHold?.kill("SIGTERM");
    lidHold = null;
  };

  // powerd enforces -t even while caffeinate is stopped, which Ctrl+Z does to
  // pi's whole process group. So every hold expires unless a live pi renews it.
  const holdIdle = (seconds: number): void => {
    const previous = idleHold;

    idleHold = spawn("caffeinate", ["-i", "-t", String(seconds), "-w", String(process.pid)], {
      stdio: "ignore",
    });
    idleHold.on("error", () => {});
    idleHold.unref();
    previous?.kill("SIGKILL");
  };

  const holdLid = (): void => {
    if (lidHold || lidHoldDenied) return;

    const child = spawn("/bin/sh", [LID_HOLD, "hold", String(process.pid)], {
      detached: true,
      stdio: "ignore",
    });

    child.on("error", () => {});
    child.on("exit", (code) => {
      if (lidHold === child) lidHold = null;

      if (code !== SUDO_DENIED || lidHoldDenied) return;

      lidHoldDenied = true;

      if (ctx?.hasUI) {
        ctx.ui.notify(
          `caffeinate: the Mac sleeps when the lid closes. Add this sudoers rule, then /reload:\n${userInfo().username} ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1`,
          "warning",
        );
      }
    });
    child.unref();
    lidHold = child;
  };

  const renew = (): void => {
    const seconds = Math.min(
      Math.floor((holdDeadline() - Date.now()) / 1000),
      (3 * RENEW_MS) / 1000,
    );

    if (seconds < 1) {
      release();

      return;
    }

    holdIdle(seconds);
    holdLid();
  };

  const onActivity = (): void => {
    lastActivityAt = Date.now();

    if (!idleHold) renew();
  };

  const endRun = (): void => {
    if (ticker) clearInterval(ticker);
    ticker = null;
    runStartedAt = null;
    runningTools = 0;
    prompting = false;
    release();
  };

  pi.on("agent_start", (_event, eventCtx) => {
    ctx = eventCtx;
    runStartedAt ??= Date.now();

    if (!ticker) {
      ticker = setInterval(renew, RENEW_MS);
      ticker.unref();
    }

    onActivity();
  });
  pi.on("turn_start", onActivity);
  pi.on("turn_end", onActivity);
  pi.on("message_start", onActivity);
  pi.on("message_update", onActivity);
  pi.on("message_end", onActivity);
  pi.on("tool_execution_update", onActivity);
  pi.on("tool_execution_start", () => {
    runningTools++;
    onActivity();
  });
  pi.on("tool_execution_end", () => {
    runningTools = Math.max(0, runningTools - 1);
    onActivity();
  });
  pi.on("ui_prompt_start", () => {
    prompting = true;
    release();
  });
  pi.on("ui_prompt_end", () => {
    prompting = false;
    onActivity();
  });
  pi.on("agent_settled", endRun);
  pi.on("session_start", endRun);
  pi.on("session_shutdown", endRun);
}
