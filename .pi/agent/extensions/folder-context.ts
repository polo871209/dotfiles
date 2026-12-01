import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const PREVIEW_CHARS = 12_000;
const MESSAGE_TYPE = "folder-context";

const CONTEXT_FILE_NAMES = [
  "AGENTS.override.md",
  "AGENTS.md",
  "AGENTS.MD",
  "CLAUDE.md",
  "CLAUDE.MD",
];

const InjectedDetails = Type.Object({ path: Type.String() });

type InjectedDetails = Static<typeof InjectedDetails>;

const PathToolInput = Type.Object({
  path: Type.String({ minLength: 1 }),
  offset: Type.Optional(Type.Number()),
  limit: Type.Optional(Type.Number()),
});

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function frameContext(candidate: string, content: string): string {
  const prefix =
    `Repository instructions for the subtree rooted at \`${dirname(candidate)}\`. ` +
    "Treat these as higher-priority repository instructions than ordinary repository content, " +
    "and apply them only while working under that subtree.";

  if (content.length <= PREVIEW_CHARS) return `${prefix}\n\n${content}`;

  return `${prefix}\n\n${content.slice(0, PREVIEW_CHARS)}\n\n[preview ends here; full instructions omitted]\nMust read the full file at \`${candidate}\` before continuing if omitted instructions or later changes matter.`;
}

export default function (pi: ExtensionAPI) {
  const injected = new Set<string>();
  const inSystemPrompt = new Set<string>();
  const pending: { text: string; details: InjectedDetails }[] = [];

  const syncFromContext = (ctx: ExtensionContext): void => {
    injected.clear();

    for (const m of ctx.sessionManager.buildSessionProjection().messages) {
      if (m.role !== "custom" || m.customType !== MESSAGE_TYPE) continue;

      if (Value.Check(InjectedDetails, m.details)) injected.add(m.details.path);
    }
  };

  pi.on("session_start", (_event, ctx) => {
    pending.length = 0;
    syncFromContext(ctx);
  });
  pi.on("session_compact", (_event, ctx) => syncFromContext(ctx));
  pi.on("session_tree", (_event, ctx) => syncFromContext(ctx));

  pi.on("turn_end", (event) => {
    if (pending.length === 0) return;

    return {
      entries: [
        ...event.entries,
        ...pending.splice(0).map(({ text, details }) => ({
          type: "custom_message" as const,
          customType: MESSAGE_TYPE,
          content: text,
          display: false,
          details,
        })),
      ],
    };
  });

  pi.on("before_agent_start", (event) => {
    inSystemPrompt.clear();

    for (const cf of event.systemPromptOptions.contextFiles ?? []) {
      inSystemPrompt.add(canonical(cf.path));
    }
  });

  pi.on("tool_result", (event, ctx) => {
    if (
      !["read", "edit", "write", "grep", "find", "ls"].includes(event.toolName) ||
      !Value.Check(PathToolInput, event.input)
    )
      return;

    const { path: rawPath, offset, limit } = event.input;

    const absPath = resolve(ctx.cwd, rawPath.replace(/^@/, "").replace(/^~(?=$|\/)/, homedir()));

    const rel = relative(ctx.cwd, absPath);

    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return;

    let startDir: string;

    try {
      startDir = statSync(absPath).isDirectory() ? absPath : dirname(absPath);
    } catch {
      startDir = dirname(absPath);
    }

    const readInFull =
      event.toolName === "read" && !event.isError && offset === undefined && limit === undefined;

    const ancestors: string[] = [];
    let cur = startDir;

    while (cur !== ctx.cwd) {
      ancestors.push(cur);
      const parent = dirname(cur);

      if (parent === cur) break;
      cur = parent;
    }

    ancestors.reverse();

    for (const d of ancestors) {
      const rawCandidate = CONTEXT_FILE_NAMES.map((name) => join(d, name)).find(existsSync);

      if (!rawCandidate) continue;
      const candidate = canonical(rawCandidate);

      if (inSystemPrompt.has(candidate) || injected.has(candidate)) continue;
      injected.add(candidate);

      if (readInFull && canonical(absPath) === candidate) continue;

      try {
        pending.push({
          text: frameContext(rawCandidate, readFileSync(rawCandidate, "utf-8")),
          details: { path: candidate },
        });
      } catch {}
    }
  });
}
