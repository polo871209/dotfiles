import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { contentText, type JsonValue } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  getMarkdownTheme,
  parseFrontmatter,
  type ExtensionAPI,
  type SessionEntry,
  type Theme,
  type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { formatDuration } from "../shared/format";
import type { Json } from "../shared/json";
import { surviveReload } from "../shared/reload";
import { rexDoArgs } from "../shared/rex";
import { customEntries, isCustom } from "../shared/session";
import { rewriteStdout } from "../shared/stdout";
import { WORKING_FRAME_MS, workingFrames } from "../shared/working-indicator";

interface AgentConfig {
  name: string;
  description: string;
  hidden: boolean;
  tools: string[];
  packs: string[];
  appendPrompt: string;
  model?: string;
  thinking?: ThinkingLevel;
}

// pi exports the ThinkingLevel type but not its isValidThinkingLevel check.
const THINKING_LEVELS: Record<ThinkingLevel, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};

const isThinkingLevel = (value: unknown): value is ThinkingLevel =>
  typeof value === "string" && Object.hasOwn(THINKING_LEVELS, value);

const Activity = Type.Object({
  callId: Type.String(),
  tool: Type.String(),
  summary: Type.String(),
  since: Type.Number(),
});

type Activity = Static<typeof Activity>;

interface Progress {
  id?: string;
  agent: string;
  task: string;
  model: string;
  status: "running" | "done" | "failed";
  background: boolean;
  startedAt: number;
  durationMs: number;
  activity?: Activity;
  stalled?: boolean;
  output: string;
  error?: string;
}

interface RunRecord {
  id: string;
  sessionId: string;
  blockId?: string;
  resultFile?: string;
  controller: AbortController;
  progress: Progress;
  settled?: Promise<void>;
  delivered?: boolean;
  stopped?: boolean;
  stallReportedFor?: string;
  usage?: ModelUsage[];
  detach?: () => void;
  redrawRow?: () => void;
}

const STALL_MS = 5 * 60_000;
const DETACH_KEY = "ctrl+alt+b";
const NOTICE_BATCH_MS = 1_000;
const NOTICE_TYPE = "subagent-notice";

interface Notice {
  kind: "done" | "stall";
  progress: Progress;
  stall?: string;
}

interface Delivery {
  waiting: Map<string, number>;
  attentionListeners: Set<(runId: string, stall: string) => void>;
  pending: { kind: Notice["kind"]; record: RunRecord; stall?: string }[];
  timer?: ReturnType<typeof setTimeout>;
}

const delivery = surviveReload("__piSubagentDelivery", (): Delivery => ({
  waiting: new Map(),
  attentionListeners: new Set(),
  pending: [],
}));

const activityFileOf = (resultFile: string) => `${resultFile}.activity`;

const stallText = (activity: Activity): string =>
  `${activity.tool} open for ${formatDuration(Date.now() - activity.since)}${activity.summary ? `: ${activity.summary}` : ""}`;

const runsStore = surviveReload("__piSubagentRuns", () => new Map<string, RunRecord>());
const MAX_TRACKED_RUNS = 50;

function pruneRunsStore(): void {
  if (runsStore.size <= MAX_TRACKED_RUNS) return;

  for (const r of [...runsStore.values()]
    .filter((r) => r.progress.status !== "running")
    .sort((a, b) => a.progress.startedAt - b.progress.startedAt)) {
    if (runsStore.size <= MAX_TRACKED_RUNS) break;
    runsStore.delete(r.id);
  }
}

const RESULT_ENTRY_TYPE = "subagent-result";

interface ResultEntry {
  id: string;
  value: JsonValue;
}

const resultStore = surviveReload("__piSubagentResults", () => new Map<string, JsonValue>());

const RUN_ENTRY_TYPE = "subagent-run";

interface RunEntry {
  id: string;
  agent: string;
  status: Progress["status"];
  error?: string;
}

const interruptedRuns = new Map<string, RunEntry>();

type PersistedEntry = ResultEntry | RunEntry;

interface Sink {
  sessionId?: string;
  append?: (type: string, data: PersistedEntry) => void;
  appendUsage?: (record: UsageRecord) => void;
  notify?: (content: string, notices: Notice[], triggerTurn: boolean) => void;
  userAborted?: boolean;
}

const sink = surviveReload("__piSubagentSink", (): Sink => ({}));

const isWaitedOn = (runId: string) => (delivery.waiting.get(runId) ?? 0) > 0;

const stallNoticeText = (record: RunRecord, stall: string): string =>
  `subagent '${record.progress.agent}' (${record.id}) has had ${stall}. It can be legitimately slow. To intervene, call subagent_manage with action steer or stop.`;

const doneNoticeText = (record: RunRecord): string =>
  `${formatRunLine(record)}\n${runPayload(record.id, transcriptOf(record))}`;

function flushNotices(): void {
  delivery.timer = undefined;

  const pending = delivery.pending
    .splice(0)
    .filter(
      ({ kind, record }) =>
        record.sessionId === sink.sessionId &&
        (kind === "done"
          ? !record.delivered && !isWaitedOn(record.id)
          : record.progress.status === "running"),
    );

  if (pending.length === 0) return;

  for (const { kind, record } of pending) if (kind === "done") record.delivered = true;
  const finished = pending.filter(({ kind }) => kind === "done").length;

  const header =
    finished === pending.length
      ? `${finished} background subagent run${finished === 1 ? "" : "s"} finished.`
      : "Background subagent update.";

  try {
    sink.notify?.(
      `${header}\n\n${pending.map(({ record, stall }) => (stall ? stallNoticeText(record, stall) : doneNoticeText(record))).join("\n\n")}`,
      pending.map(({ kind, record, stall }) => ({
        kind,
        progress: { ...record.progress },
        stall,
      })),
      !sink.userAborted,
    );
  } catch {}
}

function queueNotice(kind: Notice["kind"], record: RunRecord, stall?: string): void {
  if (!record.progress.background || record.stopped) return;

  if (isWaitedOn(record.id) || record.sessionId !== sink.sessionId) return;
  delivery.pending.push({ kind, record, stall });
  delivery.timer ??= setTimeout(flushNotices, NOTICE_BATCH_MS);
}

function reportStall(record: RunRecord, activity: Activity): void {
  if (!record.progress.background) return;
  const stall = stallText(activity);

  for (const listener of delivery.attentionListeners) listener(record.id, stall);
  queueNotice("stall", record, stall);
}

function persist(sessionId: string, type: string, data: PersistedEntry): void {
  if (sink.sessionId !== sessionId) return;

  try {
    sink.append?.(type, data);
  } catch {}
}

function persistUsage(record: RunRecord): void {
  if (sink.sessionId !== record.sessionId) return;

  try {
    for (const spent of record.usage?.splice(0) ?? [])
      sink.appendUsage?.({ kind: "subagent", note: record.progress.agent, ...spent });
  } catch {}
}

let persistResult: ((id: string, value: JsonValue) => void) | undefined;

function hydrateResultStore(entries: readonly SessionEntry[]): Map<string, RunEntry> {
  for (const entry of customEntries<ResultEntry>(entries, RESULT_ENTRY_TYPE)) {
    if (entry.data?.id) resultStore.set(entry.data.id, entry.data.value);
  }

  const lastRun = new Map<string, RunEntry>();

  for (const entry of customEntries<RunEntry>(entries, RUN_ENTRY_TYPE)) {
    if (entry.data?.id) lastRun.set(entry.data.id, entry.data);
  }

  interruptedRuns.clear();

  for (const run of lastRun.values()) {
    const lost = run.status === "running" || run.error === INTERRUPTED_ERROR;

    if (lost && !runsStore.has(run.id)) interruptedRuns.set(run.id, run);
  }

  return lastRun;
}

const INTERRUPTED_ERROR =
  "interrupted: pi stopped while this run was in progress, so its work may be partial. Start a new run if the answer is still needed.";

function interruptedValue(run: RunEntry): Static<typeof RunValueSchema> {
  return {
    id: run.id,
    agent: run.agent,
    status: "failed",
    output: "",
    error: INTERRUPTED_ERROR,
  };
}

function capReturnedOutput(text: string, id: string): string {
  const bytes = Buffer.byteLength(text, "utf-8");

  if (bytes <= MAX_OUTPUT_BYTES) return text;
  const head = Buffer.from(text, "utf-8").subarray(0, MAX_OUTPUT_BYTES).toString("utf-8");
  const shown = head.slice(0, Math.max(head.lastIndexOf("\n"), 0)) || head;
  const file = path.join(os.tmpdir(), `pi-subagent-output-${id}.md`);

  try {
    fs.writeFileSync(file, text, { mode: 0o600 });
  } catch (err) {
    return `${shown}\n\n[output cut at ${MAX_OUTPUT_BYTES / 1024} KB of ${Math.ceil(bytes / 1024)} KB, and the full text could not be saved: ${String(err)}]`;
  }

  const shownLines = shown.split("\n").length;

  return `${shown}\n\n[output cut at line ${shownLines} of ${text.split("\n").length}. The full ${Math.ceil(bytes / 1024)} KB is at ${file}. Read it with offset ${shownLines + 1} for the rest.]`;
}

function extractResultBlock(text: string, id: string) {
  let hit: { value: JsonValue; index: number } | undefined;

  for (const m of text.matchAll(/```result-json\s*\n([\s\S]*?)\n```/g)) {
    try {
      hit = { value: JSON.parse(m[1]!), index: m.index };
    } catch {}
  }

  if (!hit) return { text, captured: false };
  resultStore.set(id, hit.value);
  persistResult?.(id, hit.value);

  return { text: text.slice(0, hit.index).trimEnd(), captured: true };
}

function getByPath(value: JsonValue | undefined, path: string | undefined) {
  let cur = value;

  for (const key of (path ?? "").split(".").filter(Boolean)) {
    if (cur === null || !(cur instanceof Object)) return undefined;
    cur = cur instanceof Array ? cur[Number(key)] : cur[key];
  }

  return cur;
}

const RunValueSchema = Type.Object({
  id: Type.String(),
  agent: Type.String(),
  status: Type.Enum(["running", "done", "failed"]),
  output: Type.String(),
  result: Type.Optional(
    Type.Unsafe<JsonValue>(Type.Unknown({ description: "Parsed result-json block, when present" })),
  ),
  error: Type.Optional(Type.String()),
});

type RunValue = Static<typeof RunValueSchema>;

function runValue(p: Progress, fieldPath?: string): RunValue {
  const id = p.id ?? "";
  const value: RunValue = { id, agent: p.agent, status: p.status, output: p.output };
  const stored = resultStore.get(id);

  if (stored !== undefined) value.result = getByPath(stored, fieldPath);

  if (p.error) value.error = p.error;

  return value;
}

const ManageValueSchema = Type.Object({
  outcome: Type.Optional(
    Type.Enum(["finished", "timeout", "aborted", "attention"], {
      description: "wait only",
    }),
  ),
  runs: Type.Array(RunValueSchema),
});

const manageValue = (v: Static<typeof ManageValueSchema>): JsonValue => v;

const AGENTS_DIR = path.join(getAgentDir(), "agents");
const MAX_OUTPUT_BYTES = 8 * 1024;
const DEFAULT_MAX_DURATION_MS = 3_600_000;
const DEFAULT_WAIT_TIMEOUT_MS = DEFAULT_MAX_DURATION_MS + 60_000;

const REX_SCRIPT = path.join(import.meta.dirname, "rex.lua");

function rexScript<S extends TSchema>(
  args: Json,
  schema: S,
  options: { signal?: AbortSignal } = {},
): Promise<Static<S>> {
  return new Promise((resolve, reject) => {
    const child = spawn("rex", rexDoArgs(REX_SCRIPT, args), {
      signal: options.signal,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let result: unknown;
    let stderr = "";
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.trim()) return;

      try {
        result = JSON.parse(line);
      } catch {
        child.kill();
        reject(new Error(`rex do printed non-JSON output: ${line}`));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(stderr.trim() || `rex do exited with ${code}`));
      else if (Value.Check(schema, result)) resolve(result);
      else reject(new Error(`rex do printed an unexpected result: ${JSON.stringify(result)}`));
    });
  });
}

let panelChain: Promise<unknown> = Promise.resolve();

function withPanelLock<T>(fn: () => Promise<T>): Promise<T> {
  const result = panelChain.then(fn, fn);
  panelChain = result.then(
    () => undefined,
    () => undefined,
  );

  return result;
}

const closePanes = (blockIds: string[], files: string[] = []) =>
  withPanelLock(() => rexScript({ op: "close", block_ids: blockIds, files }, Type.Unknown())).catch(
    () => undefined,
  );

const listField = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

const AgentIdentity = Type.Object({ name: Type.String(), description: Type.String() });

const AgentFrontmatter = Type.Object({
  name: Type.String(),
  description: Type.String(),
  hidden: Type.Optional(Type.Boolean()),
  tools: Type.Optional(Type.String()),
  packs: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  thinking: Type.Optional(Type.String()),
});

function loadAgents(): AgentConfig[] {
  if (!fs.existsSync(AGENTS_DIR)) return [];
  const out: AgentConfig[] = [];

  for (const entry of fs.readdirSync(AGENTS_DIR)) {
    if (!entry.endsWith(".md")) continue;
    let content: string;

    try {
      content = fs.readFileSync(path.join(AGENTS_DIR, entry), "utf-8");
    } catch {
      continue;
    }

    const { frontmatter, body } = parseFrontmatter(content);

    if (!Value.Check(AgentIdentity, frontmatter)) continue;

    if (!Value.Check(AgentFrontmatter, frontmatter)) {
      const [error] = Value.Errors(AgentFrontmatter, frontmatter);

      throw new Error(`${entry}: ${error?.instancePath.slice(1)} ${error?.message}`);
    }

    const { model, thinking } = frontmatter;

    if (thinking !== undefined && !isThinkingLevel(thinking))
      throw new Error(
        `${entry}: thinking must be one of ${Object.keys(THINKING_LEVELS).join(", ")}`,
      );
    out.push({
      name: frontmatter.name,
      description: frontmatter.description,
      hidden: frontmatter.hidden === true,
      tools: listField(frontmatter.tools),
      packs: listField(frontmatter.packs),
      appendPrompt: body.trim(),
      model,
      thinking,
    });
  }

  return out;
}

const headTruncate = (s: string, maxBytes: number): string => {
  const buf = Buffer.from(s, "utf-8");

  if (buf.length <= maxBytes) return s;

  return buf.subarray(0, maxBytes).toString("utf-8") + "\n…(truncated)";
};

const fitLine = (text: string, maxWidth: number): string =>
  truncateToWidth(text.replace(/\r?\n/g, " "), maxWidth);

const SubagentParams = Type.Object({
  agent: Type.String({
    description:
      "Agent route from the Routes list, or the exact agent name a skill or instruction gives.",
  }),
  task: Type.String({
    description:
      "Self-contained brief: scope, paths, constraints, completion criteria, and expected report. " +
      "No session history carries over.",
  }),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Return a run id at once and deliver the result later as a message, for work that runs alongside yours.",
    }),
  ),
});

const statusIcon = (theme: Theme, p: Progress): string => {
  if (p.status === "running" && p.background) return theme.fg("muted", "•");

  if (p.status === "running") {
    const frames = workingFrames(theme);

    return frames[Math.floor(Date.now() / WORKING_FRAME_MS) % frames.length]!;
  }

  if (p.status === "failed") return theme.fg("error", "✗");

  return theme.fg("success", "✓");
};

const pendingProgress = (args: Partial<Static<typeof SubagentParams>>): Progress => ({
  agent: args.agent ?? "",
  task: args.task ?? "",
  model: "",
  status: "running",
  background: args.background === true,
  startedAt: 0,
  durationMs: 0,
  output: "",
});

const renderProgressComponent = (
  p: Progress,
  theme: Theme,
  width: number,
  expanded: boolean,
  keyText: (keybinding: "app.tools.expand") => string,
) => {
  const c = new Container();
  const running = p.status === "running";
  const starting = p.startedAt === 0;

  const facts = [
    p.model.split("/").at(-1) ?? "",
    starting
      ? "starting"
      : running && p.background
        ? "in background"
        : formatDuration(p.durationMs),
  ].filter(Boolean);

  const activity =
    running && p.activity
      ? ` · ${theme.fg(p.stalled ? "warning" : "dim", stallText(p.activity))}`
      : "";

  c.addChild(
    new Text(
      fitLine(
        `${statusIcon(theme, p)} ${theme.fg("toolTitle", theme.bold(p.agent))} ${theme.fg("dim", facts.join(" · "))}${activity}`,
        width,
      ),
      0,
      0,
    ),
  );
  const task = p.task.trim().split("\n", 1)[0] ?? "";

  if (task) c.addChild(new Text(fitLine(theme.fg("dim", `  ${task}`), width), 0, 0));

  if (running && !p.background && !starting)
    c.addChild(new Text(theme.fg("dim", `  ${DETACH_KEY} to move to background`), 0, 0));

  if (p.error) {
    c.addChild(new Spacer(1));
    c.addChild(new Text(theme.fg("error", `  ${p.error}`), 0, 0));
  }

  if (p.status !== "running" && p.output) {
    c.addChild(new Spacer(1));

    if (expanded) {
      c.addChild(new Markdown(p.output, 0, 0, getMarkdownTheme()));
    } else {
      const lines = p.output.split("\n").length;
      c.addChild(
        new Text(
          theme.fg(
            "dim",
            `  ${lines} line${lines === 1 ? "" : "s"} (${keyText("app.tools.expand")} to expand)`,
          ),
          0,
          0,
        ),
      );
    }
  }

  return c;
};

const padded = (outputPad: number, build: (width: number) => Container) => ({
  render: (width: number) => {
    const box = new Box(outputPad, 0);
    box.addChild(build(width - 2 * outputPad));

    return box.render(width);
  },
  invalidate: () => {},
});

const initialProgress = (
  agent: AgentConfig,
  task: string,
  model: string,
  background: boolean,
): Progress => ({
  agent: agent.name,
  task,
  model,
  status: "running",
  background,
  startedAt: Date.now(),
  durationMs: 0,
  output: "",
});

const MANAGE_ACTIONS = ["wait", "result", "steer", "stop"] as const;

const ManageParams = Type.Object({
  action: Type.Enum(MANAGE_ACTIONS, {
    description:
      "wait: block until the given runs (or all running ones) finish or one needs attention, then return each one's output. result: re-read a finished run's output later. steer: send follow-up text into the run. stop: abort the run.",
  }),
  id: Type.Optional(
    Type.String({
      description:
        "Run id as printed by the subagent call. Required for result, steer, stop. wait and result take a comma-separated list. For wait, omit it to cover every running run.",
    }),
  ),
  timeoutSeconds: Type.Optional(
    Type.Number({
      description:
        "wait only: give up after this many seconds and report what is still running. Default waits for the runs' own duration cap.",
    }),
  ),
  path: Type.Optional(
    Type.String({
      description:
        'result only: dot path into captured result-json, e.g. "findings.0.path". Omit it for the whole object.',
    }),
  ),
  message: Type.Optional(Type.String({ description: "steer only: follow-up text." })),
});

const formatRunLine = (r: RunRecord): string => {
  const p = r.progress;

  return `${r.id}  [${p.status}]  ${p.agent}  ${formatDuration(
    p.status === "running" ? Date.now() - p.startedAt : p.durationMs,
  )}${p.status === "running" && p.activity ? `  — ${stallText(p.activity)}` : ""}${p.error ? `  — ${p.error}` : ""}`;
};

const runPayload = (id: string, transcript: string, fieldPath?: string): string => {
  if (resultStore.has(id)) {
    const value = getByPath(resultStore.get(id), fieldPath);

    if (value === undefined) return `(no field "${fieldPath}" in the result-json of ${id})`;

    return headTruncate(JSON.stringify(value), MAX_OUTPUT_BYTES);
  }

  return transcript || "(no output)";
};

const transcriptOf = (r: RunRecord): string => r.progress.output || r.progress.error || "";

const SpentUsage = Type.Object({
  input: Type.Number(),
  output: Type.Number(),
  cacheRead: Type.Number(),
  cacheWrite: Type.Number(),
  totalTokens: Type.Number(),
  cost: Type.Object({
    input: Type.Number(),
    output: Type.Number(),
    cacheRead: Type.Number(),
    cacheWrite: Type.Number(),
    total: Type.Number(),
  }),
});

type SpentUsage = Static<typeof SpentUsage>;

const ModelUsage = Type.Object({
  provider: Type.String(),
  model: Type.String(),
  usage: SpentUsage,
});

type ModelUsage = Static<typeof ModelUsage>;

const addUsage = (a: SpentUsage, b: SpentUsage): SpentUsage => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  totalTokens: a.totalTokens + b.totalTokens,
  cost: {
    input: a.cost.input + b.cost.input,
    output: a.cost.output + b.cost.output,
    cacheRead: a.cost.cacheRead + b.cost.cacheRead,
    cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
    total: a.cost.total + b.cost.total,
  },
});

function usageByModel(entries: readonly SessionEntry[]): ModelUsage[] {
  const byModel = new Map<string, ModelUsage>();

  for (const entry of entries) {
    const spent =
      entry.type === "usage"
        ? entry
        : entry.type === "message" && entry.message.role === "assistant"
          ? entry.message
          : undefined;

    if (!spent) continue;
    const key = `${spent.provider}/${spent.model}`;
    const prior = byModel.get(key)?.usage;
    byModel.set(key, {
      provider: spent.provider,
      model: spent.model,
      usage: prior ? addUsage(prior, spent.usage) : spent.usage,
    });
  }

  return [...byModel.values()];
}

const WatchOutcome = Type.Object({
  state: Type.Union([
    Type.Literal("done"),
    Type.Literal("error"),
    Type.Literal("blocked"),
    Type.Literal("timeout"),
    Type.Literal("closed"),
  ]),
  msg: Type.Optional(Type.String()),
  output: Type.Optional(Type.String()),
  usage: Type.Optional(Type.Array(ModelUsage)),
});

type WatchOutcome = Static<typeof WatchOutcome>;

function readActivity(file: string): Activity | undefined {
  try {
    const activity = JSON.parse(fs.readFileSync(file, "utf-8"));

    return Value.Check(Activity, activity) ? activity : undefined;
  } catch {
    return undefined;
  }
}

function tick(record: RunRecord, activityFile: string): void {
  const { progress } = record;
  progress.durationMs = Date.now() - progress.startedAt;
  progress.activity = readActivity(activityFile);
  progress.stalled =
    progress.activity !== undefined && Date.now() - progress.activity.since >= STALL_MS;

  if (
    progress.stalled &&
    progress.activity &&
    record.stallReportedFor !== progress.activity.callId
  ) {
    record.stallReportedFor = progress.activity.callId;
    reportStall(record, progress.activity);
  }
}

async function runInRex(
  agent: AgentConfig,
  task: string,
  model: string | undefined,
  thinking: string | undefined,
  cwd: string,
  record: RunRecord,
  trusted: boolean,
  onTick: () => void,
): Promise<{
  content: { type: "text"; text: string }[];
  details: Progress;
  isError?: boolean;
}> {
  const { progress, id: target } = record;
  const { signal } = record.controller;
  const resultFile = path.join(os.tmpdir(), `pi-subagent-result-${target}.txt`);
  const activityFile = activityFileOf(resultFile);
  record.resultFile = resultFile;

  const command = [
    "env",
    "PI_IS_SUBAGENT=1",
    `PI_SUBAGENT_RESULT_FILE=${resultFile}`,
    ...(agent.packs.length > 0 ? [`PI_SKILL_PACKS=${agent.packs.join(",")}`] : []),
    "pi",
    "--no-session",
    "--name",
    agent.name,
    "--no-mcp",
    "--no-skills",
    ...(agent.appendPrompt ? ["--append-system-prompt", agent.appendPrompt] : []),
    trusted ? "--approve" : "--no-approve",
    ...(agent.tools.length > 0 ? ["--tools", agent.tools.join(",")] : []),
    "--exclude-tools",
    "ask_user_question",
    ...(model ? ["--model", model] : []),
    ...(thinking ? ["--thinking", thinking] : []),
    "--",
    // pi reads a leading @ as a file to attach and a leading / as a command.
    /^[@/]/.test(task) ? ` ${task}` : task,
  ];

  const fail = (error: string, text = `subagent '${agent.name}' ${error}`) => {
    progress.status = "failed";
    progress.error = error;

    return {
      content: [{ type: "text" as const, text }],
      details: { ...progress },
      isError: true,
    };
  };

  let blockId: string;

  try {
    ({ block_id: blockId } = await withPanelLock(() =>
      rexScript(
        { op: "open", label: target, cwd, command },
        Type.Object({ block_id: Type.String() }),
      ),
    ));
  } catch (err) {
    return fail(`failed — could not open a Rex pane: ${String(err)}`);
  }

  record.blockId = blockId;

  const ticker = setInterval(() => {
    tick(record, activityFile);
    onTick();
  }, WORKING_FRAME_MS);

  const stopTicking = () => {
    clearInterval(ticker);
    progress.activity = undefined;
    progress.stalled = undefined;
  };

  const childFiles = [activityFile, `${activityFile}.tmp`];
  let outcome: WatchOutcome;

  try {
    outcome = await rexScript(
      {
        op: "watch",
        block_id: blockId,
        result_file: resultFile,
        timeout: DEFAULT_MAX_DURATION_MS / 1000,
      },
      WatchOutcome,
      { signal },
    );
  } catch (err) {
    progress.durationMs = Date.now() - progress.startedAt;
    await closePanes([blockId], [resultFile, ...childFiles]);

    return fail(
      record.stopped
        ? "stopped by subagent_manage"
        : signal.aborted
          ? "aborted by parent"
          : `lost the Rex pane: ${String(err)}`,
    );
  } finally {
    stopTicking();
  }

  progress.durationMs = Date.now() - progress.startedAt;
  record.usage = outcome.usage;

  if (outcome.state === "timeout") {
    await closePanes([blockId], [resultFile, ...childFiles]);

    return fail(`timed out after ${formatDuration(DEFAULT_MAX_DURATION_MS)} (wall clock)`);
  }

  const extracted = extractResultBlock((outcome.output ?? "").trim(), target);
  let finalText = capReturnedOutput(extracted.text, target);

  if (extracted.captured) {
    finalText += `\n\n[result-json cached as ${target}. Read it later with subagent_manage (action: result).]`;
  }

  progress.output = finalText;

  if (outcome.state === "blocked") {
    return fail(
      "subagent pane is blocked — needs manual attention (left open for review)",
      `subagent '${agent.name}' is blocked in Rex pane ${target} — check it directly.\n${finalText}`,
    );
  }

  await closePanes([blockId], childFiles);

  if (outcome.state === "error") {
    return fail(
      `failed: ${outcome.msg ?? "the run stopped on an error"}`,
      `subagent '${agent.name}' failed: ${outcome.msg ?? "the run stopped on an error"}\n${finalText}`,
    );
  }

  if (outcome.state === "closed" && !finalText) {
    return fail("pane closed before the run finished");
  }

  progress.status = "done";

  return {
    content: [{ type: "text", text: runPayload(target, finalText) }],
    details: { ...progress },
  };
}

const CallSubject = Type.Partial(
  Type.Object({
    command: Type.String(),
    path: Type.String(),
    pattern: Type.String(),
    query: Type.String(),
    url: Type.String(),
  }),
);

const describeCall = (args: Static<typeof CallSubject>): string => {
  for (const value of [args.command, args.path, args.pattern, args.query, args.url]) {
    if (value?.trim()) return value.trim().split("\n", 1)[0]!.slice(0, 80);
  }

  return "";
};

function registerChildReporter(pi: ExtensionAPI): void {
  const file = process.env.PI_SUBAGENT_RESULT_FILE;

  if (!file) return;
  const activityFile = activityFileOf(file);
  const openCalls = new Map<string, Activity>();

  const writeActivity = () => {
    const oldest = openCalls.values().next().value;

    try {
      if (!oldest) {
        fs.rmSync(activityFile, { force: true });

        return;
      }

      fs.writeFileSync(`${activityFile}.tmp`, JSON.stringify(oldest), {
        mode: 0o600,
      });
      fs.renameSync(`${activityFile}.tmp`, activityFile);
    } catch {}
  };

  pi.on("tool_execution_start", (event) => {
    if (event.parentToolCallId) return;
    openCalls.set(event.toolCallId, {
      callId: event.toolCallId,
      tool: event.toolName,
      summary: Value.Check(CallSubject, event.args) ? describeCall(event.args) : "",
      since: Date.now(),
    });
    writeActivity();
  });
  pi.on("tool_execution_end", (event) => {
    if (openCalls.delete(event.toolCallId)) writeActivity();
  });
  pi.on("agent_settled", async (event, ctx) => {
    try {
      const branch = ctx.sessionManager.getBranch();

      const lastReply = branch
        .flatMap((e) => (e.type === "message" && e.message.role === "assistant" ? [e.message] : []))
        .at(-1);

      const output = (lastReply && contentText(lastReply.content).trim()) || undefined;
      const spent = usageByModel(ctx.sessionManager.getEntries());
      const usage = spent.length > 0 ? spent : undefined;

      const result: Omit<WatchOutcome, "state"> & { state: "done" | "error" } =
        event.aborted || lastReply?.stopReason === "aborted"
          ? { state: "error", msg: "aborted in the pane", output, usage }
          : lastReply?.stopReason === "error"
            ? {
                state: "error",
                msg: lastReply.errorMessage?.split("\n", 1)[0],
                output,
                usage,
              }
            : { state: "done", output, usage };

      fs.writeFileSync(`${file}.tmp`, JSON.stringify(result), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch {}
  });
}

const ESC = "\x1b";

function hideRunStateFromRex(): void {
  rewriteStdout((chunk) =>
    chunk
      .split(ESC)
      .map((part) =>
        part.replace(/^\]7501;state=(?:idle|working|done|error)\b/, "]7501;state=clear"),
      )
      .join(ESC),
  );
}

export default function (pi: ExtensionAPI) {
  if (process.env.PI_IS_SUBAGENT === "1") {
    hideRunStateFromRex();
    registerChildReporter(pi);

    return;
  }

  if (!process.env.REX_BLOCK) return;

  sink.append = (type, data) => pi.appendEntry(type, data);
  sink.appendUsage = (record) => pi.appendUsage(record);
  sink.notify = (content, notices, triggerTurn) =>
    pi.sendMessage<Notice[]>(
      { customType: NOTICE_TYPE, content, display: true, details: notices },
      { triggerTurn, deliverAs: "steer" },
    );
  pi.on("agent_start", () => {
    sink.userAborted = false;
  });
  pi.on("agent_settled", (event) => {
    sink.userAborted = event.aborted;
  });
  pi.registerMessageRenderer<Notice[]>(NOTICE_TYPE, (message, options, theme) => ({
    render: (width: number) => {
      const box = new Box(options.outputPad, 1, (t) => theme.bg("customMessageBg", t));

      for (const notice of message.details ?? [])
        box.addChild(
          notice.stall
            ? new Text(
                `${theme.fg("warning", "\u26a0")} ${theme.fg("toolTitle", theme.bold(notice.progress.agent))} ${theme.fg("warning", notice.stall)}`,
                0,
                0,
              )
            : renderProgressComponent(
                notice.progress,
                theme,
                width - 2 * options.outputPad,
                options.expanded,
                options.keyText,
              ),
        );

      return box.render(width);
    },
    invalidate: () => {},
  }));
  pi.registerShortcut(DETACH_KEY, {
    description: "Move running foreground subagents to the background",
    handler: (ctx) => {
      const detachable = [...runsStore.values()].filter((record) => record.detach !== undefined);

      if (detachable.length === 0) {
        ctx.ui.notify("No foreground subagent is running");

        return;
      }

      for (const record of detachable) record.detach?.();
    },
  });
  persistResult = (id, value) => {
    const sessionId = runsStore.get(id)?.sessionId;

    if (sessionId) persist(sessionId, RESULT_ENTRY_TYPE, { id, value });
  };

  const offerManage = () => {
    const active = pi.getActiveTools();

    if (!active.includes("subagent_manage")) pi.setActiveTools([...active, "subagent_manage"]);
  };

  pi.on("session_start", async (event, ctx) => {
    sink.sessionId = ctx.sessionManager.getSessionId();
    sink.userAborted = false;

    if (event.reason !== "startup" && event.reason !== "reload")
      for (const id of resultStore.keys()) if (!runsStore.has(id)) resultStore.delete(id);
    const branch = ctx.sessionManager.getBranch();
    const lastRun = hydrateResultStore(branch);

    const sessionId = ctx.sessionManager.getSessionId();

    for (const record of runsStore.values()) {
      const finishedWhileAway =
        record.sessionId === sessionId &&
        record.progress.status !== "running" &&
        lastRun.get(record.id)?.status === "running";

      if (!finishedWhileAway) continue;
      const value = resultStore.get(record.id);

      if (value !== undefined)
        persist(record.sessionId, RESULT_ENTRY_TYPE, { id: record.id, value });
      persist(record.sessionId, RUN_ENTRY_TYPE, {
        id: record.id,
        agent: record.progress.agent,
        status: record.progress.status,
        error: record.progress.error,
      });
      persistUsage(record);
      queueNotice("done", record);
    }

    const lost = [...interruptedRuns.values()].filter((run) => run.status === "running");

    if (lost.length > 0) {
      for (const run of lost)
        persist(sessionId, RUN_ENTRY_TYPE, {
          ...run,
          status: "failed",
          error: INTERRUPTED_ERROR,
        });
      const names = lost.map((run) => `${run.id} (${run.agent})`).join(", ");
      pi.sendMessage(
        {
          customType: "subagent-interrupted",
          content: `Subagent runs ${names}: ${INTERRUPTED_ERROR}`,
          display: false,
        },
        { deliverAs: "nextTurn" },
      );
      ctx.ui.notify(
        `pi stopped during subagent runs ${names}. Their work may be partial.`,
        "warning",
      );
    }

    if (branch.some((e) => isCustom(e, RUN_ENTRY_TYPE) || isCustom(e, RESULT_ENTRY_TYPE)))
      offerManage();
  });
  pi.on("session_shutdown", (event) => {
    if (event.reason !== "quit") return;

    const running = [...runsStore.values()].filter(
      (record) => record.progress.status === "running",
    );

    for (const record of running) record.controller.abort();
    const blockIds = running.flatMap((record) => record.blockId ?? []);

    if (blockIds.length === 0) return;

    try {
      execFileSync(
        "rex",
        rexDoArgs(REX_SCRIPT, {
          op: "close",
          block_ids: blockIds,
          files: running.flatMap((record) =>
            record.resultFile ? [record.resultFile, activityFileOf(record.resultFile)] : [],
          ),
        }),
        { timeout: 5_000 },
      );
    } catch {}
  });

  const agents = loadAgents();

  if (agents.length === 0) return;

  pi.registerTool<typeof SubagentParams, Progress | undefined>({
    name: "subagent",
    label: "Subagent",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      `Delegate work that needs a context of its own to an isolated agent. Do the rest in the main thread. Independent calls run in parallel.\n\n` +
      `Routes:\n${agents
        .filter((a) => !a.hidden)
        .map((a) => {
          const summary = a.description.replace(/\s+/g, " ").trim();

          return `  ${a.name}: ${summary.length > 140 ? `${summary.slice(0, 137)}…` : summary}`;
        })
        .join("\n")}\n\n` +
      "A background run's result arrives as a message when it finishes, so end the turn when nothing else is left to do.\n\n" +
      "For a compact hand-back, tell the subagent to end with a fenced ```result-json ... ``` block: the result returns it, and subagent_manage (action: result, path) pulls one field.",
    parameters: SubagentParams,
    outputSchema: RunValueSchema,
    renderShell: "self",

    renderCall(args, theme, context) {
      if (context.executionStarted) return { render: () => [], invalidate() {} };
      const p = pendingProgress(args);

      return padded(context.outputPad, (width) =>
        renderProgressComponent(p, theme, width, false, context.keyText),
      );
    },

    renderResult(result, options, theme, context) {
      const record = result.details?.id ? runsStore.get(result.details.id) : undefined;

      if (record?.progress.background) record.redrawRow = context.invalidate;

      const p = record?.progress.background
        ? record.progress
        : (result.details ?? pendingProgress(context.args));

      return padded(context.outputPad, (width) =>
        renderProgressComponent(p, theme, width, options.expanded, context.keyText),
      );
    },

    async execute(_toolCallId, args, signal, onUpdate, ctx) {
      const agent = agents.find((a) => a.name === args.agent);

      if (!agent)
        throw new Error(
          `Unknown agent '${args.agent}'. Routes: ${agents
            .filter((a) => !a.hidden)
            .map((a) => a.name)
            .join(", ")}.`,
        );
      const registered = pi.getAllTools().map((tool) => tool.name);

      const unknownTools = agent.tools.filter((entry) => {
        const pattern = new RegExp(
          `^${entry
            .split("*")
            .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
            .join(".*")}$`,
        );

        return !registered.some((name) => pattern.test(name));
      });

      if (unknownTools.length > 0)
        throw new Error(
          `agent '${agent.name}' lists tools that no extension registers: ${unknownTools.join(", ")}. Fix the tools line of this agent in ${AGENTS_DIR}.`,
        );
      const commands = new Set(pi.getCommands().map((c) => c.name));
      const unknownPacks = agent.packs.filter((pack) => !commands.has(pack));

      if (unknownPacks.length > 0)
        throw new Error(
          `agent '${agent.name}' lists skill packs that no extension registers: ${unknownPacks.join(", ")}. Fix the packs line of this agent in ${AGENTS_DIR}.`,
        );

      const model =
        agent.model ??
        (ctx.model?.provider === "anthropic" ? "anthropic/claude-sonnet-5-5" : undefined) ??
        (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);

      const target = `sub-${agent.name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

      const progress = initialProgress(
        agent,
        args.task,
        model ?? "default",
        args.background === true,
      );

      progress.id = target;

      const controller = new AbortController();
      const abortWithParent = () => controller.abort();

      if (signal && !args.background) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", abortWithParent, { once: true });
      }

      const sessionId = ctx.sessionManager.getSessionId();
      const record: RunRecord = { id: target, sessionId, controller, progress };
      runsStore.set(target, record);
      offerManage();
      pruneRunsStore();
      persist(sessionId, RUN_ENTRY_TYPE, {
        id: target,
        agent: agent.name,
        status: "running",
      } satisfies RunEntry);

      const runPromise = runInRex(
        agent,
        args.task,
        model,
        agent.thinking ?? pi.getThinkingLevel(),
        ctx.cwd,
        record,
        ctx.isProjectTrusted(),
        () => {
          if (progress.background) record.redrawRow?.();
          else onUpdate?.({ content: [], details: { ...progress } });
        },
      );

      record.settled = runPromise
        .then(
          () => undefined,
          (err) => {
            progress.status = "failed";
            progress.error = String(err);
          },
        )
        .then(() =>
          persist(sessionId, RUN_ENTRY_TYPE, {
            id: target,
            agent: agent.name,
            status: progress.status,
            error: progress.error,
          } satisfies RunEntry),
        )
        .then(() => {
          persistUsage(record);
          record.redrawRow?.();
          queueNotice("done", record);
        });

      const backgroundReceipt = (how: string) => ({
        content: [
          {
            type: "text" as const,
            text: `subagent '${agent.name}' ${how}, id ${target}. Its result arrives as a message when it finishes. Carry on with other work, or end the turn if nothing is left. Call subagent_manage (action: wait) only when your next step needs the result sooner.`,
          },
        ],
        details: { ...progress },
        structuredContent: runValue(progress),
      });

      if (args.background) return backgroundReceipt("running in background");

      const detached = new Promise<"detached">((resolve) => {
        record.detach = () => {
          record.detach = undefined;
          record.stallReportedFor = undefined;
          progress.background = true;
          signal?.removeEventListener("abort", abortWithParent);
          resolve("detached");
        };
      });

      const finished = await Promise.race([runPromise, detached]);
      record.detach = undefined;

      if (finished === "detached")
        return backgroundReceipt("was moved to the background by the user");

      return { ...finished, structuredContent: runValue(progress) };
    },
  });

  pi.registerTool<typeof ManageParams, undefined>({
    name: "subagent_manage",
    label: "Subagent Manage",
    exposure: "deferred",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    description:
      "Inspect or control background subagent runs started this session. A foreground run already returned its output, and a background run's output arrives as a message when it finishes, so neither needs a call here.\n\n" +
      "WRONG: sleep in a shell, or call wait or result for output a message already delivered. Each spends a turn on information you already have.\n" +
      "RIGHT: keep working or end the turn. Call wait only when your next step needs a background result before its message arrives.",
    parameters: ManageParams,
    outputSchema: ManageValueSchema,
    async execute(_toolCallId, { action, id, path: fieldPath, message, timeoutSeconds }, signal) {
      const fail = (text: string) => ({
        content: [{ type: "text" as const, text }],
        details: undefined,
        isError: true,
      });

      if (action === "wait") {
        const wanted = listField(id);

        const interrupted = wanted
          .filter((runId) => !runsStore.has(runId))
          .map((runId) => interruptedRuns.get(runId))
          .filter((run): run is RunEntry => run !== undefined);

        const unknown = wanted.filter(
          (runId) => !runsStore.has(runId) && !interruptedRuns.has(runId),
        );

        if (unknown.length > 0) {
          return fail(
            `subagent_manage: no tracked run with id ${unknown.map((u) => `"${u}"`).join(", ")}`,
          );
        }

        const records =
          wanted.length > 0
            ? wanted.flatMap((runId) => runsStore.get(runId) ?? [])
            : [...runsStore.values()].filter(
                (r) => r.progress.status === "running" && r.sessionId === sink.sessionId,
              );

        if (records.length === 0 && interrupted.length > 0) {
          return {
            content: [
              {
                type: "text",
                text: interrupted
                  .map((r) => `${r.id}  [interrupted]  ${r.agent}`)
                  .concat(INTERRUPTED_ERROR)
                  .join("\n"),
              },
            ],
            details: undefined,
            isError: true,
            structuredContent: manageValue({
              outcome: "finished",
              runs: interrupted.map(interruptedValue),
            }),
          };
        }

        if (records.length === 0) {
          return {
            content: [{ type: "text", text: "No subagent runs to wait for." }],
            details: undefined,
            structuredContent: manageValue({ outcome: "finished", runs: [] }),
          };
        }

        const timeoutMs =
          timeoutSeconds && timeoutSeconds > 0 ? timeoutSeconds * 1000 : DEFAULT_WAIT_TIMEOUT_MS;

        const deliveredBefore = new Set(records.filter((r) => r.delivered).map((r) => r.id));

        for (const r of records) delivery.waiting.set(r.id, (delivery.waiting.get(r.id) ?? 0) + 1);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        let onAttention: ((runId: string, stall: string) => void) | undefined;
        let needsAttention: { record: RunRecord; stall: string } | undefined;

        const outcome = await Promise.race([
          Promise.all(records.map((r) => r.settled ?? Promise.resolve())).then(
            () => "finished" as const,
          ),
          new Promise<"timeout" | "aborted" | "attention">((resolve) => {
            if (signal?.aborted) return resolve("aborted");
            timer = setTimeout(() => resolve("timeout"), timeoutMs);
            onAbort = () => resolve("aborted");
            signal?.addEventListener("abort", onAbort, { once: true });
            onAttention = (runId, stall) => {
              const record = records.find((r) => r.id === runId);

              if (!record) return;
              needsAttention = { record, stall };
              resolve("attention");
            };

            delivery.attentionListeners.add(onAttention);
          }),
        ]);

        clearTimeout(timer);

        if (onAbort) signal?.removeEventListener("abort", onAbort);

        if (onAttention) delivery.attentionListeners.delete(onAttention);

        for (const r of records) {
          const count = (delivery.waiting.get(r.id) ?? 1) - 1;

          if (count > 0) delivery.waiting.set(r.id, count);
          else delivery.waiting.delete(r.id);

          if (r.progress.status !== "running") r.delivered = true;
        }

        return {
          content: [
            {
              type: "text",
              text: `${
                outcome === "timeout"
                  ? `Wait timed out after ${formatDuration(timeoutMs)}. The runs below keep going.`
                  : outcome === "aborted"
                    ? "Wait cancelled. The runs below keep going."
                    : outcome === "attention" && needsAttention
                      ? stallNoticeText(needsAttention.record, needsAttention.stall)
                      : `All ${records.length} run${records.length === 1 ? "" : "s"} finished; output below.`
              }\n\n${records
                .map((r) =>
                  r.progress.status === "running"
                    ? formatRunLine(r)
                    : deliveredBefore.has(r.id)
                      ? `${formatRunLine(r)}\n(output already delivered in a subagent message)`
                      : `${formatRunLine(r)}\n${runPayload(r.id, transcriptOf(r))}`,
                )
                .concat(
                  interrupted.map(
                    (r) => `${r.id}  [interrupted]  ${r.agent}\n${INTERRUPTED_ERROR}`,
                  ),
                )
                .join("\n\n")}`,
            },
          ],
          details: undefined,
          structuredContent: manageValue({
            outcome,
            runs: [
              ...records.map((r) => runValue(r.progress)),
              ...interrupted.map(interruptedValue),
            ],
          }),
        };
      }

      if (!id) {
        return fail(
          `subagent_manage: 'id' is required for action '${action}'. The id was printed by the subagent call that started the run.`,
        );
      }

      if (action === "result") {
        const blocks: string[] = [];
        const values: Static<typeof RunValueSchema>[] = [];

        for (const runId of listField(id)) {
          const run = runsStore.get(runId);

          if (!run) {
            if (resultStore.has(runId)) {
              blocks.push(`${runId}\n${runPayload(runId, "", fieldPath)}`);
              values.push({
                id: runId,
                agent: "",
                status: "done",
                output: "",
                result: getByPath(resultStore.get(runId), fieldPath),
              });
              continue;
            }

            const lost = interruptedRuns.get(runId);

            if (lost) {
              blocks.push(`${runId}  [interrupted]  ${lost.agent}\n${INTERRUPTED_ERROR}`);
              values.push(interruptedValue(lost));
              continue;
            }

            return fail(`subagent_manage: no tracked run with id "${runId}"`);
          }

          if (run.progress.status === "running") {
            return fail(
              `subagent_manage: run "${runId}" is still running. Call action 'wait' instead: it blocks and returns the output.`,
            );
          }

          blocks.push(`${formatRunLine(run)}\n${runPayload(run.id, transcriptOf(run), fieldPath)}`);
          values.push(runValue(run.progress, fieldPath));
        }

        return {
          content: [{ type: "text", text: blocks.join("\n\n") }],
          details: undefined,
          structuredContent: manageValue({ runs: values }),
        };
      }

      const record = runsStore.get(id);

      if (!record) {
        return fail(`subagent_manage: no tracked run with id "${id}"`);
      }

      if (action === "stop") {
        if (record.progress.status !== "running")
          return fail(`subagent_manage: run "${id}" is not running, cannot stop.`);
        record.stopped = true;
        record.controller.abort();

        return {
          content: [
            {
              type: "text",
              text: `subagent '${record.progress.agent}' (${id}) stop requested.`,
            },
          ],
          details: undefined,
          structuredContent: manageValue({ runs: [runValue(record.progress)] }),
        };
      }

      if (record.progress.status !== "running" || !record.blockId) {
        return fail(`subagent_manage: run "${id}" is not running, cannot steer.`);
      }

      if (!message) {
        return fail("subagent_manage: 'message' is required for action 'steer'.");
      }

      // The child's editor would run a leading / as a command and ! as bash.
      if (/^\s*[/!]/.test(message)) {
        return fail(
          "subagent_manage: a steer message must not start with '/' or '!'. Rephrase it as plain text.",
        );
      }

      try {
        await rexScript({ op: "steer", block_id: record.blockId, text: message }, Type.Unknown());
      } catch (err) {
        return fail(`subagent_manage: Rex could not paste into run "${id}": ${String(err)}`);
      }

      return {
        content: [
          {
            type: "text",
            text: `sent to subagent '${record.progress.agent}' (${id}).`,
          },
        ],
        details: undefined,
        structuredContent: manageValue({ runs: [runValue(record.progress)] }),
      };
    },
  });
}
