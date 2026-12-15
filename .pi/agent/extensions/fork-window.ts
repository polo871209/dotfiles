import { existsSync, rmSync } from "node:fs";
import { basename } from "node:path";
import type { UserMessage } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { errorMessage } from "./shared/error";
import { run } from "./shared/exec";
import { forkName } from "./shared/fork-name";

const userText = (content: UserMessage["content"]): string =>
  Array.isArray(content)
    ? content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
    : content;

function parseJson<T extends TSchema>(schema: T, text: string): Static<T> | undefined {
  try {
    const value: unknown = JSON.parse(text);

    return Value.Check(schema, value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const windowRef = Type.Object({ session_id: Type.String(), window_id: Type.String() });

async function rex(cwd: string, args: string[]): Promise<string> {
  const r = await run("rex", args, undefined, cwd, 15_000);

  if (r.code !== 0)
    throw new Error(
      (r.stderr || r.stdout).trim() || `rex ${args.slice(0, 2).join(" ")} exited with ${r.code}`,
    );

  return r.stdout;
}

async function placeNextTo(
  here: Static<typeof windowRef>,
  windowId: string,
  cwd: string,
): Promise<void> {
  await rex(cwd, ["window", "move", "-s", here.session_id, windowId, "--after", here.window_id]);
  // Rex.app ignores the server's active window, so only an app action switches its visible tab: https://discord.com/channels/1546797889009881158/1559289044439932949
  await rex(cwd, [
    "do",
    "-s",
    here.session_id,
    "session.select",
    `session_id=${here.session_id}`,
    `window_id=${windowId}`,
  ]);
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    const draft = process.env.PI_FORK_DRAFT;

    if (draft === undefined) return;
    delete process.env.PI_FORK_DRAFT;
    ctx.ui.setEditorText(draft);
  });

  pi.on("session_before_fork", async (event, ctx) => {
    const source = ctx.sessionManager.getSessionFile();
    const selected = ctx.sessionManager.getEntry(event.entryId);

    if (!process.env.REX_BLOCK || !source || !existsSync(source) || !selected) return;

    const draft =
      event.position === "before" && selected.type === "message" && selected.message.role === "user"
        ? userText(selected.message.content)
        : undefined;

    const targetLeafId = draft === undefined ? selected.id : selected.parentId;

    if (!targetLeafId) return;

    let here: Static<typeof windowRef> | undefined;

    try {
      const stdout = await rex(ctx.cwd, ["window", "inspect", "--json"]);
      here = parseJson(windowRef, stdout);

      if (!here) throw new Error(`rex window inspect returned no window ID: ${stdout.trim()}`);
    } catch (error) {
      ctx.ui.notify(`Fork window: ${errorMessage(error)}. Forking in this pane instead.`, "error");

      return;
    }

    const copy = SessionManager.open(source, ctx.sessionManager.getSessionDir());
    const file = copy.createBranchedSession(targetLeafId);

    if (!file || !existsSync(file)) return;

    copy.appendSessionInfo(
      forkName(
        event.position === "at" ? "clone" : "fork",
        pi.getSessionName() ?? basename(ctx.cwd),
      ),
    );

    let created: { window_id: string } | undefined;

    try {
      created = parseJson(
        Type.Object({ window_id: Type.String() }),
        await rex(ctx.cwd, [
          "window",
          "new",
          "-s",
          here.session_id,
          "-c",
          ctx.cwd,
          "--focus=false",
          "--json",
          "--",
          ...(draft === undefined ? [] : ["env", `PI_FORK_DRAFT=${draft}`]),
          "pi",
          "--session",
          file,
        ]),
      );
    } catch (error) {
      rmSync(file);
      ctx.ui.notify(`Fork window: ${errorMessage(error)}. Forking in this pane instead.`, "error");

      return;
    }

    if (!created) {
      ctx.ui.notify(
        "Fork window opened at the end of the tabs, but Rex returned no window ID, so it was not moved or selected.",
        "warning",
      );

      return { cancel: true };
    }

    try {
      await placeNextTo(here, created.window_id, ctx.cwd);
    } catch (error) {
      ctx.ui.notify(
        `Fork window opened, but Rex could not move or select it: ${errorMessage(error)}`,
        "warning",
      );
    }

    return { cancel: true };
  });
}
