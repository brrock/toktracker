/* eslint-disable no-await-in-loop, unicorn/import-style */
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
  lastEventAt: z.string().optional(),
  resumeCursor: z.string().optional(),
  title: z.string().optional(),
  // The last turn result's cumulative per-model usage.
  cumulative: z.record(z.string(), usageSchema).optional(),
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
      authorization: `Bearer ${account.accessToken}`,
      "anthropic-version": "2023-06-01",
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

const userText = (content: unknown): unknown => {
  if (typeof content === "string") {
    return content.slice(0, MAX_USER_TEXT);
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  return content
    .filter(
      (block): block is { text: string; type: "text" } =>
        typeof block === "object" &&
        block !== null &&
        "type" in block &&
        block.type === "text" &&
        "text" in block &&
        typeof block.text === "string"
    )
    .map((block) => ({
      text: block.text.slice(0, MAX_USER_TEXT),
      type: "text",
    }));
};

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
const recordSchema = z.record(z.string(), z.unknown());
const assistantUsageSchema = z.object({
  id: z.string(),
  model: z.string(),
  usage: recordSchema,
});
type Turn = NonNullable<ClaudeCloudSessionState["turn"]>;

const trackAssistant = (turn: Turn, payload: Record<string, unknown>): void => {
  const parsed = assistantUsageSchema.safeParse(payload.message);
  if (!parsed.success || parsed.data.model === "<synthetic>") {
    return;
  }
  const { id, model, usage } = parsed.data;
  const previous = turn[id]?.usage;
  turn[id] = {
    model,
    usage: {
      cacheRead: Math.max(
        previous?.cacheRead ?? 0,
        count(usage.cache_read_input_tokens)
      ),
      cacheWrite: Math.max(
        previous?.cacheWrite ?? 0,
        count(usage.cache_creation_input_tokens)
      ),
      input: Math.max(previous?.input ?? 0, count(usage.input_tokens)),
      output: Math.max(previous?.output ?? 0, count(usage.output_tokens)),
    },
  };
};

const ZERO: Usage = { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 };
const FIELDS = ["cacheRead", "cacheWrite", "input", "output"] as const;
const modelUsageSchema = z.record(z.string(), recordSchema);
type Cumulative = NonNullable<ClaudeCloudSessionState["cumulative"]>;

const correctionLine = (
  id: string,
  model: string,
  usage: Usage,
  timestamp: unknown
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
  payload: Record<string, unknown>,
  timestamp: unknown
): string[] => {
  const resultId = typeof payload.uuid === "string" ? payload.uuid : undefined;
  if (!resultId) {
    return [];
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
  const parsed = modelUsageSchema.safeParse(payload.modelUsage);
  const totals = Object.entries(parsed.success ? parsed.data : {}).map(
    ([model, value]): [string, Usage] => [
      model,
      {
        cacheRead: count(value.cacheReadInputTokens),
        cacheWrite: count(value.cacheCreationInputTokens),
        input: count(value.inputTokens),
        output: count(value.outputTokens),
      },
    ]
  );
  if (totals.length === 0) {
    const model = Object.values(turn).at(-1)?.model;
    const usage = recordSchema.safeParse(payload.usage);
    if (!model || !usage.success) {
      return [];
    }
    const line = correctionLine(
      `${resultId}:usage`,
      model,
      remainder(model, {
        cacheRead: count(usage.data.cache_read_input_tokens),
        cacheWrite: count(usage.data.cache_creation_input_tokens),
        input: count(usage.data.input_tokens),
        output: count(usage.data.output_tokens),
      }),
      timestamp
    );
    return line ? [line] : [];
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
  for (const model of Object.keys(cumulative)) {
    delete cumulative[model];
  }
  Object.assign(cumulative, Object.fromEntries(totals));
  return lines;
};

/** Keeps only the transcript fields the Claude parser reads. */
const transcriptLine = (
  payload: Record<string, unknown>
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
      message: { ...message.data, content: userText(message.data.content) },
    });
  }
  return undefined;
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
): Promise<string | undefined> =>
  (await readState(claudeCloudStatePath(transcriptPath))).title;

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
  const turn: Turn = cursor ? { ...state.turn } : {};
  const cumulative: Cumulative = cursor ? { ...state.cumulative } : {};
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(`${API}/${session.id}/events`);
    url.searchParams.set("sort_order", "asc");
    url.searchParams.set("limit", String(EVENTS_PAGE_SIZE));
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    const events = await request(account, url, eventsPageSchema);
    const lines: string[] = [];
    for (const { created_at: createdAt, payload } of events.data) {
      if (payload.type === "assistant") {
        trackAssistant(turn, payload);
      }
      if (payload.type === "result") {
        lines.push(
          ...turnCorrections(
            turn,
            cumulative,
            payload,
            payload.timestamp ?? createdAt
          )
        );
        for (const id of Object.keys(turn)) {
          delete turn[id];
        }
        continue;
      }
      const line = transcriptLine({
        ...payload,
        timestamp: payload.timestamp ?? createdAt,
      });
      if (line) {
        lines.push(line);
      }
    }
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
    JSON.stringify({ cumulative, lastEventAt, resumeCursor, title, turn })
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
