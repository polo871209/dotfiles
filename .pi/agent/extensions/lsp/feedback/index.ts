import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { HIDE_REST_OF_RUN } from "../../shared/transcript";
import { displayPath, formatDiagLine, sortDiagnostics, toAbs } from "../utils";
import { changeNote } from "./diff";
import { ensureFeedbackLoaded, formatFile, MAX_FILE_BYTES, runDriver } from "./driver";

const isRebasing = (cwd: string): boolean => {
  let dir = cwd;

  for (let i = 0; i < 8; i++) {
    const dotGit = path.join(dir, ".git");

    if (fs.existsSync(dotGit)) {
      const gitDir = fs.statSync(dotGit).isFile()
        ? path.resolve(
            dir,
            fs
              .readFileSync(dotGit, "utf8")
              .replace(/^gitdir:\s*/, "")
              .trim(),
          )
        : dotGit;

      return (
        fs.existsSync(path.join(gitDir, "rebase-merge")) ||
        fs.existsSync(path.join(gitDir, "rebase-apply")) ||
        fs.existsSync(path.join(gitDir, "MERGE_HEAD")) ||
        fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"))
      );
    }

    const parent = path.dirname(dir);

    if (parent === dir) break;
    dir = parent;
  }

  return false;
};

const SKIP_PREFIXES = [
  "/tmp/",
  "/private/tmp/",
  "/var/folders/",
  "/private/var/folders/",
  `${os.tmpdir()}${path.sep}`,
];

const isScratchPath = (abs: string): boolean => {
  const real = (() => {
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  })();

  return SKIP_PREFIXES.some((p) => abs.startsWith(p) || real.startsWith(p));
};

const isIgnoredPath = (abs: string, cwd: string): boolean => {
  const rel = path.relative(cwd, abs);

  if (!rel || rel.startsWith("..")) return false;

  return rel
    .split(path.sep)
    .some((seg) =>
      [
        "node_modules",
        "dist",
        "build",
        "out",
        "target",
        "vendor",
        "coverage",
        ".next",
        ".nuxt",
        ".turbo",
        ".cache",
        ".venv",
        "venv",
        "__pycache__",
        ".git",
      ].includes(seg),
    );
};

const readText = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

const PathInput = Type.Partial(
  Type.Object({
    path: Type.String(),
    file_path: Type.String(),
    filePath: Type.String(),
    filename: Type.String(),
    file: Type.String(),
  }),
);

export function registerFeedback(pi: ExtensionAPI): void {
  const touched = new Set<string>();
  let allEditsChecked = true;
  let repairFollowups = 0;
  let consecutiveMissedPasses = 0;

  pi.on("session_start", async (_event, ctx) => {
    const cwd = ctx.cwd;
    touched.clear();
    allEditsChecked = true;
    repairFollowups = 0;
    consecutiveMissedPasses = 0;
    setTimeout(() => {
      void ensureFeedbackLoaded(cwd).catch(() => {});
      void ensureFeedbackLoaded(cwd, "inline").catch(() => {});
    }, 0);
  });

  pi.on("before_agent_start", async (event) => {
    if (event.messageType !== "user") return;

    if (allEditsChecked) touched.clear();
    repairFollowups = 0;
  });

  const processFile = async (abs: string, cwd: string): Promise<string | undefined> => {
    if (!fs.existsSync(abs)) return;

    if (isScratchPath(abs)) return;

    if (!isIgnoredPath(abs, cwd)) {
      touched.add(abs);
      allEditsChecked = false;
    }

    return withFileMutationQueue(abs, async () => {
      try {
        const before = fs.readFileSync(abs, "utf8");

        if (Buffer.byteLength(before) > MAX_FILE_BYTES) return;

        if (!(await formatFile(abs, cwd))) return;
        const after = fs.readFileSync(abs, "utf8");

        if (after === before) return;

        return changeNote(before, after, displayPath(abs, cwd));
      } catch {
        return;
      }
    });
  };

  pi.on("tool_result", async (event, ctx) => {
    if (event.isError) return;

    if (!["edit", "write"].includes(event.toolName) || !Value.Check(PathInput, event.input)) return;

    const { input } = event;
    const target = input.path || input.file_path || input.filePath || input.filename || input.file;

    if (!target) return;
    const note = await processFile(toAbs(target, ctx.cwd), ctx.cwd);

    if (note) return { content: [...event.content, { type: "text", text: note }] };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "completed") return;

    if (touched.size === 0 || repairFollowups >= 2) return;
    const projectCwd = ctx.cwd;

    if (isRebasing(projectCwd)) return;
    const files = Array.from(touched);
    const before = files.map(readText);
    const result = await runDriver(files, projectCwd);

    if (!result) {
      if (++consecutiveMissedPasses >= 2) {
        allEditsChecked = true;
        consecutiveMissedPasses = 0;
      }

      return;
    }

    consecutiveMissedPasses = 0;
    allEditsChecked = true;

    const changed = files
      .flatMap((file, i) => {
        const was = before[i];
        const now = readText(file);

        return was === undefined || now === undefined || was === now
          ? []
          : [changeNote(was, now, displayPath(file, projectCwd))];
      })
      .join("\n\n");

    const diagnostics = sortDiagnostics(
      result.diagnostics.filter((d) => d.severity === "error" || d.severity === "warn"),
    );

    if (diagnostics.length === 0) {
      touched.clear();

      if (!changed) return;

      return {
        entries: [
          ...event.entries,
          {
            type: "custom_message",
            customType: "lsp-feedback-changed",
            content: changed,
            display: false,
          },
        ],
      };
    }

    repairFollowups++;
    pi.events.emit(HIDE_REST_OF_RUN, undefined);

    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: "lsp-feedback-diagnostics",
          content:
            "Deterministic LSP feedback still reports diagnostics across the files touched in this task. Fix them, then finish the task. Do not delegate this repair.\n" +
            diagnostics
              .slice(0, 50)
              .map((d) => formatDiagLine(d, projectCwd))
              .join("\n") +
            (diagnostics.length > 50
              ? `\n… ${diagnostics.length - 50} more. Run lsp diagnostics on the touched files for the rest.`
              : "") +
            (changed ? `\n${changed}` : ""),
          display: false,
        },
      ],
      continue: true,
    };
  });
}
