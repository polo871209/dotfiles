import { existsSync, rmSync } from "node:fs";
import { basename } from "node:path";
import type { UserMessage } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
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

async function showWindow(
  block: string,
  windowId: string,
  cwd: string,
): Promise<string | undefined> {
  const ls = await run("rex", ["window", "ls", "-s", block, "--json"], undefined, cwd, 15_000);

  if (ls.code !== 0) return (ls.stderr || ls.stdout).trim();

  const session = parseJson(Type.Object({ session_id: Type.String() }), ls.stdout);

  if (!session) return `rex window ls returned no session ID: ${ls.stdout.trim()}`;

  // Rex.app ignores the server's active window, so only an app action switches its visible tab: https://discord.com/channels/1546797889009881158/1559289044439932949
  const select = await run(
    "rex",
    [
      "do",
      "-s",
      block,
      "session.select",
      `session_id=${session.session_id}`,
      `window_id=${windowId}`,
    ],
    undefined,
    cwd,
    15_000,
  );

  return select.code === 0 ? undefined : (select.stderr || select.stdout).trim();
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    const draft = process.env.PI_FORK_DRAFT;

    if (draft === undefined) return;
    delete process.env.PI_FORK_DRAFT;
    ctx.ui.setEditorText(draft);
  });

  pi.on("session_before_fork", async (event, ctx) => {
    const { REX_BLOCK } = process.env;
    const source = ctx.sessionManager.getSessionFile();
    const selected = ctx.sessionManager.getEntry(event.entryId);

    if (!REX_BLOCK || !source || !existsSync(source) || !selected) return;

    const draft =
      event.position === "before" && selected.type === "message" && selected.message.role === "user"
        ? userText(selected.message.content)
        : undefined;

    const targetLeafId = draft === undefined ? selected.id : selected.parentId;

    if (!targetLeafId) return;

    const copy = SessionManager.open(source, ctx.sessionManager.getSessionDir());
    const file = copy.createBranchedSession(targetLeafId);

    if (!file || !existsSync(file)) return;

    const name = forkName(
      event.position === "at" ? "clone" : "fork",
      pi.getSessionName() ?? basename(ctx.cwd),
    );

    copy.appendSessionInfo(name);

    const r = await run(
      "rex",
      [
        "window",
        "new",
        "-s",
        REX_BLOCK,
        "-c",
        ctx.cwd,
        "--json",
        "--",
        ...(draft === undefined ? [] : ["env", `PI_FORK_DRAFT=${draft}`]),
        "pi",
        "--session",
        file,
      ],
      undefined,
      ctx.cwd,
      15_000,
    );

    if (r.code !== 0) {
      rmSync(file);
      ctx.ui.notify(
        `Fork window: ${(r.stderr || r.stdout).trim() || `rex window new exited with ${r.code}`}. Forking in this pane instead.`,
        "error",
      );

      return;
    }

    const created = parseJson(Type.Object({ window_id: Type.String() }), r.stdout);

    if (!created) {
      ctx.ui.notify(
        "Fork window opened, but Rex returned no window ID, so it was not selected.",
        "warning",
      );

      return { cancel: true };
    }

    const showError = await showWindow(REX_BLOCK, created.window_id, ctx.cwd);

    if (showError)
      ctx.ui.notify(`Fork window opened, but Rex could not switch to it: ${showError}`, "warning");

    return { cancel: true };
  });
}
