/* eslint-disable no-await-in-loop, promise/prefer-await-to-then, unicorn/import-style */
// Mirrors Claude Code cloud sessions (claude.ai/code) into local JSONL files
// shaped like Claude Code transcripts, so the normal Claude parser and file
// fingerprinting handle them. Remote Control ("bridge") sessions run on a
// local machine and are already in ~/.claude/projects, so they are skipped.
import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

const API = "https://api.anthropic.com/v1/code/sessions";
const CLOUD_ENVIRONMENT = "anthropic_cloud";
const EVENTS_PAGE_SIZE = 1000;
const SESSIONS_PAGE_SIZE = 100;
// Guards against an API that keeps returning a next-page cursor forever.
const MAX_PAGES = 500;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_USER_TEXT = 2000;

export interface ClaudeCloudAccount {
  accessToken: string;
  accountId: string;
  organizationId: string;
}

const oauthAccountSchema = z.object({
  oauthAccount: z.object({
    accountUuid: z.uuid(),
    organizationUuid: z.uuid(),
  }),
});
const credentialsSchema = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1),
    expiresAt: z.number().optional(),
  }),
});

const readCredentials = async (
  claudeHome: string
): Promise<string | undefined> => {
  if (process.platform === "darwin") {
    const result = Bun.spawnSync(
      [
        "security",
        "find-generic-password",
        "-s",
        "Claude Code-credentials",
        "-w",
      ],
      { stderr: "ignore" }
    );
    if (result.exitCode === 0) {
      return result.stdout.toString().trim();
    }
  }
  const file = Bun.file(join(claudeHome, ".credentials.json"));
  return (await file.exists()) ? await file.text() : undefined;
};

/** The signed-in Claude Code account, or undefined without a usable login. */
export const readClaudeCloudAccount = async (
  home: string,
  claudeHome: string
): Promise<ClaudeCloudAccount | undefined> => {
  try {
    const configPath = process.env.CLAUDE_CONFIG_DIR
      ? join(claudeHome, ".claude.json")
      : join(home, ".claude.json");
    const { oauthAccount } = oauthAccountSchema.parse(
      await Bun.file(configPath).json()
    );
    const raw = await readCredentials(claudeHome);
    if (!raw) {
      return undefined;
    }
    const { claudeAiOauth } = credentialsSchema.parse(JSON.parse(raw));
    // Claude Code refreshes an expired token the next time it runs.
    if (claudeAiOauth.expiresAt && claudeAiOauth.expiresAt <= Date.now()) {
      return undefined;
    }
    return {
      accessToken: claudeAiOauth.accessToken,
      accountId: oauthAccount.accountUuid,
      organizationId: oauthAccount.organizationUuid,
    };
  } catch {
    return undefined;
  }
};

const sessionsPageSchema = z.object({
  data: z.array(
    z.object({
      environment_kind: z.string().optional(),
      id: z.string().regex(/^[\w-]+$/u),
      last_event_at: z.string().nullish(),
      title: z.string().nullish(),
    })
  ),
  next_cursor: z.string().nullish(),
});
const eventsPageSchema = z.object({
  data: z.array(
    z.object({
      created_at: z.string().optional(),
      payload: z.record(z.string(), z.unknown()),
    })
  ),
  next_cursor: z.string().nullish(),
  resume_cursor: z.union([z.string(), z.number()]).nullish(),
});
const usageSchema = z.object({
  cacheRead: z.number(),
  cacheWrite: z.number(),
  input: z.number(),
  output: z.number(),
});
type Usage = z.infer<typeof usageSchema>;
const sessionStateSchema = z.object({
  // The last turn result's cumulative per-model usage.
  cumulative: z.record(z.string(), usageSchema).optional(),
  lastEventAt: z.string().optional(),
  resumeCursor: z.string().optional(),
  title: z.string().optional(),
  // Assistant usage seen since the last turn result, keyed by message id.
  turn: z
    .record(z.string(), z.object({ model: z.string(), usage: usageSchema }))
    .optional(),
});
export type ClaudeCloudSessionState = z.infer<typeof sessionStateSchema>;

const request = async <Schema extends z.ZodType>(
  account: ClaudeCloudAccount,
  url: URL,
  schema: Schema
): Promise<z.infer<Schema>> => {
  const response = await fetch(url, {
    headers: {
      "anthropic-version": "2023-06-01",
      authorization: `Bearer ${account.accessToken}`,
      "x-organization-uuid": account.organizationId,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Claude cloud sessions returned ${response.status}`);
  }
  return schema.parse(await response.json());
};

const clip = (text: string): string => text.slice(0, MAX_USER_TEXT);
const textBlockSchema = z.object({
  text: z.string().transform(clip),
  type: z.literal("text"),
});
// User content is a string or a list of blocks; only text blocks are kept.
const userContentSchema = z.union([
  z.string().transform(clip),
  z.array(z.unknown()).transform((blocks) =>
    blocks.flatMap((block) => {
      const parsed = textBlockSchema.safeParse(block);
      return parsed.success ? [parsed.data] : [];
    })
  ),
]);

// Missing, negative or non-numeric counts read as zero.
const tokenCount = z.number().positive().catch(0);
const apiUsageSchema = z
  .object({
    cache_creation_input_tokens: tokenCount,
    cache_read_input_tokens: tokenCount,
    input_tokens: tokenCount,
    output_tokens: tokenCount,
  })
  .transform((usage): Usage => ({
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite: usage.cache_creation_input_tokens,
    input: usage.input_tokens,
    output: usage.output_tokens,
  }));
const modelUsageSchema = z.record(
  z.string(),
  z
    .object({
      cacheCreationInputTokens: tokenCount,
      cacheReadInputTokens: tokenCount,
      inputTokens: tokenCount,
      outputTokens: tokenCount,
    })
    .transform((usage): Usage => ({
      cacheRead: usage.cacheReadInputTokens,
      cacheWrite: usage.cacheCreationInputTokens,
      input: usage.inputTokens,
      output: usage.outputTokens,
    }))
);
const assistantUsageSchema = z.object({
  id: z.string(),
  model: z.string(),
  usage: apiUsageSchema,
});
const optionalString = z.string().nullable().catch(null);
const resultSchema = z.object({
  modelUsage: modelUsageSchema.catch({}),
  usage: apiUsageSchema.nullable().catch(null),
  uuid: optionalString,
});
type Turn = NonNullable<ClaudeCloudSessionState["turn"]>;
type Cumulative = NonNullable<ClaudeCloudSessionState["cumulative"]>;
type SessionEvent = z.infer<typeof eventsPageSchema>["data"][number];
interface Corrections {
  cumulative: Cumulative;
  lines: string[];
}

const trackAssistant = (
  turn: Turn,
  { id, model, usage }: z.infer<typeof assistantUsageSchema>
): void => {
  if (model === "<synthetic>") {
    return;
  }
  const previous = turn[id]?.usage;
  turn[id] = {
    model,
    usage: {
      cacheRead: Math.max(previous?.cacheRead ?? 0, usage.cacheRead),
      cacheWrite: Math.max(previous?.cacheWrite ?? 0, usage.cacheWrite),
      input: Math.max(previous?.input ?? 0, usage.input),
      output: Math.max(previous?.output ?? 0, usage.output),
    },
  };
};

const ZERO: Usage = { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 };
const FIELDS = ["cacheRead", "cacheWrite", "input", "output"] as const;

const correctionLine = (
  id: string,
  model: string,
  usage: Usage,
  timestamp?: string
): string | undefined =>
  FIELDS.some((field) => usage[field] > 0)
    ? JSON.stringify({
        message: {
          content: [],
          id,
          model,
          usage: {
            cache_creation_input_tokens: usage.cacheWrite,
            cache_read_input_tokens: usage.cacheRead,
            input_tokens: usage.input,
            output_tokens: usage.output,
          },
        },
        timestamp,
        type: "assistant",
      })
    : undefined;

/**
 * Cloud assistant events carry the usage known when a message starts, so
 * output tokens are mostly missing, and side requests (titles, compaction)
 * emit no assistant event. Each turn result carries cumulative per-model
 * totals (`modelUsage`, reset when the cloud worker restarts), so emit the
 * turn's unseen remainder as one extra row per model. Results without
 * `modelUsage` fall back to the turn's own `usage`.
 */
const turnCorrections = (
  turn: Turn,
  cumulative: Cumulative,
  result: z.infer<typeof resultSchema>,
  timestamp?: string
): Corrections => {
  const resultId = result.uuid;
  if (!resultId) {
    return { cumulative, lines: [] };
  }
  const seen = new Map<string, Usage>();
  for (const { model, usage } of Object.values(turn)) {
    const sum = seen.get(model) ?? { ...ZERO };
    for (const field of FIELDS) {
      sum[field] += usage[field];
    }
    seen.set(model, sum);
  }
  const remainder = (model: string, total: Usage, previous = ZERO): Usage => {
    const already = seen.get(model) ?? ZERO;
    const usage = { ...ZERO };
    for (const field of FIELDS) {
      usage[field] = Math.max(
        0,
        total[field] - previous[field] - already[field]
      );
    }
    return usage;
  };
  const totals = Object.entries(result.modelUsage);
  if (totals.length === 0) {
    const model = Object.values(turn).at(-1)?.model;
    if (!model || !result.usage) {
      return { cumulative, lines: [] };
    }
    const line = correctionLine(
      `${resultId}:usage`,
      model,
      remainder(model, result.usage),
      timestamp
    );
    return { cumulative, lines: line ? [line] : [] };
  }
  const restarted = totals.some(([model, total]) =>
    FIELDS.some((field) => total[field] < (cumulative[model]?.[field] ?? 0))
  );
  const lines: string[] = [];
  for (const [model, total] of totals) {
    const line = correctionLine(
      `${resultId}:${model}`,
      model,
      remainder(model, total, restarted ? ZERO : cumulative[model]),
      timestamp
    );
    if (line) {
      lines.push(line);
    }
  }
  return { cumulative: Object.fromEntries(totals), lines };
};

/** Keeps only the transcript fields the Claude parser reads. */
const transcriptLine = (
  payload: SessionEvent["payload"]
): string | undefined => {
  const message = z.record(z.string(), z.unknown()).safeParse(payload.message);
  if (!message.success) {
    return undefined;
  }
  if (payload.type === "assistant") {
    return JSON.stringify({
      ...payload,
      message: { ...message.data, content: [] },
    });
  }
  if (payload.type === "user") {
    return JSON.stringify({
      ...payload,
      message: {
        ...message.data,
        content: userContentSchema.safeParse(message.data.content).data,
      },
    });
  }
  return undefined;
};

interface Progress {
  cumulative: Cumulative;
  turn: Turn;
}

/** Turns a page of events into transcript lines, tracking usage in `progress`. */
const eventLines = (progress: Progress, events: SessionEvent[]): string[] => {
  const lines: string[] = [];
  for (const { created_at: createdAt, payload } of events) {
    const timestamp = optionalString.parse(payload.timestamp) ?? createdAt;
    const assistant = assistantUsageSchema.safeParse(payload.message);
    if (payload.type === "assistant" && assistant.success) {
      trackAssistant(progress.turn, assistant.data);
    }
    if (payload.type === "result") {
      const corrections = turnCorrections(
        progress.turn,
        progress.cumulative,
        resultSchema.parse(payload),
        timestamp
      );
      lines.push(...corrections.lines);
      progress.cumulative = corrections.cumulative;
      progress.turn = {};
      continue;
    }
    const line = transcriptLine({ ...payload, timestamp });
    if (line) {
      lines.push(line);
    }
  }
  return lines;
};

export const claudeCloudStatePath = (transcriptPath: string): string =>
  transcriptPath.replace(/\.jsonl$/u, ".json");

const readState = async (path: string): Promise<ClaudeCloudSessionState> => {
  try {
    return sessionStateSchema.parse(await Bun.file(path).json());
  } catch {
    return {};
  }
};

export const readClaudeCloudTitle = async (
  transcriptPath: string
): Promise<string | undefined> => {
  const state = await readState(claudeCloudStatePath(transcriptPath));
  return state.title;
};

const syncSession = async (
  account: ClaudeCloudAccount,
  directory: string,
  session: z.infer<typeof sessionsPageSchema>["data"][number]
): Promise<void> => {
  const transcriptPath = join(directory, `${session.id}.jsonl`);
  const statePath = claudeCloudStatePath(transcriptPath);
  const state = await readState(statePath);
  const lastEventAt = session.last_event_at ?? undefined;
  const title = session.title?.trim() || undefined;
  if (
    state.resumeCursor &&
    state.lastEventAt === lastEventAt &&
    (await Bun.file(transcriptPath).exists())
  ) {
    if (state.title !== title) {
      await Bun.write(statePath, JSON.stringify({ ...state, title }));
    }
    return;
  }
  // Without a resume cursor the transcript is rebuilt from the first event.
  let cursor = (await Bun.file(transcriptPath).exists())
    ? state.resumeCursor
    : undefined;
  if (!cursor) {
    await Bun.write(transcriptPath, "");
  }
  let resumeCursor = cursor;
  const progress: Progress = cursor
    ? { cumulative: { ...state.cumulative }, turn: { ...state.turn } }
    : { cumulative: {}, turn: {} };
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(`${API}/${session.id}/events`);
    url.searchParams.set("sort_order", "asc");
    url.searchParams.set("limit", String(EVENTS_PAGE_SIZE));
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    const events = await request(account, url, eventsPageSchema);
    const lines = eventLines(progress, events.data);
    if (lines.length > 0) {
      await appendFile(transcriptPath, `${lines.join("\n")}\n`);
    }
    if (events.resume_cursor !== null && events.resume_cursor !== undefined) {
      resumeCursor = String(events.resume_cursor);
    }
    if (!events.next_cursor || events.data.length === 0) {
      break;
    }
    cursor = events.next_cursor;
  }
  await Bun.write(
    statePath,
    JSON.stringify({ ...progress, lastEventAt, resumeCursor, title })
  );
};

/** Downloads new events for the account's cloud sessions into `directory`. */
export const syncClaudeCloudSessions = async (
  account: ClaudeCloudAccount,
  directory: string
): Promise<void> => {
  await mkdir(directory, { recursive: true });
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(API);
    url.searchParams.set("limit", String(SESSIONS_PAGE_SIZE));
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    const sessions = await request(account, url, sessionsPageSchema);
    for (const session of sessions.data) {
      if (session.environment_kind === CLOUD_ENVIRONMENT) {
        await syncSession(account, directory, session);
      }
    }
    if (!sessions.next_cursor || sessions.data.length === 0) {
      return;
    }
    cursor = sessions.next_cursor;
  }
};

/** Deletes cached accounts other than `keepAccountId`. */
export const pruneClaudeCloudCache = async (
  root: string,
  keepAccountId?: string
): Promise<void> => {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry !== keepAccountId) {
      await rm(join(root, entry), { force: true, recursive: true });
    }
  }
};
