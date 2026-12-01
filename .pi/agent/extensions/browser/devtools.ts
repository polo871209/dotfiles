import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Static, type TProperties, Type } from "typebox";
import { Value } from "typebox/value";

export type ConsoleEntry = {
  level: string;
  source: string;
  text: string;
  location?: string;
};

export type RequestEntry = {
  method: string;
  url: string;
  type?: string;
  status?: number;
  failure?: string;
  bytes?: number;
  ms?: number;
};

export type DevtoolsReport = {
  console: ConsoleEntry[];
  console_by_level: Record<string, number>;
  problem_requests: RequestEntry[];
  requests: number;
  requests_by_type: Record<string, number>;
  log_path: string;
};

/** One CDP event as the Helium connection receives it. */
export interface CdpEvent {
  method: string;
  params: unknown;
  sessionId?: string;
}

const RemoteObject = Type.Object({
  value: Type.Optional(Type.Unknown()),
  description: Type.Optional(Type.String()),
  unserializableValue: Type.Optional(Type.String()),
  type: Type.Optional(Type.String()),
});

type RemoteObject = Static<typeof RemoteObject>;

const SourceLocation = {
  url: Type.Optional(Type.String()),
  lineNumber: Type.Optional(Type.Number()),
};

const event = <M extends string, P extends TProperties>(method: M, params: P) =>
  Type.Object({ method: Type.Literal(method), params: Type.Object(params) });

const NetworkTiming = { requestId: Type.String(), timestamp: Type.Number() };

const DevtoolsEvent = Type.Union([
  event("Runtime.consoleAPICalled", {
    type: Type.String(),
    args: Type.Array(RemoteObject),
    stackTrace: Type.Optional(
      Type.Object({
        callFrames: Type.Array(Type.Object({ url: Type.String(), lineNumber: Type.Number() })),
      }),
    ),
  }),
  event("Runtime.exceptionThrown", {
    exceptionDetails: Type.Object({
      text: Type.String(),
      exception: Type.Optional(Type.Object({ description: Type.Optional(Type.String()) })),
      ...SourceLocation,
    }),
  }),
  event("Log.entryAdded", {
    entry: Type.Object({
      level: Type.String(),
      source: Type.String(),
      text: Type.String(),
      ...SourceLocation,
    }),
  }),
  event("Network.requestWillBeSent", {
    ...NetworkTiming,
    request: Type.Object({ method: Type.String(), url: Type.String() }),
    type: Type.Optional(Type.String()),
    redirectResponse: Type.Optional(Type.Object({ status: Type.Number() })),
  }),
  event("Network.responseReceived", {
    requestId: Type.String(),
    response: Type.Object({ status: Type.Number() }),
    type: Type.Optional(Type.String()),
  }),
  event("Network.loadingFinished", { ...NetworkTiming, encodedDataLength: Type.Number() }),
  event("Network.loadingFailed", {
    ...NetworkTiming,
    errorText: Type.String(),
    canceled: Type.Optional(Type.Boolean()),
    blockedReason: Type.Optional(Type.String()),
  }),
]);

const MAX_LISTED = 30;
const MAX_TEXT = 500;

const clip = (text: string, max = MAX_TEXT) =>
  text.length > max ? `${text.slice(0, max)}…` : text;

const describe = (arg: RemoteObject) =>
  arg.value !== undefined
    ? typeof arg.value === "string"
      ? arg.value
      : JSON.stringify(arg.value)
    : (arg.unserializableValue ?? arg.description ?? arg.type ?? "");

const at = (url?: string, line?: number) =>
  url ? `${url}${line === undefined ? "" : `:${line + 1}`}` : undefined;

/** Collects console messages and network requests from CDP events of several tabs. */
export class DevtoolsRecorder {
  readonly console: ConsoleEntry[] = [];
  private readonly requests: RequestEntry[] = [];
  private readonly open = new Map<string, { entry: RequestEntry; start: number }>();
  private lastActivity = Date.now();

  handle(raw: CdpEvent, sessionId: string) {
    this.lastActivity = Date.now();
    const event = { method: raw.method, params: raw.params };

    if (!Value.Check(DevtoolsEvent, event)) return;
    const key = (requestId: string) => `${sessionId}:${requestId}`;

    switch (event.method) {
      case "Runtime.consoleAPICalled": {
        const { params } = event;
        const frame = params.stackTrace?.callFrames[0];
        this.console.push({
          level: params.type,
          source: "console",
          text: clip(params.args.map(describe).join(" ")),
          location: at(frame?.url, frame?.lineNumber),
        });
        break;
      }

      case "Runtime.exceptionThrown": {
        const details = event.params.exceptionDetails;
        this.console.push({
          level: "error",
          source: "exception",
          text: clip(details.exception?.description ?? details.text),
          location: at(details.url, details.lineNumber),
        });
        break;
      }

      case "Log.entryAdded": {
        const entry = event.params.entry;
        this.console.push({
          level: entry.level,
          source: entry.source,
          text: clip(entry.text),
          location: at(entry.url, entry.lineNumber),
        });
        break;
      }

      case "Network.requestWillBeSent": {
        const { params } = event;
        const previous = this.open.get(key(params.requestId));

        if (previous && params.redirectResponse) {
          previous.entry.status = params.redirectResponse.status;
          previous.entry.ms = Math.round((params.timestamp - previous.start) * 1000);
        }

        const entry: RequestEntry = {
          method: params.request.method,
          url: params.request.url,
          type: params.type,
        };

        this.requests.push(entry);
        this.open.set(key(params.requestId), { entry, start: params.timestamp });
        break;
      }

      case "Network.responseReceived": {
        const { params } = event;
        const request = this.open.get(key(params.requestId));

        if (!request) break;
        request.entry.status = params.response.status;
        request.entry.type ??= params.type;
        break;
      }

      case "Network.loadingFinished": {
        const { params } = event;
        const request = this.open.get(key(params.requestId));

        if (!request) break;
        request.entry.bytes = params.encodedDataLength;
        request.entry.ms = Math.round((params.timestamp - request.start) * 1000);
        this.open.delete(key(params.requestId));
        break;
      }

      case "Network.loadingFailed": {
        const { params } = event;
        const request = this.open.get(key(params.requestId));

        if (!request) break;
        request.entry.failure = params.blockedReason
          ? `blocked: ${params.blockedReason}`
          : params.canceled
            ? "canceled"
            : params.errorText;
        request.entry.ms = Math.round((params.timestamp - request.start) * 1000);
        this.open.delete(key(params.requestId));
        break;
      }
    }
  }

  /** Resolves once no event arrived for `quietMs`, or after `capMs`. */
  async quiet(quietMs = 500, capMs = 5_000) {
    const deadline = Date.now() + capMs;

    while (Date.now() < deadline && Date.now() - this.lastActivity < quietMs)
      await new Promise((resolve) => setTimeout(resolve, 100));
  }

  async report(): Promise<DevtoolsReport> {
    const dir = join(tmpdir(), "pi-browser");
    await mkdir(dir, { recursive: true });
    const log_path = join(dir, `devtools-${Date.now()}.json`);
    await writeFile(
      log_path,
      JSON.stringify({ console: this.console, requests: this.requests }, null, 2),
    );

    const count = (keys: string[]) => {
      const counts: Record<string, number> = {};

      for (const key of keys) counts[key] = (counts[key] ?? 0) + 1;

      return counts;
    };

    return {
      console: this.console
        .filter((entry) => entry.level === "error" || entry.level === "warning")
        .slice(0, MAX_LISTED),
      console_by_level: count(this.console.map((entry) => entry.level)),
      problem_requests: this.requests
        .filter((request) => request.failure !== undefined || (request.status ?? 0) >= 400)
        .slice(0, MAX_LISTED)
        .map((request) => ({ ...request, url: clip(request.url, 300) })),
      requests: this.requests.length,
      requests_by_type: count(this.requests.map((r) => r.type ?? "Other")),
      log_path,
    };
  }
}
