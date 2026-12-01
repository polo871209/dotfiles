import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import { errorMessage } from "../../shared/error";
import { callLua, type Lane, loadLuaFile } from "../nvim";
import { Diag } from "../utils";

const Formatted = { formatted: Type.Array(Type.String()) };

const DriverResult = Type.Object({ ...Formatted, diagnostics: Type.Array(Diag) });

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

export const runDriver = async (
  files: string[],
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<DriverResult | null> => {
  try {
    await ensureFeedbackLoaded(cwd);
    const timeoutSignal = AbortSignal.timeout(nvimCallTimeoutMs(files.length));

    return await callLua(
      cwd,
      "return PiFeedback.run(...)",
      [files],
      DriverResult,
      signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    );
  } catch (e) {
    logDriver(`run failed: ${errorMessage(e)}`);

    return null;
  }
};

const INLINE_TIMEOUT_MS = 1_500;
const INLINE_MARGIN_MS = 100;

export const formatFile = async (file: string, cwd: string): Promise<boolean> => {
  try {
    const start = Date.now();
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
    const remaining = INLINE_TIMEOUT_MS - (Date.now() - start);

    if (remaining <= INLINE_MARGIN_MS) return false;

    const res = await callLua(
      cwd,
      "return PiFeedback.format(...)",
      [[file], remaining - INLINE_MARGIN_MS],
      Type.Object(Formatted),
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
