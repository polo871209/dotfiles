import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type ExtensionAPI, isBashToolResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

const StructuredOutput = Type.Object({ output: Type.String() });
const BashInput = Type.Object({ command: Type.String() });

const QUIET_LINES = 200;
const QUIET_CHARS = 16_000;
const HEAD_LINES = 20;
const SUCCESS_TAIL = 20;
const FAILURE_TAIL = 40;
const MAX_LINE_CHARS = 300;
const HEAD_BYTES = 64 * 1024;
const LOG_DIR = path.join(os.homedir(), ".cache", "pi-run");

const COMMAND_PREFIX = /^\s*(?:cd\s+\S+\s*(?:&&|;)|\w+=(?:"[^"]*"|'[^']*'|\S+)\s*;?)\s*/;

const CONTENT_READER =
  /^(?:cat|sed|head|tail|nl|awk|jq|rg|grep|git\s+(?:-C\s+\S+\s+)?(?:diff|show|log|blame|grep)|gh\s+pr\s+diff)\b/;

function readsContent(command: string): boolean {
  let rest = command;

  for (let prev = ""; prev !== rest;) {
    prev = rest;
    rest = rest.replace(COMMAND_PREFIX, "");
  }

  return CONTENT_READER.test(rest);
}

function pruneOldLogs(): void {
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;

  try {
    for (const name of fs.readdirSync(LOG_DIR)) {
      const p = path.join(LOG_DIR, name);

      if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true });
    }
  } catch {}
}

function writeLog(output: string): string {
  fs.mkdirSync(LOG_DIR, { recursive: true });

  const logPath = path.join(
    LOG_DIR,
    `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.log`,
  );

  fs.writeFileSync(logPath, output);

  return logPath;
}

function readHead(logPath: string): string {
  const fd = fs.openSync(logPath, "r");

  try {
    const buffer = Buffer.alloc(HEAD_BYTES);

    return buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, HEAD_BYTES, 0));
  } finally {
    fs.closeSync(fd);
  }
}

function cleanLine(raw: string): string {
  const line = raw.replace(/\r+$/, "");

  return stripVTControlCharacters(line.slice(line.lastIndexOf("\r") + 1));
}

function clip(line: string): string {
  return line.length > MAX_LINE_CHARS
    ? `${line.slice(0, MAX_LINE_CHARS)}… [+${line.length - MAX_LINE_CHARS} chars]`
    : line;
}

function collapseRuns(lines: string[]): string[] {
  const out: string[] = [];

  for (let i = 0; i < lines.length;) {
    let j = i + 1;

    while (j < lines.length && lines[j] === lines[i]) j++;
    out.push(j - i > 1 ? `${lines[i]}  (×${j - i})` : lines[i]!);
    i = j;
  }

  return out;
}

function render(lines: string[]): string[] {
  return collapseRuns(lines).map(clip);
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", pruneOldLogs);

  pi.on("tool_result", (event) => {
    if (!isBashToolResult(event) || event.parentToolCallId) return;
    const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    const piTruncated = event.details?.truncation?.truncated === true;

    const output = text.replace(
      /\n\n\[Showing (?:lines|last) [^\n]*(?:Full output|Could not save the full output): [^\n]*\]/,
      "",
    );

    const lines = output.split("\n").map(cleanLine);

    if (!piTruncated) {
      if (Value.Check(BashInput, event.input) && readsContent(event.input.command)) return;

      if (lines.length <= QUIET_LINES && text.length <= QUIET_CHARS) return;
    }

    const logPath =
      event.details?.fullOutputPath ??
      writeLog(
        Value.Check(StructuredOutput, event.structuredContent)
          ? event.structuredContent.output
          : output,
      );

    const total = event.details?.truncation?.totalLines ?? lines.length;
    const tailCount = event.isError ? FAILURE_TAIL : SUCCESS_TAIL;
    const pointer = `full output: ${logPath} · read a range with offset and limit`;

    if (total <= HEAD_LINES + tailCount) {
      return {
        content: [
          {
            type: "text",
            text: [`[${total} lines, long lines clipped · ${pointer}]`, ...render(lines)].join(
              "\n",
            ),
          },
        ],
        structuredContent: event.structuredContent,
      };
    }

    const headSource = piTruncated
      ? event.details?.fullOutputPath && readHead(event.details.fullOutputPath).split("\n")
      : lines;

    const head = headSource ? headSource.slice(0, HEAD_LINES).map(cleanLine) : [];
    const tail = lines.slice(-tailCount);
    const tailStart = total - tail.length + 1;

    const range = head.length
      ? `lines 1-${head.length} and ${tailStart}-${total}`
      : `last ${tail.length} lines`;

    return {
      content: [
        {
          type: "text",
          text: [
            `[${range} of ${total} · ${pointer}]`,
            ...render(head),
            `… ${tailStart - head.length - 1} lines omitted …`,
            ...render(tail),
          ].join("\n"),
        },
      ],
      structuredContent: event.structuredContent,
    };
  });
}
