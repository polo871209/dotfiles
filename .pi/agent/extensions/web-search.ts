import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join, sep as pathSep, resolve as resolvePath } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type {
  ClassifierApi,
  ClassifierBoolQuestion,
  ClassifierModel,
  Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { extractText, getDocumentProxy, getMeta } from "unpdf";
import { errorMessage } from "./shared/error";
import type { Json } from "./shared/json";

const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
const EXA_TEXT_CHARS = 1_500;
const RERANK_MAX_CANDIDATES = 10;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const ACCEPT_PAGE = "text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.9,*/*;q=0.8";

const GH_TIMEOUT_MS = 20_000;
const MAX_ISSUE_COMMENT_CHARS = 4_000;

const GITHUB_CLONE_DIR = join(tmpdir(), `pi-github-repos-${process.pid}`);
const MAX_TREE_ENTRIES = 200;
const MAX_FILE_CHARS = 30_000;

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
});

turndown.escape = (text: string) => text;

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;

  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));

  return results;
}

function withTimeout(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(20_000);

  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// Node rewrites ::ffff:127.0.0.1 as ::ffff:7f00:1, so a textual prefix test cannot see through normalization.
function parseIPv6Groups(addr: string): number[] | null {
  const halves = addr.split("%")[0].split("::");

  if (halves.length > 2) return null;

  const parseHalf = (part: string): number[] | null => {
    if (!part) return [];
    const groups: number[] = [];

    for (const piece of part.split(":")) {
      if (net.isIPv4(piece)) {
        const [a, b, c, d] = piece.split(".").map(Number);
        groups.push((a << 8) | b, (c << 8) | d);
        continue;
      }

      if (!/^[0-9a-f]{1,4}$/i.test(piece)) return null;
      groups.push(parseInt(piece, 16));
    }

    return groups;
  };

  const head = parseHalf(halves[0]);
  const tail = halves.length === 2 ? parseHalf(halves[1]) : [];

  if (!head || !tail) return null;

  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;

  if (fill < 1) return null;

  return [...head, ...Array<number>(fill).fill(0), ...tail];
}

function isPrivateAddress(addr: string): boolean {
  if (net.isIPv4(addr)) {
    const [a, b] = addr.split(".").map(Number);

    if (a === 127 || a === 10 || a === 0) return true;

    if (a === 169 && b === 254) return true;

    if (a === 172 && b >= 16 && b <= 31) return true;

    if (a === 192 && b === 168) return true;

    if (a === 100 && b >= 64 && b <= 127) return true;

    return false;
  }

  const groups = parseIPv6Groups(addr.toLowerCase());

  if (!groups) return false;

  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [g6, g7] = groups.slice(6);

    return isPrivateAddress(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  }

  if (groups.every((g, i) => (i === 7 ? g <= 1 : g === 0))) return true;

  if ((groups[0] & 0xfe00) === 0xfc00) return true;

  if ((groups[0] & 0xffc0) === 0xfe80) return true;

  return false;
}

async function assertSafeUrl(rawUrl: string): Promise<URL> {
  const url = new URL(rawUrl);

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http/https URLs are allowed");
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();

  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error(`Blocked internal hostname: ${hostname}`);
  }

  for (const addr of net.isIP(hostname)
    ? [hostname]
    : (await dnsLookup(hostname, { all: true })).map((a) => a.address)) {
    if (isPrivateAddress(addr)) throw new Error(`Blocked internal address: ${addr}`);
  }

  return url;
}

async function fetchSafely(
  rawUrl: string,
  signal?: AbortSignal,
  accept: string = ACCEPT_PAGE,
): Promise<{ res: Response; finalUrl: string }> {
  let current = await assertSafeUrl(rawUrl);

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const res = await fetch(current, {
      headers: { "User-Agent": USER_AGENT, Accept: accept },
      redirect: "manual",
      signal: withTimeout(signal),
    });

    if (![301, 302, 303, 307, 308].includes(res.status))
      return { res, finalUrl: current.toString() };
    const location = res.headers.get("location");

    if (!location) return { res, finalUrl: current.toString() };
    await res.body?.cancel();

    if (redirects === MAX_REDIRECTS)
      throw new Error(`Too many redirects fetching ${current.toString()}`);
    current = await assertSafeUrl(new URL(location, current).toString());
  }

  throw new Error("Too many redirects");
}

type SearchResult = {
  title: string;
  url: string;
  content: string;
  published?: string;
};

const RECENCY_DAYS = { day: 1, week: 7, month: 31, year: 366 } as const;

type Recency = keyof typeof RECENCY_DAYS;

interface SearchFilters {
  include: string[];
  exclude: string[];
  since?: string;
  recency?: Recency;
}

function normalizeDomain(raw: string): string {
  const trimmed = raw.trim().toLowerCase();

  try {
    return new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`).hostname.replace(
      /^www\./,
      "",
    );
  } catch {
    return trimmed;
  }
}

function buildFilters(domains: string[], recency?: Recency): SearchFilters {
  const include: string[] = [];
  const exclude: string[] = [];

  for (const entry of domains) {
    if (entry.trim().startsWith("-")) exclude.push(normalizeDomain(entry.trim().slice(1)));
    else include.push(normalizeDomain(entry));
  }

  return {
    include: include.filter(Boolean),
    exclude: exclude.filter(Boolean),
    recency,
    since: recency
      ? new Date(Date.now() - RECENCY_DAYS[recency] * 86_400_000).toISOString().slice(0, 10)
      : undefined,
  };
}

function withSiteOperators(query: string, filters: SearchFilters): string {
  return [
    query,
    filters.include.map((d) => `site:${d}`).join(" OR "),
    ...filters.exclude.map((d) => `-site:${d}`),
  ]
    .filter(Boolean)
    .join(" ");
}

function hostMatches(url: string, domains: string[]): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");

    return domains.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

function matchesFilters(result: SearchResult, filters: SearchFilters): boolean {
  if (filters.include.length && !hostMatches(result.url, filters.include)) return false;

  if (hostMatches(result.url, filters.exclude)) return false;

  return !filters.since || !result.published || result.published >= filters.since;
}

function isoDate(raw: string | undefined): string | undefined {
  return /^\d{4}-\d{2}-\d{2}/.test(raw?.trim() ?? "") ? raw!.trim().slice(0, 10) : undefined;
}

class RetryableSearchError extends Error {}

class UnreadablePageError extends Error {}

async function httpError(res: Response, prefix: string): Promise<Error> {
  const detail = `${prefix} error ${res.status}: ${(await res.text()).slice(0, 300)}`;

  return res.status === 429 || res.status >= 500
    ? new RetryableSearchError(detail)
    : new Error(detail);
}

type FetchMode = "readable" | "raw";

const McpPayload = Type.Object({
  result: Type.Optional(
    Type.Object({
      content: Type.Optional(
        Type.Array(
          Type.Object({ type: Type.Optional(Type.String()), text: Type.Optional(Type.String()) }),
        ),
      ),
      isError: Type.Optional(Type.Boolean()),
      _meta: Type.Optional(
        Type.Object({
          "ai.exa/usage": Type.Optional(Type.Object({ costDollars: Type.Number() })),
        }),
      ),
    }),
  ),
  error: Type.Optional(Type.Object({ message: Type.Optional(Type.String()) })),
});

const exaSpend = new AsyncLocalStorage<{ usd: number }>();

type McpPayload = Static<typeof McpPayload>;

const parseResults = <S extends TSchema>(text: string, schema: S, label: string): Static<S> => {
  const parsed = JSON.parse(text);

  if (!Value.Check(schema, parsed)) throw new Error(`${label} returned an unexpected response`);

  return parsed;
};

const ExaResults = Type.Object({
  results: Type.Optional(
    Type.Array(
      Type.Object({
        url: Type.Optional(Type.String()),
        title: Type.Optional(Type.String()),
        text: Type.Optional(Type.String()),
        highlights: Type.Optional(Type.Array(Type.String())),
        publishedDate: Type.Optional(Type.String()),
      }),
    ),
  ),
});

const ParallelResults = Type.Object({
  results: Type.Optional(
    Type.Array(
      Type.Object({
        url: Type.Optional(Type.String()),
        title: Type.Optional(Type.String()),
        excerpts: Type.Optional(Type.Array(Type.String())),
        publish_date: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      }),
    ),
  ),
});

const JinaPage = Type.Object({
  data: Type.Object({
    title: Type.Optional(Type.String()),
    content: Type.Optional(Type.String()),
    httpStatus: Type.Optional(Type.Number()),
  }),
});

function exaAuth(): Record<string, string> {
  return process.env.EXA_API_KEY ? { "x-api-key": process.env.EXA_API_KEY } : {};
}

async function callMcpTool(
  endpoint: string,
  label: string,
  name: string,
  args: Json,
  signal?: AbortSignal,
  auth: Record<string, string> = {},
): Promise<string> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...auth,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: withTimeout(signal),
  });

  if (!res.ok) throw await httpError(res, label);

  const body = await res.text();

  let payload: McpPayload | undefined;

  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;

    try {
      const candidate = JSON.parse(line.slice(5).trim());

      if (Value.Check(McpPayload, candidate) && (candidate.result || candidate.error)) {
        payload = candidate;
        break;
      }
    } catch {}
  }

  if (!payload) {
    try {
      const candidate = JSON.parse(body);

      if (Value.Check(McpPayload, candidate)) payload = candidate;
    } catch {}
  }

  if (!payload) throw new Error(`${label} returned an empty response`);

  if (payload.error) throw new Error(`${label} error: ${payload.error.message ?? "unknown"}`);
  const spend = exaSpend.getStore();

  if (spend) spend.usd += payload.result?._meta?.["ai.exa/usage"]?.costDollars ?? 0;
  const text = payload.result?.content?.find((c) => c.type === "text" && c.text)?.text;

  if (payload.result?.isError) {
    const detail = `${label} error: ${(text ?? "unknown").slice(0, 300)}`;
    throw /rate|limit|429/i.test(detail) ? new RetryableSearchError(detail) : new Error(detail);
  }

  if (!text) throw new Error(`${label} returned no content`);

  return text;
}

function requireResults(results: SearchResult[], label: string): SearchResult[] {
  if (results.length === 0) throw new Error(`${label} returned no parseable results`);

  return results;
}

// Exa's public MCP endpoint exposes the advanced tool only when the query string asks for it.
type ExaAdvancedArgs = {
  query: string;
  numResults: number;
  type: "auto";
  textMaxCharacters: number;
  enableHighlights: boolean;
  highlightsMaxCharacters: number;
  includeDomains?: string[];
  excludeDomains?: string[];
  startPublishedDate?: string;
};

async function exaAdvancedSearch(
  query: string,
  numResults: number,
  filters: SearchFilters,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const args: ExaAdvancedArgs = {
    query,
    numResults,
    type: "auto",
    textMaxCharacters: EXA_TEXT_CHARS,
    enableHighlights: true,
    highlightsMaxCharacters: 500,
  };

  if (filters.include.length) args.includeDomains = filters.include;

  if (filters.exclude.length) args.excludeDomains = filters.exclude;

  if (filters.since) args.startPublishedDate = filters.since;

  const response = parseResults(
    await callMcpTool(
      `${EXA_MCP_URL}?tools=web_search_advanced_exa`,
      "Exa search",
      "web_search_advanced_exa",
      args,
      signal,
      exaAuth(),
    ),
    ExaResults,
    "Exa search",
  );

  const results = (response.results ?? [])
    .map((r): SearchResult => ({
      title: r.title?.trim() ?? "",
      url: r.url?.trim() ?? "",
      published: isoDate(r.publishedDate),
      content: (r.highlights?.join(" … ") || (r.text ?? "")).trim().slice(0, EXA_TEXT_CHARS),
    }))
    .filter((r) => r.url);

  return requireResults(results, "Exa search");
}

async function parallelSearch(
  query: string,
  numResults: number,
  filters: SearchFilters,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const response = parseResults(
    await callMcpTool(
      "https://search.parallel.ai/mcp",
      "Parallel search",
      "web_search",
      { objective: query, search_queries: [withSiteOperators(query, filters)] },
      signal,
    ),
    ParallelResults,
    "Parallel search",
  );

  const results = (response.results ?? [])
    .map((r): SearchResult => ({
      title: r.title?.trim() ?? "",
      url: r.url?.trim() ?? "",
      published: isoDate(r.publish_date ?? undefined),
      content: (r.excerpts ?? []).join("\n").trim().slice(0, EXA_TEXT_CHARS),
    }))
    .filter((r) => r.url)
    .slice(0, numResults);

  return requireResults(results, "Parallel search");
}

function dedupKey(raw: string) {
  try {
    const url = new URL(raw);

    url.search = new URLSearchParams(
      [...url.searchParams].filter(([key]) => !/^(utm_|gclid|fbclid|mc_|ref$|source$)/i.test(key)),
    ).toString();

    return {
      page: `${url.hostname.replace(/^www\./i, "").toLowerCase()}${url.pathname.replace(/\/+$/, "")}`,
      query: url.search,
    };
  } catch {
    return { page: raw, query: "" };
  }
}

function dedupResults(results: SearchResult[]): SearchResult[] {
  const seen = new Map<string, Set<string>>();

  return results.filter((r) => {
    const { page, query } = dedupKey(r.url);
    const queries = seen.get(page);

    if (!queries) {
      seen.set(page, new Set([query]));

      return true;
    }

    if (queries.has(query)) return false;

    if (query === "" || queries.has("")) return false;
    queries.add(query);

    return true;
  });
}

function isTransient(err: Error): boolean {
  if (err instanceof RetryableSearchError) return true;
  const message = err.message.toLowerCase();

  return (
    message.includes("fetch failed") ||
    message.includes("terminated") ||
    err.name === "TimeoutError" ||
    message.includes("socket")
  );
}

async function runSearch(
  query: string,
  numResults: number,
  filters: SearchFilters,
  signal?: AbortSignal,
): Promise<{ results: SearchResult[]; provider: string }> {
  const failures: string[] = [];

  for (const [index, provider] of [
    { name: "exa", run: exaAdvancedSearch },
    { name: "parallel", run: parallelSearch },
  ].entries()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const results = (await provider.run(query, numResults, filters, signal)).filter((r) =>
          matchesFilters(r, filters),
        );

        if (results.length === 0) throw new Error("no results match the domain or recency filter");

        return { results, provider: provider.name };
      } catch (err) {
        if (signal?.aborted) throw err;

        if (index === 0 && attempt === 0 && err instanceof Error && isTransient(err)) {
          await sleep(500 + Math.floor(Math.random() * 250));
          continue;
        }

        failures.push(`${provider.name}: ${errorMessage(err)}`);
        break;
      }
    }
  }

  throw new Error(failures.join("; "));
}

async function findRanker(
  ctx: ExtensionContext,
): Promise<ClassifierModel<ClassifierApi> | undefined> {
  try {
    return (await ctx.modelRegistry.getAvailableOfType("classifier", "typesafe")).find(
      (model) => model.id === "jev-latest",
    );
  } catch {
    return undefined;
  }
}

function addUsage(a: Usage, b: Usage): Usage {
  const sum: Usage = {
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
  };

  if (a.cacheWrite1h !== undefined || b.cacheWrite1h !== undefined)
    sum.cacheWrite1h = (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0);

  if (a.reasoning !== undefined || b.reasoning !== undefined)
    sum.reasoning = (a.reasoning ?? 0) + (b.reasoning ?? 0);

  return sum;
}

async function scoreCandidates(
  ctx: ExtensionContext,
  ranker: ClassifierModel<ClassifierApi>,
  query: string,
  candidates: SearchResult[],
  signal?: AbortSignal,
): Promise<{ scores: Array<number | null> | null; usage?: Usage }> {
  const questions: Record<string, ClassifierBoolQuestion> = {};
  candidates.forEach((_, i) => {
    questions[`c${i}`] = {
      type: "bool",
      instructions: `Does the search result at \`candidates[${i}]\` answer \`query\`?`,
      criteria: {
        true: "The page is about the query's subject and its text carries the specific facts, documentation, or code the query asks for.",
        false:
          "The page only shares keywords with the query, covers a different subject or version, or is a listing, index, or advertisement with no substance on the query.",
      },
    };
  });

  const timeout = AbortSignal.timeout(8_000);

  const result = await ctx.modelRegistry.classify(
    ranker,
    {
      state: {
        query,
        candidates: candidates.map((r) => ({
          title: r.title,
          url: r.url,
          text: r.content.slice(0, 600),
        })),
      },
      questions,
    },
    { signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
  );

  if (result.stopReason !== "stop") return { scores: null, usage: result.usage };

  const scores = candidates.map((_, i) => {
    const answer = result.answers[`c${i}`];

    return answer?.type === "bool" ? answer.probability : null;
  });

  return {
    scores: scores.some((s) => s !== null) ? scores : null,
    usage: result.usage,
  };
}

async function rerankResults(
  ctx: ExtensionContext,
  ranker: ClassifierModel<ClassifierApi> | undefined,
  query: string,
  results: SearchResult[],
  signal?: AbortSignal,
): Promise<{ results: SearchResult[]; dropped: number; usage?: Usage }> {
  if (!ranker || results.length < 2) return { results, dropped: 0 };
  const candidates = results.slice(0, RERANK_MAX_CANDIDATES);
  const { scores, usage } = await scoreCandidates(ctx, ranker, query, candidates, signal);

  if (!scores) return { results, dropped: 0, usage };

  const kept = candidates
    .map((result, i) => ({ result, i, score: scores[i] }))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.i - b.i)
    .filter((s, rank) => rank < 3 || (s.score ?? 0) >= 0.35)
    .map((s) => s.result);

  return {
    results: kept,
    dropped: candidates.length - kept.length,
    usage,
  };
}

async function readBounded(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;
      received += value.byteLength;

      if (received > maxBytes) {
        throw new Error(`Response too large (>${Math.round(maxBytes / 1024 / 1024)}MB)`);
      }

      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }

  // pdf.js rejects a Node Buffer, so copy into a plain Uint8Array.
  return new Uint8Array(Buffer.concat(chunks));
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  return new TextDecoder().decode(await readBounded(res, maxBytes));
}

async function pdfToMarkdown(
  bytes: Uint8Array,
  url: string,
): Promise<{ title: string; content: string }> {
  const pdf = await getDocumentProxy(bytes);

  try {
    const [{ text }, { info }] = await Promise.all([extractText(pdf), getMeta(pdf)]);

    if (!text.some((page) => page.trim()))
      throw new Error("PDF has no text layer (scanned images only)");
    const content = text.map((page, i) => `## Page ${i + 1}\n\n${page.trim()}`).join("\n\n");

    const title =
      info.Title?.trim() || decodeURIComponent(new URL(url).pathname.split("/").pop() || url);

    return { title, content };
  } finally {
    await pdf.loadingTask.destroy();
  }
}

function sliceWithContinuation(content: string, offset: number) {
  const totalChars = content.length;
  const start = Math.min(Math.max(offset, 0), totalChars);
  let end = Math.min(start + 15_000, totalChars);

  if (end < totalChars) {
    const minBreak = start + Math.floor((end - start) * 0.9);
    const lastNewline = content.lastIndexOf("\n", end);
    const lastSpace = content.lastIndexOf(" ", end);

    if (lastNewline > minBreak) end = lastNewline;
    else if (lastSpace > minBreak) end = lastSpace;
  }

  return {
    text: content.slice(start, end),
    truncated: end < totalChars,
    nextOffset: end,
    totalChars,
  };
}

function indexesOf(haystack: string, needle: string): number[] {
  const found: number[] = [];

  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length))
    found.push(i);

  return found;
}

function foldForFind(text: string): { folded: string; origin: number[] } {
  let folded = "";
  const origin: number[] = [];

  for (let i = 0; i < text.length; i++) {
    const lower = text[i].toLowerCase();

    if (lower === "*" || lower === "`") continue;

    if (/[\s_-]/.test(lower)) {
      if (folded.endsWith(" ")) continue;
      folded += " ";
      origin.push(i);
      continue;
    }

    folded += lower;
    origin.push(...Array<number>(lower.length).fill(i));
  }

  return { folded, origin };
}

function findPassages(content: string, needles: string[]): string {
  const terms = [...new Set(needles.flatMap((n) => n.trim() || []))];
  const lower = content.toLowerCase();
  let page: ReturnType<typeof foldForFind> | undefined;
  const hits: Array<{ start: number; end: number; term: number }> = [];
  terms.forEach((term, t) => {
    let spans = indexesOf(lower, term.toLowerCase()).map((i) => [i, i + term.length]);

    if (spans.length === 0) {
      page ??= foldForFind(content);
      const { origin } = page;
      const needle = foldForFind(term).folded.trim();

      if (needle)
        spans = indexesOf(page.folded, needle).map((i) => [
          origin[i],
          origin[i + needle.length - 1] + 1,
        ]);
    }

    for (const [start, end] of spans) {
      hits.push({
        start: Math.max(0, start - 400),
        end: Math.min(content.length, end + 400),
        term: t,
      });
    }
  });
  hits.sort((a, b) => a.start - b.start);

  const passages: Array<{ start: number; end: number; terms: Set<number> }> = [];

  for (const hit of hits) {
    const last = passages.at(-1);

    if (last && hit.start <= last.end && (hit.end <= last.end || hit.end - last.start <= 2_000)) {
      last.end = Math.max(last.end, hit.end);
      last.terms.add(hit.term);
    } else {
      passages.push({
        start: Math.max(hit.start, last?.end ?? 0),
        end: hit.end,
        terms: new Set([hit.term]),
      });
    }
  }

  const missing = terms.filter((_, t) => !passages.some((p) => p.terms.has(t)));
  const missingLine = missing.length ? `No match: ${missing.map((m) => `"${m}"`).join(", ")}` : "";

  if (passages.length === 0)
    return `${missingLine}. The page has ${content.length} chars. Retry with a shorter term, or fetch without find.`;

  const firstPerTerm = terms.flatMap((_, t) => passages.filter((p) => p.terms.has(t)).slice(0, 1));
  const shown = new Set<(typeof passages)[number]>();
  let used = 0;

  for (const passage of new Set([...firstPerTerm, ...passages])) {
    if (used + passage.end - passage.start > 20_000) continue;
    shown.add(passage);
    used += passage.end - passage.start;
  }

  return [
    ...[...shown]
      .sort((a, b) => a.start - b.start)
      .map(
        (p, i) =>
          `[${i + 1}] ${p.start > 0 ? "\u2026" : ""}${content.slice(p.start, p.end).trim()}${p.end < content.length ? "\u2026" : ""}`,
      ),
    missingLine,
    `[${hits.length} matches in ${passages.length} passages${shown.size < passages.length ? `, showing ${shown.size}. Narrow find to see the rest` : ""}]`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function withContinuationFooter(content: string, offset: number, url: string): string {
  const { text, truncated, nextOffset, totalChars } = sliceWithContinuation(content, offset);

  if (offset >= totalChars && totalChars > 0)
    return `[offset ${offset} is past the end: the page has ${totalChars} chars]`;

  if (!truncated) return text;

  return `${text}\n\n[chars ${offset}-${nextOffset} of ${totalChars}. To continue: fetch_content({ url: "${url}", offset: ${nextOffset} })]`;
}

function absolutizeUrls(document: Document, baseUrl: string): void {
  const rewrite = (selector: string, attribute: string) => {
    for (const element of document.querySelectorAll(selector)) {
      const value = element.getAttribute(attribute);

      if (!value || /^(data|javascript|mailto|tel):/i.test(value)) continue;

      try {
        element.setAttribute(attribute, new URL(value, baseUrl).toString());
      } catch {}
    }
  };

  rewrite("a[href]", "href");
  rewrite("img[src]", "src");
}

function extractFallbackContent(document: Document): string {
  for (const element of document.querySelectorAll(
    "script, style, noscript, svg, iframe, form, nav, header, footer, aside",
  )) {
    element.remove();
  }

  const body = document.querySelector("main") ?? document.body;

  if (!body) return "";

  return turndown
    .turndown(body.innerHTML ?? "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function fetchReadable(
  url: string,
  signal: AbortSignal | undefined,
  mode: FetchMode,
  metaRedirects = 0,
): Promise<{ title: string; content: string }> {
  const { res, finalUrl } = await fetchSafely(
    url,
    signal,
    mode === "raw" ? "application/json,text/plain;q=0.9,*/*;q=0.8" : ACCEPT_PAGE,
  );

  const reject = async (error: Error): Promise<never> => {
    await res.body?.cancel();
    throw error;
  };

  if (!res.ok) {
    const message = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
    await reject(
      res.status === 404 || res.status === 410
        ? new Error(message)
        : new UnreadablePageError(message),
    );
  }

  const contentType = res.headers.get("content-type") ?? "";
  const baseType = contentType.split(";")[0].trim().toLowerCase();

  const isPdf =
    baseType === "application/pdf" ||
    (baseType === "application/octet-stream" && /\.pdf$/i.test(new URL(finalUrl).pathname));

  const maxBytes = isPdf ? 25 * 1024 * 1024 : MAX_RESPONSE_BYTES;
  const contentLength = res.headers.get("content-length");

  if (contentLength && Number(contentLength) > maxBytes) {
    await reject(
      new Error(`Response too large (${Math.round(Number(contentLength) / 1024 / 1024)}MB)`),
    );
  }

  if (isPdf) return pdfToMarkdown(await readBounded(res, maxBytes), finalUrl);

  if (
    /^(image|audio|video|font)\//i.test(baseType) ||
    [
      "application/octet-stream",
      "application/zip",
      "application/gzip",
      "application/x-tar",
      "application/x-7z-compressed",
    ].includes(baseType)
  ) {
    await reject(new Error(`Unsupported content type: ${baseType || "unknown"}`));
  }

  const text = await readBoundedText(res, MAX_RESPONSE_BYTES);

  if (mode === "raw" || !contentType.includes("html")) {
    return { title: url, content: text };
  }

  const { document } = parseHTML(text);

  const refreshTarget = [...document.querySelectorAll("meta[http-equiv]")]
    .find((meta) => meta.getAttribute("http-equiv")?.toLowerCase() === "refresh")
    ?.getAttribute("content")
    ?.match(/url\s*=\s*['"]?([^'";]+)/i)?.[1];

  if (refreshTarget && metaRedirects < MAX_REDIRECTS)
    return fetchReadable(new URL(refreshTarget, finalUrl).href, signal, mode, metaRedirects + 1);

  absolutizeUrls(document, finalUrl);
  const documentTitle = document.querySelector("title")?.textContent?.trim() ?? "";
  // Readability mutates the document it parses, so the fallback works on a
  // second parse of the original HTML.
  const article = new Readability(document).parse();
  const markdown = article ? turndown.turndown(article.content ?? "") : "";

  if (markdown.trim()) {
    return { title: article?.title || documentTitle || url, content: markdown };
  }

  const { document: raw } = parseHTML(text);
  absolutizeUrls(raw, finalUrl);
  const fallback = extractFallbackContent(raw);

  if (!fallback) throw new UnreadablePageError("no readable content in the page");

  return { title: documentTitle || url, content: fallback };
}

async function exaRead(
  url: string,
  signal?: AbortSignal,
): Promise<{ title: string; content: string }> {
  const text = await callMcpTool(
    `${EXA_MCP_URL}?tools=web_fetch_exa`,
    "Exa fetch",
    "web_fetch_exa",
    { urls: [url], maxCharacters: 1_000_000 },
    signal,
    exaAuth(),
  );

  const header = /^# (.*)\nURL: .*\n(?:[A-Z]\w*: .*\n)*\n/.exec(text);

  return { title: header?.[1] || url, content: header ? text.slice(header[0].length) : text };
}

async function jinaRead(
  url: string,
  signal?: AbortSignal,
): Promise<{ title: string; content: string }> {
  const res = await fetch(`https://r.jina.ai/${url}`, {
    headers: { Accept: "application/json" },
    signal: withTimeout(signal),
  });

  if (!res.ok) throw await httpError(res, "Jina");
  const { data } = parseResults(await res.text(), JinaPage, "Jina");

  if (data.httpStatus && data.httpStatus >= 400) throw new Error(`HTTP ${data.httpStatus}`);

  if (!data.content?.trim() || /^just a moment/i.test(data.title ?? ""))
    throw new Error("bot check or empty page");

  return { title: data.title || url, content: data.content };
}

async function fetchPage(
  url: string,
  signal: AbortSignal | undefined,
  mode: FetchMode,
): Promise<{ title: string; content: string }> {
  try {
    return await fetchReadable(url, signal, mode);
  } catch (err) {
    const readerMayHelp =
      err instanceof UnreadablePageError || (err instanceof Error && isTransient(err));

    if (mode === "raw" || signal?.aborted || !readerMayHelp) throw err;
    const failures = [`direct: ${errorMessage(err)}`];

    for (const [name, read] of [
      ["exa", exaRead],
      ["jina", jinaRead],
    ] as const) {
      try {
        return await read(url, signal);
      } catch (readerErr) {
        if (signal?.aborted) throw readerErr;
        failures.push(`${name}: ${errorMessage(readerErr)}`);
      }
    }

    throw new Error(failures.join("; "));
  }
}

function parseYouTubeVideoId(rawUrl: string): string | null {
  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  if (
    ![
      "youtube.com",
      "www.youtube.com",
      "m.youtube.com",
      "music.youtube.com",
      "youtu.be",
      "www.youtu.be",
    ].includes(url.hostname.toLowerCase())
  )
    return null;

  const segments = url.pathname.split("/").filter(Boolean);
  const candidates: Array<string | undefined> = [url.searchParams.get("v") ?? undefined];

  if (url.hostname.toLowerCase().endsWith("youtu.be")) candidates.push(segments[0]);

  if (segments.length >= 2 && ["shorts", "embed", "live", "v"].includes(segments[0]))
    candidates.push(segments[1]);

  for (const candidate of candidates) {
    if (candidate && /^[A-Za-z0-9_-]{11}$/.test(candidate)) return candidate;
  }

  return null;
}

function execCapture(
  file: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, signal },
      (err, stdout, stderr) =>
        err
          ? reject(new Error(`${file}: ${stderr.trim().split("\n").at(-1) || err.message}`))
          : resolve({ stdout, stderr }),
    );
  });
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, "&");
}

const InnertubePlayer = Type.Object({
  playabilityStatus: Type.Optional(
    Type.Object({ status: Type.String(), reason: Type.Optional(Type.String()) }),
  ),
  videoDetails: Type.Optional(
    Type.Object({
      title: Type.Optional(Type.String()),
      author: Type.Optional(Type.String()),
      lengthSeconds: Type.Optional(Type.String()),
    }),
  ),
  captions: Type.Optional(
    Type.Object({
      playerCaptionsTracklistRenderer: Type.Object({
        captionTracks: Type.Optional(
          Type.Array(
            Type.Object({
              baseUrl: Type.String(),
              languageCode: Type.String(),
              kind: Type.Optional(Type.String()),
            }),
          ),
        ),
      }),
    }),
  ),
});

// The Android client returns caption URLs without the proof-of-origin token the web client needs.
// Source: https://github.com/jdepoix/youtube-transcript-api/blob/master/youtube_transcript_api/_transcripts.py
async function fetchInnertubeTranscript(
  videoId: string,
  signal?: AbortSignal,
): Promise<{ title: string; content: string }> {
  const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14)",
    },
    body: JSON.stringify({
      context: {
        client: { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 34 },
      },
      videoId,
    }),
    signal: withTimeout(signal),
  });

  if (!res.ok) throw await httpError(res, "YouTube player");
  const player = parseResults(await res.text(), InnertubePlayer, "YouTube player");
  const playability = player.playabilityStatus;

  if (playability?.status !== "OK")
    throw new Error(playability?.reason ?? `video is ${playability?.status ?? "unplayable"}`);
  const tracks = player.captions?.playerCaptionsTracklistRenderer.captionTracks ?? [];
  const english = tracks.filter((t) => t.languageCode.startsWith("en"));

  const track =
    english.find((t) => t.kind !== "asr") ??
    english[0] ??
    tracks.find((t) => t.kind === "asr") ??
    tracks[0];

  if (!track) throw new Error("no subtitles or auto-captions available for this video");
  const captionsUrl = new URL(track.baseUrl);
  captionsUrl.searchParams.delete("fmt");
  const captions = await fetch(captionsUrl, { signal: withTimeout(signal) });

  if (!captions.ok) throw await httpError(captions, "YouTube captions");

  const transcript = [...(await captions.text()).matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)]
    .flatMap((m) => decodeEntities(decodeEntities(m[1])).replace(/\s+/g, " ").trim() || [])
    .join(" ");

  if (!transcript) throw new Error("subtitle track was empty");
  const seconds = Number(player.videoDetails?.lengthSeconds);

  const details = player.videoDetails;

  return {
    title: details?.title ?? `YouTube ${videoId}`,
    content: [
      details?.author && `Channel: ${details.author}`,
      seconds && `Duration: ${new Date(seconds * 1000).toISOString().slice(11, 19)}`,
      `Transcript language: ${track.languageCode}${track.kind === "asr" ? " (auto-generated)" : ""}`,
      "Timestamps removed.",
      "",
      transcript,
    ]
      .filter((line) => typeof line === "string")
      .join("\n"),
  };
}

interface GitHubUrlInfo {
  owner: string;
  repo: string;
  ref?: string;
  refIsFullSha: boolean;
  path?: string;
  type: "root" | "blob" | "tree";
}

function parseGitHubUrl(rawUrl: string): GitHubUrlInfo | null {
  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  if (url.hostname.toLowerCase() !== "github.com") return null;

  const segments = url.pathname.split("/").filter(Boolean);

  if (segments.length < 2) return null;
  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/, "");

  if (
    [
      "issues",
      "pull",
      "pulls",
      "discussions",
      "releases",
      "wiki",
      "actions",
      "settings",
      "security",
      "projects",
      "compare",
      "commits",
      "tags",
      "branches",
      "network",
      "forks",
    ].includes(segments[2]?.toLowerCase())
  )
    return null;

  if (segments.length === 2) return { owner, repo, refIsFullSha: false, type: "root" };

  const action = segments[2];

  if ((action !== "blob" && action !== "tree") || segments.length < 4) return null;
  const ref = segments[3];

  return {
    owner,
    repo,
    ref,
    refIsFullSha: /^[0-9a-f]{40}$/.test(ref),
    path: segments.slice(4).join("/"),
    type: action,
  };
}

function sweepDeadClones(): void {
  let names: string[];

  try {
    names = readdirSync(tmpdir());
  } catch {
    return;
  }

  for (const name of names) {
    const pid = Number(/^pi-github-repos-(\d+)$/.exec(name)?.[1]);

    if (!pid || pid === process.pid || pidAlive(pid)) continue;
    rmSync(join(tmpdir(), name), { recursive: true, force: true });
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (err) {
    // EPERM: the pid exists but belongs to another user.
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}

const cloneCache = new Map<string, Promise<string>>();

function execClone(file: "git" | "gh", args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: 30_000,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "echo",
          GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
        },
      },
      (err, _stdout, stderr) =>
        err
          ? reject(new Error(`${file}: ${stderr.trim().split("\n").at(-1) || err.message}`))
          : resolve(),
    );
  });
}

async function cloneGitHubRepo(
  owner: string,
  repo: string,
  ref: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const key = ref ? `${owner}/${repo}@${ref}` : `${owner}/${repo}`;
  let clone = cloneCache.get(key);

  if (!clone) {
    clone = startClone(owner, repo, ref);
    cloneCache.set(key, clone);
    clone.catch(() => cloneCache.delete(key));
  }

  if (!signal) return clone;
  signal.throwIfAborted();

  let onAbort = () => {};

  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
  });

  signal.addEventListener("abort", onAbort, { once: true });

  try {
    return await Promise.race([clone, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function startClone(owner: string, repo: string, ref: string | undefined): Promise<string> {
  const localPath = join(GITHUB_CLONE_DIR, owner, ref ? `${repo}@${ref}` : repo);

  if (existsSync(join(localPath, ".git"))) return localPath;
  const gitArgs = ["--depth", "1", "--single-branch", ...(ref ? ["--branch", ref] : [])];
  mkdirSync(dirname(localPath), { recursive: true });
  const failures: string[] = [];

  for (const [file, args] of [
    ["git", ["clone", ...gitArgs, `https://github.com/${owner}/${repo}.git`, localPath]],
    ["gh", ["repo", "clone", `${owner}/${repo}`, localPath, "--", ...gitArgs]],
  ] as const) {
    rmSync(localPath, { recursive: true, force: true });

    try {
      await execClone(file, args);

      return localPath;
    } catch (err) {
      failures.push(errorMessage(err));
    }
  }

  rmSync(localPath, { recursive: true, force: true });
  throw new Error(`clone failed: ${failures.join("; ")}`);
}

function resolveWithinRepo(root: string, rel: string): string | null {
  const normalizedRoot = realpathSync(root);
  const joined = resolvePath(normalizedRoot, rel);
  const candidate = existsSync(joined) ? realpathSync(joined) : joined;

  if (
    candidate !== normalizedRoot &&
    !candidate.startsWith(
      normalizedRoot.endsWith(pathSep) ? normalizedRoot : normalizedRoot + pathSep,
    )
  )
    return null;

  return candidate;
}

function isBinaryFile(path: string): boolean {
  if (
    [
      ".png",
      ".jpg",
      ".jpeg",
      ".gif",
      ".ico",
      ".webp",
      ".svg",
      ".mp4",
      ".mp3",
      ".zip",
      ".gz",
      ".pdf",
      ".woff",
      ".woff2",
      ".ttf",
      ".exe",
      ".dll",
      ".so",
      ".dylib",
    ].includes(extname(path).toLowerCase())
  )
    return true;

  try {
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(512);
    const n = readSync(fd, buf, 0, 512, 0);
    closeSync(fd);

    for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  } catch {
    return false;
  }

  return false;
}

function buildRepoTree(root: string): string {
  const entries: string[] = [];

  function walk(dir: string, rel: string): void {
    if (entries.length >= MAX_TREE_ENTRIES) return;
    let items: string[];

    try {
      items = readdirSync(dir).sort();
    } catch {
      return;
    }

    for (const item of items) {
      if (entries.length >= MAX_TREE_ENTRIES) return;

      if (item === ".git") continue;
      const relPath = rel ? `${rel}/${item}` : item;
      const full = join(dir, item);
      let stat;

      try {
        stat = statSync(full);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (
          [
            "node_modules",
            "vendor",
            ".next",
            "dist",
            "build",
            "__pycache__",
            ".venv",
            "venv",
            ".git",
          ].includes(item)
        ) {
          entries.push(`${relPath}/ [skipped]`);
          continue;
        }

        entries.push(`${relPath}/`);
        walk(full, relPath);
      } else {
        entries.push(relPath);
      }
    }
  }

  walk(root, "");

  if (entries.length >= MAX_TREE_ENTRIES)
    entries.push(`... (truncated at ${MAX_TREE_ENTRIES} entries)`);

  return entries.join("\n");
}

function readRepoReadme(root: string): string | null {
  for (const name of ["README.md", "readme.md", "README", "README.txt"]) {
    const p = resolveWithinRepo(root, name);

    if (p && existsSync(p)) {
      const content = readFileSync(p, "utf-8");

      return content.length > 8000 ? content.slice(0, 8000) + "\n\n[README truncated]" : content;
    }
  }

  return null;
}

function describeGithubPath(root: string, info: GitHubUrlInfo): string {
  const lines: string[] = [`Cloned to: ${root}`, ""];

  if (info.type === "root") {
    lines.push("## Structure", buildRepoTree(root), "");
    const readme = readRepoReadme(root);

    if (readme) lines.push("## README.md", readme, "");
    lines.push(`Explore further at local path: ${root}`);

    return lines.join("\n");
  }

  const path = info.path ?? "";
  const target = resolveWithinRepo(root, path);

  if (!target || !existsSync(target)) {
    lines.push(
      `Path \`${path}\` not found in clone. Showing repo root instead.`,
      "",
      "## Structure",
      buildRepoTree(root),
      "",
      `Explore further at local path: ${root}`,
    );

    return lines.join("\n");
  }

  const stat = statSync(target);

  if (stat.isDirectory()) {
    lines.push(`## ${path || "/"}`);
    lines.push(
      readdirSync(target)
        .sort()
        .filter((i) => i !== ".git")
        .map((i) => {
          const s = statSync(join(target, i));

          return s.isDirectory() ? `  ${i}/` : `  ${i} (${s.size}B)`;
        })
        .join("\n") || "(empty)",
    );
    lines.push("", `Explore further at local path: ${target}`);

    return lines.join("\n");
  }

  if (isBinaryFile(target)) {
    lines.push(`## ${path}`, `Binary file (${stat.size}B). Full local path: ${target}`);

    return lines.join("\n");
  }

  const content = readFileSync(target, "utf-8");
  lines.push(`## ${path}`);
  lines.push(
    content.length > MAX_FILE_CHARS
      ? content.slice(0, MAX_FILE_CHARS) +
          `\n\n[truncated at ${MAX_FILE_CHARS} chars — full file at ${target}]`
      : content,
  );

  return lines.join("\n");
}

interface GitHubActionsRef {
  repo: string;
  run: string;
  job?: string;
}

function parseGitHubActionsUrl(rawUrl: string): GitHubActionsRef | null {
  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  if (url.hostname.toLowerCase() !== "github.com") return null;
  const match = /^\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/.exec(url.pathname);

  return match ? { repo: match[1], run: match[2], job: match[3] } : null;
}

async function fetchGitHubActions(
  ref: GitHubActionsRef,
  signal?: AbortSignal,
): Promise<{ title: string; content: string }> {
  if (ref.job) {
    const { stdout } = await execCapture(
      "gh",
      ["api", "--allow-escape-sequences", `repos/${ref.repo}/actions/jobs/${ref.job}/logs`],
      GH_TIMEOUT_MS,
      signal,
    );

    return {
      title: `${ref.repo} job ${ref.job} log`,
      content: stripVTControlCharacters(stdout)
        .replace(/^\uFEFF/, "")
        .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /gm, ""),
    };
  }

  const { stdout } = await execCapture(
    "gh",
    ["run", "view", ref.run, "-R", ref.repo],
    GH_TIMEOUT_MS,
    signal,
  );

  return {
    title: `${ref.repo} run ${ref.run}`,
    content: `${stdout.trim()}\n\n[For one job's log, fetch https://github.com/${ref.repo}/actions/runs/${ref.run}/job/<ID>]`,
  };
}

interface GitHubIssueRef {
  owner: string;
  repo: string;
  number: string;
}

function parseGitHubIssueUrl(rawUrl: string): GitHubIssueRef | null {
  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  if (url.hostname.toLowerCase() !== "github.com") return null;
  const segments = url.pathname.split("/").filter(Boolean);

  if (segments.length < 4) return null;
  const [owner, repo, kind, number] = segments;

  if (kind !== "issues" && kind !== "pull") return null;

  if (!/^\d+$/.test(number)) return null;

  return { owner, repo: repo.replace(/\.git$/, ""), number };
}

const GitHubUser = Type.Union([Type.Object({ login: Type.String() }), Type.Null()]);

const GitHubIssue = Type.Object({
  number: Type.Number(),
  title: Type.String(),
  state: Type.String(),
  state_reason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  user: GitHubUser,
  labels: Type.Array(Type.Object({ name: Type.String() })),
  created_at: Type.String(),
  comments: Type.Number(),
  body: Type.Union([Type.String(), Type.Null()]),
  pull_request: Type.Optional(Type.Object({})),
});

const GitHubComments = Type.Array(
  Type.Object({
    user: GitHubUser,
    created_at: Type.String(),
    body: Type.Union([Type.String(), Type.Null()]),
  }),
);

async function fetchGitHubIssue(
  ref: GitHubIssueRef,
  signal?: AbortSignal,
): Promise<{ title: string; content: string }> {
  const base = `repos/${ref.owner}/${ref.repo}/issues/${ref.number}`;
  const { stdout } = await execCapture("gh", ["api", base], GH_TIMEOUT_MS, signal);

  const issue = parseResults(stdout, GitHubIssue, "GitHub");
  const labels = issue.labels.map((l) => l.name).join(", ");

  const lines = [
    `${issue.pull_request ? "Pull request" : "Issue"} ${ref.owner}/${ref.repo}#${issue.number}: ${issue.title}`,
    `State: ${issue.state}${issue.state_reason ? ` (${issue.state_reason})` : ""}`,
    `Author: ${issue.user?.login ?? "unknown"}`,
    labels ? `Labels: ${labels}` : null,
    `Opened: ${issue.created_at}`,
    "",
    issue.body?.trim() || "(no description)",
  ].filter((l) => l !== null);

  if (issue.comments > 0) {
    const { stdout: commentsJson } = await execCapture(
      "gh",
      ["api", `${base}/comments?per_page=30`],
      GH_TIMEOUT_MS,
      signal,
    );

    const comments = parseResults(commentsJson, GitHubComments, "GitHub");

    for (const comment of comments) {
      const body = (comment.body ?? "").trim();
      lines.push(
        "",
        `## Comment by ${comment.user?.login ?? "unknown"} (${comment.created_at})`,
        body.length > MAX_ISSUE_COMMENT_CHARS
          ? `${body.slice(0, MAX_ISSUE_COMMENT_CHARS)}\n[comment truncated]`
          : body || "(empty)",
      );
    }

    if (issue.comments > comments.length) {
      lines.push("", `[${issue.comments} comments total, showing first ${comments.length}]`);
    }
  }

  if (issue.pull_request) {
    lines.push(
      "",
      `[Use github_pr for diffs, checks, and review threads: { pr: ${issue.number}, repo: "${ref.owner}/${ref.repo}" }]`,
    );
  }

  return {
    title: `${ref.owner}/${ref.repo}#${issue.number}: ${issue.title}`,
    content: lines.join("\n"),
  };
}

async function fetchOne(
  url: string,
  signal?: AbortSignal,
  mode: FetchMode = "readable",
): Promise<{ title: string; content: string }> {
  const videoId = parseYouTubeVideoId(url);

  if (videoId) {
    try {
      return await fetchInnertubeTranscript(videoId, signal);
    } catch (err) {
      throw new Error(`YouTube transcript failed: ${errorMessage(err)}`);
    }
  }

  const actionsRef = mode === "raw" ? null : parseGitHubActionsUrl(url);

  if (actionsRef) return fetchGitHubActions(actionsRef, signal);

  const issueRef = mode === "raw" ? null : parseGitHubIssueUrl(url);

  if (issueRef) {
    try {
      return await fetchGitHubIssue(issueRef, signal);
    } catch {}
  }

  const gh = mode === "raw" ? null : parseGitHubUrl(url);
  let cloneFailure: string | undefined;

  if (gh && !gh.refIsFullSha) {
    try {
      return {
        title: gh.path ? `${gh.owner}/${gh.repo} - ${gh.path}` : `${gh.owner}/${gh.repo}`,
        content: describeGithubPath(await cloneGitHubRepo(gh.owner, gh.repo, gh.ref, signal), gh),
      };
    } catch (err) {
      cloneFailure = errorMessage(err);
    }
  }

  try {
    return await fetchPage(url, signal, mode);
  } catch (err) {
    throw cloneFailure ? new Error(`${cloneFailure}; page: ${errorMessage(err)}`) : err;
  }
}

interface CachedExtraction {
  title: string;
  content: string;
  storedAt: number;
}

const extractCache = new Map<string, CachedExtraction>();

async function fetchOneCached(
  url: string,
  signal?: AbortSignal,
  mode: FetchMode = "readable",
): Promise<{ title: string; content: string }> {
  const key = `${mode}:${url}`;
  const hit = extractCache.get(key);

  if (hit && Date.now() - hit.storedAt < 5 * 60_000) {
    extractCache.delete(key);
    extractCache.set(key, hit);

    return { title: hit.title, content: hit.content };
  }

  extractCache.delete(key);

  const extracted = await fetchOne(url, signal, mode);

  if (extracted.content.length <= 2_000_000) {
    extractCache.set(key, { ...extracted, storedAt: Date.now() });

    while (extractCache.size > 16) {
      const oldest = extractCache.keys().next().value;

      if (oldest === undefined) break;
      extractCache.delete(oldest);
    }
  }

  return extracted;
}

const nonEmptyText = Type.String({ minLength: 1 });

function nonBlank(many: string[] | undefined, one: string | undefined) {
  return (many ?? (one ? [one] : [])).filter((s) => s.trim().length > 0);
}

function missingInput(one: string, many: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: `Error: no ${one} provided. Use '${one}' or '${many}'.`,
      },
    ],
    details: {},
    isError: true,
  };
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.find((c) => c.type === "text")?.text ?? "";
}

function errorLine(
  name: string,
  result: { content: Array<{ type: string; text?: string }> },
  theme: Theme,
): Text {
  const text = resultText(result);

  return new Text(
    theme.fg(
      "error",
      `  ${name} — ${text.split("\n").find((l) => /error/i.test(l)) ?? text.split("\n")[0] ?? "failed"}`,
    ),
    0,
    0,
  );
}

// Root must be a plain Type.Object: pi-ai sends Anthropic only the root
// `properties`, so an Intersect or Union root reaches the model as `{}`.
const searchParams = Type.Object({
  query: Type.Optional(
    Type.String({
      minLength: 1,
      description: "One query. Use queries for several.",
    }),
  ),
  queries: Type.Optional(
    Type.Array(nonEmptyText, {
      minItems: 1,
      description: "Varied queries for broad research.",
    }),
  ),
  numResults: Type.Optional(
    Type.Number({
      minimum: 1,
      maximum: 10,
      default: 5,
      description: "Results per query. Raise it only when the task needs breadth.",
    }),
  ),
  domains: Type.Optional(
    Type.Array(nonEmptyText, {
      description: 'Only these domains, or "-domain" to exclude one. Applies to every query.',
    }),
  ),
  recency: Type.Optional(
    Type.Enum(["day", "week", "month", "year"], {
      description: "Only pages published in this period.",
    }),
  ),
});

const fetchParams = Type.Object({
  url: Type.Optional(
    Type.String({
      minLength: 1,
      description: "One URL. Use urls for several.",
    }),
  ),
  urls: Type.Optional(
    Type.Array(nonEmptyText, {
      minItems: 1,
      description: "URLs to fetch in one call.",
    }),
  ),
  mode: Type.Optional(
    Type.Enum(["readable", "raw"], {
      description:
        'Use "raw" for the unprocessed body when the target is JSON or the extraction looks wrong.',
    }),
  ),
  offset: Type.Optional(
    Type.Number({
      minimum: 0,
      description: "Character position to continue from. Ignored when find is set.",
    }),
  ),
  find: Type.Optional(
    Type.Array(nonEmptyText, {
      minItems: 1,
      description:
        "Return only passages around these strings, ignoring case, instead of the whole page.",
    }),
  ),
});

type QueryOutcome = {
  query: string;
  results: SearchResult[];
  dropped: number;
  provider: string;
  error: string | null;
  usage: Usage | undefined;
};

type FetchedPage = {
  url: string;
  title: string;
  content: string;
  error: string | null;
};

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (event) => {
    if (event.reason === "startup") sweepDeadClones();
  });
  pi.on("session_shutdown", (event) => {
    if (event.reason !== "quit") return;
    cloneCache.clear();
    rmSync(GITHUB_CLONE_DIR, { recursive: true, force: true });
  });

  pi.registerTool<
    typeof searchParams,
    { queries?: string[]; totalResults?: number; providers?: string[]; costUsd?: number }
  >({
    name: "web_search",
    label: "Web Search",
    description: `Search the web. Each result is a title, a URL, a publish date when known, and a snippet, so fetch a result when the snippet does not settle the question. The current year is ${new Date().getFullYear()}; put it in the query when recency matters.`,
    annotations: { readOnlyHint: true, openWorldHint: true },
    renderResult(result, options, theme: Theme, context) {
      if (context.isError) return errorLine("web_search", result, theme);

      if (options.expanded) return new Text(resultText(result), 0, 0);
      const d = result.details;

      return new Text(
        theme.fg(
          "dim",
          `  web_search "${d.queries?.join(", ") ?? ""}" — ${d.totalResults ?? 0} results`,
        ),
        0,
        0,
      );
    },
    parameters: searchParams,
    outputSchema: Type.Object({
      queries: Type.Array(
        Type.Object({
          query: Type.String(),
          results: Type.Array(
            Type.Object({
              title: Type.String(),
              url: Type.String(),
              content: Type.String(),
              published: Type.Optional(Type.String({ description: "YYYY-MM-DD" })),
            }),
          ),
          error: Type.Union([Type.String(), Type.Null()]),
        }),
      ),
    }),
    async execute(_callId, params, signal, _onUpdate, ctx) {
      const queryList = nonBlank(params.queries, params.query);

      if (queryList.length === 0) return missingInput("query", "queries");
      const numResults = Math.min(Math.max(Math.floor(params.numResults ?? 5), 1), 10);

      const ranker = await findRanker(ctx);
      const filters = buildFilters(params.domains ?? [], params.recency);

      const spend = { usd: 0 };

      const queryResults = await exaSpend.run(spend, () =>
        mapLimit(queryList, 4, async (query): Promise<QueryOutcome> => {
          try {
            const { results, provider } = await runSearch(
              query,
              ranker ? Math.min(numResults * 2, RERANK_MAX_CANDIDATES) : numResults,
              filters,
              signal,
            );

            const ranked = await rerankResults(ctx, ranker, query, dedupResults(results), signal);

            const shown = ranked.results.slice(0, numResults);

            return {
              query,
              results: shown,
              dropped: shown.length < numResults ? ranked.dropped : 0,
              provider,
              error: null,
              usage: ranked.usage,
            };
          } catch (err) {
            return {
              query,
              results: [],
              dropped: 0,
              provider: "none",
              error: errorMessage(err),
              usage: undefined,
            };
          }
        }),
      );

      let output = "";
      let totalResults = 0;

      const structured: {
        query: string;
        results: SearchResult[];
        error: string | null;
      }[] = [];

      for (const { query, results, dropped, error } of queryResults) {
        if (queryList.length > 1) output += `## Query: "${query}"\n\n`;

        if (error) {
          structured.push({ query, results: [], error });
          output += `0 results (error: ${error})\n\n`;
          continue;
        }

        structured.push({
          query,
          results,
          error: null,
        });
        totalResults += results.length;

        const droppedNote = dropped
          ? `${dropped} off-topic result${dropped === 1 ? "" : "s"} dropped. Rephrase the query if these do not answer it.\n\n`
          : "";

        if (results.length === 0) {
          output += `0 results.\n\n${droppedNote}`;
          continue;
        }

        output +=
          results
            .map(
              (r, i) =>
                `${i + 1}. ${r.title}${r.published ? ` (${r.published})` : ""}\n   ${r.url}\n   ${r.content.slice(0, 400).replace(/\s+/g, " ")}`,
            )
            .join("\n\n") + `\n\n${droppedNote}`;
      }

      const usages = queryResults.flatMap((r) => (r.usage ? [r.usage] : []));

      return {
        content: [
          {
            type: "text",
            text:
              output.trim() ||
              `0 results across ${queryList.length} quer${queryList.length === 1 ? "y" : "ies"}.`,
          },
        ],
        details: {
          queries: queryList,
          totalResults,
          providers: [...new Set(queryResults.map((r) => r.provider))],
          costUsd: spend.usd,
        },
        usage: usages.length ? usages.reduce(addUsage) : undefined,
        structuredContent: { queries: structured },
        isError: queryResults.every((r) => r.error),
      };
    },
  });

  pi.registerTool<typeof fetchParams, { urls?: string[]; ok?: number; costUsd?: number }>({
    name: "fetch_content",
    label: "Fetch Content",
    description:
      "Fetch web content as markdown. A PDF returns its text by page. A GitHub code link returns a local path to read files from. A GitHub issue or pull link returns the thread with its comments. A GitHub Actions run link returns its jobs, and a job link returns its log. A video link returns the transcript. For PR diffs, checks, or review threads, use github_pr instead.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    renderResult(result, options, theme: Theme, context) {
      if (context.isError) return errorLine("fetch_content", result, theme);

      if (options.expanded) return new Text(resultText(result), 0, 0);
      const d = result.details;

      return new Text(
        theme.fg("dim", `  fetch_content — ${d.ok ?? 0}/${d.urls?.length ?? 0} ok`),
        0,
        0,
      );
    },
    parameters: fetchParams,
    outputSchema: Type.Object({
      pages: Type.Array(
        Type.Object({
          url: Type.String(),
          title: Type.String(),
          content: Type.String({ description: "Markdown, or a local path" }),
          error: Type.Union([Type.String(), Type.Null()]),
        }),
      ),
    }),
    async execute(_callId, params, signal) {
      const urlList = nonBlank(params.urls, params.url);

      if (urlList.length === 0) return missingInput("url", "urls");

      const spend = { usd: 0 };

      const results = await exaSpend.run(spend, () =>
        mapLimit(urlList, 3, async (url): Promise<FetchedPage> => {
          try {
            const { title, content } = await fetchOneCached(url, signal, params.mode ?? "readable");

            return {
              url,
              title,
              content: params.find?.length
                ? findPassages(content, params.find)
                : withContinuationFooter(content, Math.max(Math.floor(params.offset ?? 0), 0), url),
              error: null,
            };
          } catch (err) {
            return { url, title: "", content: "", error: errorMessage(err) };
          }
        }),
      );

      return {
        content: [
          {
            type: "text",
            text: results
              .map((r) =>
                r.error
                  ? `## ${r.url}\nError: ${r.error}`
                  : `## ${r.title}\n${r.url}\n\n${r.content}`,
              )
              .join("\n\n---\n\n"),
          },
        ],
        details: { urls: urlList, ok: results.filter((r) => !r.error).length, costUsd: spend.usd },
        structuredContent: { pages: results },
        isError: results.every((r) => r.error),
      };
    },
  });
}
