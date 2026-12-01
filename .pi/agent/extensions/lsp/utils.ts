import * as path from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
  type AgentToolResult,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import { errorMessage } from "../shared/error";
import { callDriver, type DriverArgs } from "./nvim";

export const capText = (full: string) => {
  const t = truncateHead(full, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });

  let text = t.content;

  if (t.truncated) {
    text += `\n\n[truncated: shown ${t.outputLines}/${t.totalLines} lines]`;
  }

  return { text, truncated: t.truncated };
};

const DriverFailure = Type.Object({ ok: Type.Literal(false), error: Type.Optional(Type.String()) });

export interface LspCounts {
  count?: number;
  errors?: number;
  warns?: number;
  files?: number;
  truncated?: boolean;
  line?: number;
  restarted?: boolean;
  buffers?: number;
}

export interface LspDetails extends LspCounts {
  success: boolean;
}

export const toolError = (text: string): AgentToolResult<LspDetails> => ({
  content: [{ type: "text", text }],
  details: { success: false },
  isError: true,
});

export const StatusResult = Type.Object({
  files: Type.Optional(
    Type.Array(
      Type.Object({
        file: Type.String(),
        bufnr: Type.Number(),
        clients: Type.Array(Type.String()),
      }),
    ),
  ),
  servers: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String(),
        id: Type.Number(),
        root: Type.Optional(Type.String()),
        bufs: Type.Number(),
      }),
    ),
  ),
});

export async function withDriver<S extends TSchema>(
  ctx: ExtensionContext,
  driverFn: string,
  args: DriverArgs,
  schema: S,
  signal: AbortSignal | undefined,
  onUpdate: ((r: AgentToolResult<LspDetails>) => void) | undefined,
  render: (res: Static<S>, cwd: string) => { text: string; details?: LspCounts },
  errorPrefix = "LSP error",
): Promise<AgentToolResult<LspDetails>> {
  let res: Static<typeof DriverFailure> | Static<S>;

  try {
    res = await callDriver(
      ctx.cwd,
      driverFn,
      args,
      Type.Union([DriverFailure, schema]),
      signal,
      (text: string) =>
        onUpdate?.({ content: [{ type: "text", text }], details: { success: true } }),
    );
  } catch (e) {
    return toolError(`${errorPrefix}: ${errorMessage(e)}`);
  }

  if (Value.Check(DriverFailure, res))
    return toolError(`${errorPrefix}: ${res.error ?? "unknown"}`);
  const out = render(res, ctx.cwd);

  return {
    content: [{ type: "text", text: out.text }],
    details: { success: true, ...out.details },
  };
}

export const displayPath = (abs: string, cwd: string): string => {
  if (!abs) return abs;
  const rel = path.relative(cwd, abs);

  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return abs;

  return rel;
};

export const toAbs = (p: string, cwd: string): string =>
  path.isAbsolute(p) ? p : path.resolve(cwd, p);

export const normalizeAtPath = (p: string): string => (p.startsWith("@") ? p.slice(1) : p);

const Severity = Type.Union([
  Type.Literal("error"),
  Type.Literal("warn"),
  Type.Literal("info"),
  Type.Literal("hint"),
]);

type Severity = Static<typeof Severity>;

export const Diag = Type.Object({
  file: Type.String(),
  line: Type.Number(),
  col: Type.Number(),
  severity: Severity,
  source: Type.Optional(Type.String()),
  code: Type.Optional(Type.String()),
  message: Type.String(),
});

export type Diag = Static<typeof Diag>;

const SEV_RANK: Record<Severity, number> = {
  error: 0,
  warn: 1,
  info: 2,
  hint: 3,
};

export const sortDiagnostics = <D extends Diag>(diags: D[]): D[] =>
  [...diags].sort((a, b) => {
    const s = SEV_RANK[a.severity] - SEV_RANK[b.severity];

    if (s !== 0) return s;
    const f = a.file.localeCompare(b.file);

    if (f !== 0) return f;

    return a.line - b.line;
  });

export const formatDiagLine = (d: Diag, cwd: string): string => {
  const src = d.source ? `${d.source}${d.code ? `(${d.code})` : ""}` : (d.code ?? "");

  return `  ${displayPath(d.file, cwd)}:${d.line}:${d.col}  ${
    (
      {
        error: "error",
        warn: "warn ",
        info: "info ",
        hint: "hint ",
      } satisfies Record<Severity, string>
    )[d.severity]
  }  ${src ? `${src}: ` : ""}${d.message.replace(/\s+/g, " ").trim()}`;
};
