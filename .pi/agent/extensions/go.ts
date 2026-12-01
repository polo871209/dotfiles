import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "./shared/error";
import { surviveReload } from "./shared/reload";

// Pi's ExtensionContext has no session handle, so this patches AgentSession once per process to map each sessionManager to its session.
const sessions = surviveReload("dotfiles.pi.go.sessions", () => {
  const map = new WeakMap<object, AgentSession>();
  const proto = AgentSession.prototype;

  const track = <A extends unknown[], R>(orig: (this: AgentSession, ...args: A) => R) =>
    function (this: AgentSession, ...args: A): R {
      map.set(this.sessionManager, this);

      return orig.apply(this, args);
    };

  proto.bindExtensions = track(proto.bindExtensions);
  proto.subscribe = track(proto.subscribe);
  proto.prompt = track(proto.prompt);

  return map;
});

type GoMessage = Extract<AgentMessage, { role: "custom" }>;

type StartRun = (trigger: { messageType: "custom"; message: GoMessage }) => Promise<void>;

function omitAbandoned(session: AgentSession): void {
  const { entries } = session.sessionManager.buildSessionProjection();
  let omitted = false;

  for (let i = entries.length - 1; i >= 0; i--) {
    const { sourceEntry, messages } = entries[i]!;

    if (messages.length === 0) continue;

    if (
      !messages.every(
        (m) => m.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error"),
      )
    )
      break;
    session.sessionManager.appendContextEdit(sourceEntry.id, null);
    omitted = true;
  }

  if (omitted) session.refreshContext();
}

// pi exposes no resume, and its private _startRun needs a starting message, so swap the marker for what pi queued or continue().
async function resume(session: AgentSession, start: StartRun): Promise<void> {
  const agent = session.agent;

  const marker: GoMessage = {
    role: "custom",
    customType: "go",
    content: [],
    display: false,
    timestamp: Date.now(),
  };

  const shadowed = Object.prototype.hasOwnProperty.call(agent, "prompt");
  const ownPrompt = agent.prompt;

  const restore = () => {
    if (shadowed) agent.prompt = ownPrompt;
    else Reflect.deleteProperty(agent, "prompt");
  };

  agent.prompt = (input: string | AgentMessage | AgentMessage[], images?: ImageContent[]) => {
    restore();

    if (typeof input === "string") return agent.prompt(input, images);
    const rest = [input].flat().filter((m) => m !== marker);

    return rest.length > 0 ? agent.prompt(rest) : agent.continue();
  };

  try {
    await start.call(session, { messageType: "custom", message: marker });
  } finally {
    restore();
  }
}

async function go(ctx: ExtensionContext): Promise<void> {
  if (!ctx.isIdle()) {
    ctx.ui.notify("Agent busy, nothing to retrigger", "warning");

    return;
  }

  const session = sessions.get(ctx.sessionManager);

  if (!session) {
    ctx.ui.notify("No live session found for /go", "warning");

    return;
  }

  const start: StartRun | undefined = session["_startRun"];

  if (!start) {
    ctx.ui.notify("/go needs AgentSession._startRun, which this pi version lacks", "error");

    return;
  }

  omitAbandoned(session);
  const last = session.agent.state.messages.at(-1);

  if (!last) {
    ctx.ui.notify("Nothing to retrigger", "warning");

    return;
  }

  if (last.role === "assistant") {
    ctx.ui.notify("Last reply finished. Send a message instead.", "warning");

    return;
  }

  try {
    await resume(session, start);
  } catch (e) {
    ctx.ui.notify(`Retrigger failed: ${errorMessage(e)}`, "error");
  }
}

export default function goExtension(pi: ExtensionAPI): void {
  pi.registerCommand("go", {
    description: "Re-run the agent on the current transcript (no message appended)",
    handler: (_args, ctx) => go(ctx),
  });

  pi.registerShortcut("ctrl+alt+g", {
    description: "Re-run the agent on the current transcript",
    handler: (ctx) => go(ctx),
  });
}
