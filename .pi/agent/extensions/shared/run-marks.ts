import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { customEntries } from "./session";

type RunMark = { state: "start" | "end" };

/** Marks a background run in the session, so a later `session_start` can tell that pi stopped during it. */
export const runMarks = (pi: ExtensionAPI, customType: string) => ({
  start: () => pi.appendEntry<RunMark>(customType, { state: "start" }),
  end: () => pi.appendEntry<RunMark>(customType, { state: "end" }),
  /** True once for a run that started and never ended. */
  takeInterrupted: (ctx: ExtensionContext): boolean => {
    const last = customEntries<RunMark>(ctx.sessionManager.getBranch(), customType).at(-1);

    if (last?.data?.state !== "start") return false;
    pi.appendEntry<RunMark>(customType, { state: "end" });

    return true;
  },
});
