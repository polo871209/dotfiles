import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import { errorMessage } from "../../shared/error";
import { callLua, type Lane, loadLuaFile } from "../nvim";
import { Diag } from "../utils";

const DriverResult = Type.Object({ diagnostics: Type.Array(Diag) });

type DriverResult = Static<typeof DriverResult>;

const FEEDBACK_LUA = path.join(import.meta.dirname, "..", "feedback.lua");

const logDriver = (msg: string) => {
  try {
    fs.appendFileSync(
      path.join(os.tmpdir(), "pi-lsp-feedback.log"),
      `[${new Date().toISOString()}] ${msg}\n`,
      "utf8",
    );
  } catch {}
};

export const ensureFeedbackLoaded = (cwd: string, lane: Lane = "main"): Promise<void> =>
  loadLuaFile(cwd, "feedback", FEEDBACK_LUA, lane);

const nvimCallTimeoutMs = (fileCount: number): number =>
  Math.min(3_000 + Math.max(1, fileCount) * 5_500, 30_000);

export const MAX_FILE_BYTES = 64 * 1024;

const WRITE_MARGIN_MS = 100;

export const runDriver = async (files: string[], cwd: string): Promise<DriverResult | null> => {
  try {
    await ensureFeedbackLoaded(cwd);
    const timeoutMs = nvimCallTimeoutMs(files.length);
    const writeDeadline = Date.now() + timeoutMs - WRITE_MARGIN_MS;

    return await callLua(
      cwd,
      "return PiFeedback.run(...)",
      [files, writeDeadline],
      DriverResult,
      AbortSignal.timeout(timeoutMs),
    );
  } catch (e) {
    logDriver(`run failed: ${errorMessage(e)}`);

    return null;
  }
};

const INLINE_TIMEOUT_MS = 1_500;

export const formatFile = async (file: string, cwd: string): Promise<boolean> => {
  try {
    const writeDeadline = Date.now() + INLINE_TIMEOUT_MS - WRITE_MARGIN_MS;
    const deadline = AbortSignal.timeout(INLINE_TIMEOUT_MS);
    await Promise.race([
      ensureFeedbackLoaded(cwd, "inline"),
      new Promise<never>((_, reject) =>
        deadline.addEventListener(
          "abort",
          () => reject(new Error("inline nvim not ready in time")),
          { once: true },
        ),
      ),
    ]);

    if (Date.now() >= writeDeadline) return false;

    const res = await callLua(
      cwd,
      "return PiFeedback.format(...)",
      [[file], writeDeadline],
      Type.Object({ formatted: Type.Array(Type.String()) }),
      deadline,
      undefined,
      "inline",
    );

    return !!res && res.formatted.length > 0;
  } catch (e) {
    logDriver(`format failed: ${errorMessage(e)}`);

    return false;
  }
};
