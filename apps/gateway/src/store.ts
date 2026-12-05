import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type {
  DashboardSummary,
  IngestRequest,
  SessionSort,
  SessionSummary,
  SessionUsagePart,
  TimeRange,
  TokenBreakdown,
  UsageDetail,
  UsageMessage,
} from "@toktracker/shared";
import {
  canonicalModelId,
  clampCursorSyncIntervalMs,
  DEFAULT_CURSOR_SYNC_INTERVAL_MS,
  isHermesMessage,
  projectLabel,
  summarize,
  totalTokens,
} from "@toktracker/token-calc";
import { z } from "zod";

const pad = (value: number): string => value.toString().padStart(2, "0");
const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
const INGESTION_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
// A Claude account's cloud sessions move to another computer once its owner
// has stopped renewing the lease for this long.
export const CLAUDE_CLOUD_LEASE_TTL_MS = 15 * 60 * 1000;
// Queued commands can carry Cursor session tokens; never keep them at rest
// indefinitely for devices that stopped polling.
const CURSOR_COMMAND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DASHBOARD_LAST_SEEN_RESOLUTION_MS = 60 * 1000;
const MILLISECOND_TIMESTAMP_THRESHOLD = 1_000_000_000_000;
// Summaries are recomputed whenever usage changes; the TTL only bounds how
// stale rolling windows (such as "last 7 days") can get between ingests.
const SUMMARY_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHED_SUMMARIES = 32;
const LOCAL_DATE_PATTERN = /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})$/u;
// After an ingest, recompute summaries a dashboard asked for recently so the
// next page load is served from cache instead of rescanning all usage.
const SUMMARY_WARMUP_DELAY_MS = 2000;
const SUMMARY_WARMUP_WINDOW_MS = 15 * 60 * 1000;

export type SummaryArguments = [
  deviceIds: string[],
  range: TimeRange,
  includeAllDevices: boolean,
  sessionSort: SessionSort,
  date?: string,
];

export type SummaryWorkerTask =
  | { args: SummaryArguments; kind: "summary" }
  | { kind: "sessions" };
export interface SummaryWorkerRequest {
  databasePath: string;
  id: number;
  task: SummaryWorkerTask;
}
export interface SummaryWorkerResponse {
  error?: string;
  id: number;
  result?: DashboardSummary | SessionSummary[];
}

// Summaries scan every usage row in range and take seconds on large
// histories. Running them on a worker keeps ingestion, static assets and
// other API requests responsive while a dashboard summary is computed.
const summaryWorkerUrl = (): URL => {
  const bundled = new URL("summary-worker.js", import.meta.url);
  return existsSync(fileURLToPath(bundled))
    ? bundled
    : new URL("summary-worker.ts", import.meta.url);
};
const SYNARA_HOST_CONTEXT =
  /<synara_host_context>[\s\S]*?<\/synara_host_context>/giu;

const hashSecret = (value: string): string =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex");
const randomToken = (): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const normalizePairingCode = (value: string): string =>
  value.replaceAll(/[^a-zA-Z0-9]/gu, "").toUpperCase();
const generatePairingCode = (): string =>
  normalizePairingCode(crypto.randomUUID())
    .slice(0, 16)
    .match(/.{1,4}/gu)
    ?.join("-") ?? crypto.randomUUID();

export interface DashboardDevice {
  id: string;
  name: string;
  createdAt: number;
  lastSeen: number;
}

export interface DashboardCredentials {
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
  refreshTokenExpiresAt: number;
}

export interface ClientAutoUpdateSettings {
  channel: "nightly" | "stable";
  enabled: boolean;
  windowEndHour: number;
  windowStartHour: number;
}

export type ClientUpdateResultStatus = "failed" | "updated";

export interface ClientUpdateResult {
  at: number;
  error?: string;
  status: ClientUpdateResultStatus;
  version?: string;
}

/** A dashboard-triggered update that bypasses the maintenance window. */
export interface ClientUpdateRequest {
  changelog: string;
  channel: "nightly" | "stable";
  createdAt: number;
  deviceIds: string[];
  id: string;
  releaseUrl?: string;
  results: Record<string, ClientUpdateResult>;
  version: string;
}

export interface ClientUpdateRequestDraft {
  changelog: string;
  channel: "nightly" | "stable";
  deviceIds: string[];
  releaseUrl?: string;
  version: string;
}

export interface CursorAccountStatus {
  cloudAgentApiKeyConfigured?: boolean;
  id: string;
  isActive: boolean;
  label?: string;
}

export interface CursorDeviceStatus {
  accounts: CursorAccountStatus[];
  desktopEmail?: string;
  desktopSignedIn: boolean;
  deviceId: string;
  lastError?: string;
  lastSyncAt?: number;
  syncIntervalMs: number;
}

export type CursorDeviceCommand =
  | { accountId: string; id: string; type: "remove-account" }
  | { accountId: string; id: string; type: "switch-account" }
  | {
      cloudAgentApiKey?: string;
      id: string;
      label?: string;
      token: string;
      type: "add-account";
    }
  | {
      accountId: string;
      cloudAgentApiKey: string;
      id: string;
      type: "set-api-key";
    }
  | { id: string; type: "import-desktop" };

export type CursorCommandDraft =
  | { accountId: string; type: "remove-account" }
  | { accountId: string; type: "switch-account" }
  | {
      cloudAgentApiKey?: string;
      label?: string;
      token: string;
      type: "add-account";
    }
  | { accountId: string; cloudAgentApiKey: string; type: "set-api-key" }
  | { type: "import-desktop" };

export interface CursorDashboardSettings {
  cloudAgentApiKey?: string;
  enabled: boolean;
  includeAutomations: boolean;
  includeCloudAgents: boolean;
  syncIntervalMs: number;
  t3Home?: string;
  useT3CodeLocalSessions: boolean;
}

export interface CopilotDashboardSettings {
  enabled: boolean;
  importDesktop: boolean;
  importOtel: boolean;
  importVsCode: boolean;
  otelExporterFile?: string;
}

export interface ProviderDashboardSettings {
  copilot: CopilotDashboardSettings;
  cursor: CursorDashboardSettings;
}

export interface CursorDashboardOverview extends CursorDashboardSettings {
  devices: (CursorDeviceStatus & {
    name?: string;
    updatedAt: number;
  })[];
}

export interface CloudAgentAccount {
  apiKey: string;
  id: string;
  label: string;
}

export interface CloudAgentAccountOverview {
  id: string;
  label: string;
}

const clientAutoUpdateSettingsSchema: z.ZodType<ClientAutoUpdateSettings> =
  z.object({
    channel: z.enum(["stable", "nightly"]),
    enabled: z.boolean(),
    windowEndHour: z.number().int().min(0).max(23),
    windowStartHour: z.number().int().min(0).max(23),
  });

const clientUpdateRequestSchema: z.ZodType<ClientUpdateRequest> = z.object({
  changelog: z.string(),
  channel: z.enum(["stable", "nightly"]),
  createdAt: z.number(),
  deviceIds: z.array(z.string()),
  id: z.string(),
  releaseUrl: z.string().optional(),
  results: z.record(
    z.string(),
    z.object({
      at: z.number(),
      error: z.string().optional(),
      status: z.enum(["failed", "updated"]),
      version: z.string().optional(),
    })
  ),
  version: z.string(),
});

const DEFAULT_CLIENT_AUTO_UPDATE_SETTINGS: ClientAutoUpdateSettings = {
  channel: "stable",
  enabled: false,
  windowEndHour: 4,
  windowStartHour: 2,
};

const cursorAccountStatusSchema = z.object({
  cloudAgentApiKeyConfigured: z.boolean().optional(),
  id: z.string().trim().min(1).max(128),
  isActive: z.boolean(),
  label: z.string().trim().max(128).optional(),
});
const cursorDeviceStatusSchema: z.ZodType<
  Omit<CursorDeviceStatus, "deviceId">
> = z.object({
  accounts: z.array(cursorAccountStatusSchema).max(50),
  desktopEmail: z.string().trim().max(320).optional(),
  desktopSignedIn: z.boolean(),
  lastError: z.string().trim().max(1024).optional(),
  lastSyncAt: z.number().int().safe().nonnegative().optional(),
  syncIntervalMs: z.number().finite().positive(),
});
const storedCursorDeviceStatusSchema: z.ZodType<CursorDeviceStatus> = z.object({
  accounts: z.array(cursorAccountStatusSchema).max(50),
  desktopEmail: z.string().trim().max(320).optional(),
  desktopSignedIn: z.boolean(),
  deviceId: z.string().trim().min(1).max(128),
  lastError: z.string().trim().max(1024).optional(),
  lastSyncAt: z.number().int().safe().nonnegative().optional(),
  syncIntervalMs: z.number().finite().positive(),
});
const cursorDashboardSettingsSchema = z.object({
  cloudAgentApiKey: z.string().max(512).optional(),
  enabled: z.boolean(),
  includeAutomations: z.boolean().optional(),
  includeCloudAgents: z.boolean().optional(),
  syncIntervalMs: z.number().finite().positive(),
  t3Home: z.string().max(1024).optional(),
  useT3CodeLocalSessions: z.boolean().optional(),
});
const cloudAgentAccountSchema: z.ZodType<CloudAgentAccount> = z.object({
  apiKey: z.string().trim().min(1).max(512),
  id: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(128),
});
const cloudAgentAccountsSchema = z.array(cloudAgentAccountSchema).max(50);
const copilotDashboardSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  importDesktop: z.boolean().optional(),
  importOtel: z.boolean().optional(),
  importVsCode: z.boolean().optional(),
  otelExporterFile: z.string().max(1024).optional(),
});
const providerDashboardSettingsSchema = z.object({
  copilot: copilotDashboardSettingsSchema.optional(),
  cursor: cursorDashboardSettingsSchema.optional(),
});
const cursorDeviceCommandSchema: z.ZodType<CursorDeviceCommand> =
  z.discriminatedUnion("type", [
    z.object({
      id: z.string().min(1),
      type: z.literal("import-desktop"),
    }),
    z.object({
      cloudAgentApiKey: z.string().max(512).optional(),
      id: z.string().min(1),
      label: z.string().max(128).optional(),
      token: z.string().min(1).max(8192),
      type: z.literal("add-account"),
    }),
    z.object({
      accountId: z.string().min(1).max(128),
      cloudAgentApiKey: z.string().min(1).max(512),
      id: z.string().min(1),
      type: z.literal("set-api-key"),
    }),
    z.object({
      accountId: z.string().min(1).max(128),
      id: z.string().min(1),
      type: z.literal("remove-account"),
    }),
    z.object({
      accountId: z.string().min(1).max(128),
      id: z.string().min(1),
      type: z.literal("switch-account"),
    }),
  ]);
const DEFAULT_CURSOR_DASHBOARD_SETTINGS: CursorDashboardSettings = {
  enabled: true,
  includeAutomations: false,
  includeCloudAgents: true,
  syncIntervalMs: DEFAULT_CURSOR_SYNC_INTERVAL_MS,
  useT3CodeLocalSessions: true,
};
const DEFAULT_COPILOT_DASHBOARD_SETTINGS: CopilotDashboardSettings = {
  enabled: true,
  importDesktop: true,
  importOtel: true,
  importVsCode: true,
};

const optionalTrimmed = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed || undefined;
};

const normalizeCursorDashboardSettings = (
  input: z.infer<typeof cursorDashboardSettingsSchema>,
  previous?: CursorDashboardSettings
): CursorDashboardSettings => ({
  cloudAgentApiKey:
    input.cloudAgentApiKey === undefined
      ? previous?.cloudAgentApiKey
      : optionalTrimmed(input.cloudAgentApiKey),
  enabled: input.enabled,
  includeAutomations: input.useT3CodeLocalSessions
    ? true
    : (input.includeAutomations ??
      previous?.includeAutomations ??
      DEFAULT_CURSOR_DASHBOARD_SETTINGS.includeAutomations),
  includeCloudAgents: true,
  syncIntervalMs: clampCursorSyncIntervalMs(input.syncIntervalMs),
  t3Home:
    input.t3Home === undefined
      ? previous?.t3Home
      : optionalTrimmed(input.t3Home),
  useT3CodeLocalSessions:
    input.useT3CodeLocalSessions ??
    previous?.useT3CodeLocalSessions ??
    DEFAULT_CURSOR_DASHBOARD_SETTINGS.useT3CodeLocalSessions,
});
const normalizeCopilotDashboardSettings = (
  input: z.infer<typeof copilotDashboardSettingsSchema>
): CopilotDashboardSettings => ({
  enabled: input.enabled ?? DEFAULT_COPILOT_DASHBOARD_SETTINGS.enabled,
  importDesktop:
    input.importDesktop ?? DEFAULT_COPILOT_DASHBOARD_SETTINGS.importDesktop,
  importOtel: input.importOtel ?? DEFAULT_COPILOT_DASHBOARD_SETTINGS.importOtel,
  importVsCode:
    input.importVsCode ?? DEFAULT_COPILOT_DASHBOARD_SETTINGS.importVsCode,
  otelExporterFile: optionalTrimmed(input.otelExporterFile),
});

interface StoredSessionRow {
  device_id: string;
  source_path: string;
  session_id: string;
  project: string | null;
}

interface StoredUsageRow {
  device_id: string;
  source_path: string;
  session_id: string;
  client: string;
  model_id: string;
  provider_id: string;
  workspace_key: string | null;
  workspace_label: string | null;
  timestamp: number;
  date: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  cost: number;
  cost_source: UsageMessage["costSource"];
  duration_ms: number | null;
  message_count: number;
  agent: string | null;
  dedup_key: string | null;
  session_title: string | null;
  is_turn_start: number;
}

interface SessionIdentity {
  deviceId: string;
  sourcePath: string;
  sessionId: string;
}

const sessionIdentity = (row: StoredSessionRow): SessionIdentity => ({
  deviceId: row.device_id,
  sessionId: row.session_id,
  sourcePath: row.source_path,
});

const sessionApiId = (identity: SessionIdentity): string =>
  Buffer.from(JSON.stringify(identity)).toString("base64url");

const sessionIdentitySchema: z.ZodType<SessionIdentity> = z.object({
  deviceId: z.string(),
  sessionId: z.string(),
  sourcePath: z.string(),
});

const parseSessionApiId = (id: string): SessionIdentity | undefined => {
  try {
    const value = sessionIdentitySchema.safeParse(
      JSON.parse(Buffer.from(id, "base64url").toString())
    );
    return value.success ? value.data : undefined;
  } catch {
    return undefined;
  }
};

const appendGroup = (
  map: Map<string, UsageMessage[]>,
  key: string,
  message: UsageMessage
): void => {
  const group = map.get(key);
  if (group) {
    group.push(message);
  } else {
    map.set(key, [message]);
  }
};

const cleanSessionTitle = (title: string | undefined): string | undefined => {
  const cleaned = title?.replaceAll(SYNARA_HOST_CONTEXT, "").trim();
  return cleaned || undefined;
};

const sessionKey = (row: {
  device_id: string;
  source_path: string;
  session_id: string;
}): string => `${row.device_id}\u0000${row.source_path}\u0000${row.session_id}`;

/** Largest-cost message's model, without sorting a copy of the list. */
const topCostModel = (messages: UsageMessage[]): string | undefined => {
  let top: UsageMessage | undefined;
  for (const message of messages) {
    if (!top || message.cost > top.cost) {
      top = message;
    }
  }
  return top?.modelId;
};

const fuzzyMatch = (candidate: string, query: string): boolean => {
  let queryIndex = 0;
  for (const character of candidate) {
    if (character === query[queryIndex]) {
      queryIndex += 1;
    }
  }
  return queryIndex === query.length;
};

const sessionQueryTerms = (query: string): string[] =>
  query.trim().toLowerCase().split(/\s+/u).filter(Boolean);

const matchesSessionQuery = (
  session: SessionSummary,
  terms: string[]
): boolean => {
  if (terms.length === 0) {
    return true;
  }
  const searchable = [
    session.id,
    session.sessionId,
    session.sourcePath,
    session.deviceId,
    session.title ?? "",
    session.client,
    session.model,
    session.project,
  ]
    .join(" ")
    .toLowerCase();
  return terms.every(
    (term) => searchable.includes(term) || fuzzyMatch(searchable, term)
  );
};

const sessionProject = (messages: UsageMessage[]): string => {
  for (const message of messages) {
    const project = projectLabel(message);
    if (project) {
      return project;
    }
  }
  return "No project";
};

const messageFromRow = (
  row: StoredUsageRow,
  sessionApiIdentity: string,
  storedProject: string | null
): UsageMessage => {
  const message: UsageMessage = {
    agent: row.agent ?? undefined,
    client: row.client,
    cost: row.cost,
    costSource: row.cost_source,
    date: row.date,
    dedupKey: row.dedup_key ?? undefined,
    durationMs: row.duration_ms ?? undefined,
    isTurnStart: Boolean(row.is_turn_start),
    messageCount: row.message_count,
    modelId: row.model_id,
    providerId: row.provider_id,
    sessionId: sessionApiIdentity,
    sessionTitle: cleanSessionTitle(row.session_title ?? undefined),
    timestamp: row.timestamp,
    tokens: {
      cacheRead: row.cache_read_tokens,
      cacheWrite: row.cache_write_tokens,
      input: row.input_tokens,
      output: row.output_tokens,
      reasoning: row.reasoning_tokens,
    },
    workspaceKey: row.workspace_key ?? undefined,
    workspaceLabel: row.workspace_label ?? undefined,
  };
  message.workspaceLabel = isHermesMessage(message)
    ? undefined
    : (message.workspaceLabel ?? storedProject ?? undefined);
  return message;
};

const addTokens = (total: TokenBreakdown, next: TokenBreakdown): void => {
  total.cacheRead += next.cacheRead;
  total.cacheWrite += next.cacheWrite;
  total.input += next.input;
  total.output += next.output;
  total.reasoning += next.reasoning;
};

const sessionParts = (messages: UsageMessage[]): SessionUsagePart[] => {
  const parts: SessionUsagePart[] = [];
  for (const message of messages) {
    const model = canonicalModelId(message.modelId);
    const previous = parts.at(-1);
    if (
      previous &&
      previous.model === model &&
      previous.provider === message.providerId
    ) {
      addTokens(previous.tokens, message.tokens);
      previous.cost += message.cost;
      previous.messages += message.messageCount;
      previous.lastSeen = Math.max(
        previous.lastSeen,
        message.timestamp + (message.durationMs ?? 0)
      );
      continue;
    }
    parts.push({
      cost: message.cost,
      lastSeen: message.timestamp + (message.durationMs ?? 0),
      messages: message.messageCount,
      model,
      provider: message.providerId,
      startedAt: message.timestamp,
      tokens: { ...message.tokens },
    });
  }
  return parts;
};

const summarizeGroups = (
  groups: Map<string, UsageMessage[]>
): Record<string, UsageDetail> =>
  Object.fromEntries(
    [...groups].map(([name, groupMessages]) => {
      const summary = summarize(groupMessages, { hourly: false });
      return [
        name,
        {
          agents: summary.agents,
          daily: summary.daily,
          models: summary.models,
          projects: summary.projects,
        },
      ];
    })
  );

export class Store {
  private db: Database;
  private dataVersion = 0;
  private summaryCache = new Map<
    string,
    { createdAt: number; summary: DashboardSummary; version: number }
  >();
  private summaryRequests = new Map<
    string,
    { args: SummaryArguments; requestedAt: number }
  >();
  private summaryWarmup: ReturnType<typeof setTimeout> | undefined;
  private summaryInFlight = new Map<string, Promise<DashboardSummary>>();
  private sessionsRequestedAt = Number.NEGATIVE_INFINITY;
  private sessionSummaryCache:
    | { promise: Promise<SessionSummary[]>; version: number }
    | undefined;
  private readonly path: string;
  private worker: Worker | undefined;
  private workerRequestId = 0;
  private workerRequests = new Map<
    number,
    {
      reject: (error: Error) => void;
      resolve: (result: SummaryWorkerResponse["result"]) => void;
    }
  >();

  /**
   * @param initialize Create and migrate the schema. Summary workers open an
   * existing database for reading only and skip this.
   */
  constructor(
    path = process.env.TOKTRACKER_DB ?? "toktracker.db",
    initialize = true
  ) {
    this.path = path;
    this.db = new Database(path, { create: initialize, strict: true });
    if (!initialize) {
      this.db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=5000;");
      return;
    }
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, last_seen INTEGER NOT NULL, banned_at INTEGER);
      CREATE TABLE IF NOT EXISTS sessions (device_id TEXT NOT NULL, source_path TEXT NOT NULL, source_mtime_ms REAL NOT NULL, source_size INTEGER NOT NULL, session_id TEXT NOT NULL, project TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(device_id, source_path, session_id), FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS session_usage (device_id TEXT NOT NULL, source_path TEXT NOT NULL, session_id TEXT NOT NULL, message_index INTEGER NOT NULL, client TEXT NOT NULL, model_id TEXT NOT NULL, provider_id TEXT NOT NULL, workspace_key TEXT, workspace_label TEXT, timestamp REAL NOT NULL, date TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL, cost REAL NOT NULL, cost_source TEXT NOT NULL, duration_ms REAL, message_count INTEGER NOT NULL, agent TEXT, dedup_key TEXT, session_title TEXT, is_turn_start INTEGER NOT NULL, PRIMARY KEY(device_id, source_path, session_id, message_index), FOREIGN KEY(device_id, source_path, session_id) REFERENCES sessions(device_id, source_path, session_id) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS session_usage_timestamp ON session_usage(timestamp);
      CREATE TABLE IF NOT EXISTS dashboard_devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS dashboard_pairing_codes (code_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS dashboard_tokens (token_hash TEXT PRIMARY KEY, device_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('access','refresh')), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, FOREIGN KEY(device_id) REFERENCES dashboard_devices(id) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS dashboard_tokens_device ON dashboard_tokens(device_id);
      CREATE TABLE IF NOT EXISTS gateway_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ingestion_requests (device_id TEXT NOT NULL, request_id TEXT NOT NULL, received_at INTEGER NOT NULL, PRIMARY KEY(device_id,request_id));
      CREATE INDEX IF NOT EXISTS ingestion_requests_received_at ON ingestion_requests(received_at);
      CREATE TABLE IF NOT EXISTS cursor_device_status (device_id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS claude_cloud_leases (account_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, renewed_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cursor_device_commands (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, created_at INTEGER NOT NULL, command TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS cursor_device_commands_device ON cursor_device_commands(device_id);
    `);
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const deviceColumns = this.db.query("PRAGMA table_info(devices)").all() as {
      name: string;
    }[];
    if (!deviceColumns.some((column) => column.name === "banned_at")) {
      this.db.exec("ALTER TABLE devices ADD COLUMN banned_at INTEGER");
    }
    const authCleanupTime = Date.now();
    this.db
      .query("DELETE FROM dashboard_pairing_codes WHERE expires_at<=?")
      .run(authCleanupTime);
    this.db
      .query("DELETE FROM dashboard_tokens WHERE expires_at<=?")
      .run(authCleanupTime);
    this.db.exec(
      "DELETE FROM dashboard_devices WHERE NOT EXISTS (SELECT 1 FROM dashboard_tokens WHERE dashboard_tokens.device_id=dashboard_devices.id AND kind='refresh')"
    );
    this.migrateSessions();
  }

  private migrateSessions(): void {
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const columns = this.db.query("PRAGMA table_info(sessions)").all() as {
      name: string;
      pk: number;
    }[];
    const primaryKey = columns
      .filter((column) => column.pk > 0)
      .toSorted((a, b) => a.pk - b.pk)
      .map((column) => column.name)
      .join(",");
    if (
      !columns.some((column) => column.name === "messages_json") &&
      primaryKey === "device_id,source_path,session_id"
    ) {
      return;
    }

    const migrate = this.db.transaction(() => {
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      const legacyRows = this.db
        .query("SELECT * FROM sessions")
        // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
        .all() as (StoredSessionRow & {
        messages_json: string;
        source_mtime_ms: number;
        source_size: number;
        updated_at: number;
      })[];
      this.db.exec(
        "DROP TABLE IF EXISTS session_usage; ALTER TABLE sessions RENAME TO sessions_legacy;"
      );
      this.db.exec(`
        CREATE TABLE sessions (device_id TEXT NOT NULL, source_path TEXT NOT NULL, source_mtime_ms REAL NOT NULL, source_size INTEGER NOT NULL, session_id TEXT NOT NULL, project TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(device_id, source_path, session_id), FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE);
        CREATE TABLE session_usage (device_id TEXT NOT NULL, source_path TEXT NOT NULL, session_id TEXT NOT NULL, message_index INTEGER NOT NULL, client TEXT NOT NULL, model_id TEXT NOT NULL, provider_id TEXT NOT NULL, workspace_key TEXT, workspace_label TEXT, timestamp REAL NOT NULL, date TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL, cost REAL NOT NULL, cost_source TEXT NOT NULL, duration_ms REAL, message_count INTEGER NOT NULL, agent TEXT, dedup_key TEXT, session_title TEXT, is_turn_start INTEGER NOT NULL, PRIMARY KEY(device_id, source_path, session_id, message_index), FOREIGN KEY(device_id, source_path, session_id) REFERENCES sessions(device_id, source_path, session_id) ON DELETE CASCADE);
        CREATE INDEX session_usage_timestamp ON session_usage(timestamp);
      `);
      const putSession = this.db.query(
        "INSERT INTO sessions(device_id,source_path,source_mtime_ms,source_size,session_id,project,updated_at) VALUES(?,?,?,?,?,?,?)"
      );
      const putUsage = this.usageInsertStatement();
      for (const row of legacyRows) {
        putSession.run(
          row.device_id,
          row.source_path,
          row.source_mtime_ms,
          row.source_size,
          row.session_id,
          row.project,
          row.updated_at
        );
        // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
        const messages = JSON.parse(row.messages_json) as UsageMessage[];
        for (const [index, message] of messages.entries()) {
          Store.insertUsage(
            putUsage,
            row.device_id,
            row.source_path,
            row.session_id,
            index,
            message
          );
        }
      }
      this.db.exec("DROP TABLE sessions_legacy;");
    });
    migrate();
  }

  close(): void {
    clearTimeout(this.summaryWarmup);
    this.summaryWarmup = undefined;
    this.stopWorker(new Error("Store closed"));
    this.db.close();
  }

  createDashboardPairingCode(ttlMs = PAIRING_CODE_TTL_MS) {
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const code = generatePairingCode();
    this.db
      .query("DELETE FROM dashboard_pairing_codes WHERE expires_at<=?")
      .run(now);
    this.db
      .query(
        "INSERT INTO dashboard_pairing_codes(code_hash,created_at,expires_at) VALUES(?,?,?)"
      )
      .run(hashSecret(normalizePairingCode(code)), now, expiresAt);
    return { code, expiresAt };
  }

  pairDashboardDevice(
    code: string,
    name: string
  ): DashboardCredentials | undefined {
    const now = Date.now();
    const transaction = this.db.transaction(() => {
      const codeHash = hashSecret(normalizePairingCode(code));
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      const pairingCode = this.db
        .query(
          "SELECT code_hash FROM dashboard_pairing_codes WHERE code_hash=? AND expires_at>?"
        )
        // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
        .get(codeHash, now) as { code_hash: string } | null;
      if (!pairingCode) {
        return;
      }
      this.db
        .query("DELETE FROM dashboard_pairing_codes WHERE code_hash=?")
        .run(codeHash);
      const deviceId = crypto.randomUUID();
      this.db
        .query(
          "INSERT INTO dashboard_devices(id,name,created_at,last_seen) VALUES(?,?,?,?)"
        )
        .run(deviceId, name, now, now);
      return this.issueDashboardCredentials(deviceId, now);
    });
    return transaction();
  }

  authenticateDashboard(accessToken: string): boolean {
    const now = Date.now();
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const token = this.db
      .query(
        "SELECT device_id FROM dashboard_tokens WHERE token_hash=? AND kind='access' AND expires_at>?"
      )
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      .get(hashSecret(accessToken), now) as { device_id: string } | null;
    if (!token) {
      return false;
    }
    // Avoid a database write on every dashboard request.
    this.db
      .query(
        "UPDATE dashboard_devices SET last_seen=? WHERE id=? AND last_seen<?"
      )
      .run(now, token.device_id, now - DASHBOARD_LAST_SEEN_RESOLUTION_MS);
    return true;
  }

  refreshDashboard(refreshToken: string): DashboardCredentials | undefined {
    const now = Date.now();
    const transaction = this.db.transaction(() => {
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      const token = this.db
        .query(
          "SELECT device_id FROM dashboard_tokens WHERE token_hash=? AND kind='refresh' AND expires_at>?"
        )
        // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
        .get(hashSecret(refreshToken), now) as { device_id: string } | null;
      if (!token) {
        return;
      }
      this.db
        .query("DELETE FROM dashboard_tokens WHERE device_id=?")
        .run(token.device_id);
      this.db
        .query("UPDATE dashboard_devices SET last_seen=? WHERE id=?")
        .run(now, token.device_id);
      return this.issueDashboardCredentials(token.device_id, now);
    });
    return transaction();
  }

  revokeDashboardSession(refreshToken: string): boolean {
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const token = this.db
      .query(
        "SELECT device_id FROM dashboard_tokens WHERE token_hash=? AND kind='refresh'"
      )
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      .get(hashSecret(refreshToken)) as { device_id: string } | null;
    return token ? this.revokeDashboardDevice(token.device_id) : false;
  }

  dashboardDevices(): DashboardDevice[] {
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    return (
      this.db
        .query(
          // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
          "SELECT id,name,created_at as createdAt,last_seen as lastSeen FROM dashboard_devices ORDER BY last_seen DESC"
        )
        // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
        .all() as DashboardDevice[]
    );
  }

  revokeDashboardDevice(deviceId: string): boolean {
    return (
      this.db.query("DELETE FROM dashboard_devices WHERE id=?").run(deviceId)
        .changes > 0
    );
  }

  banDevice(deviceId: string): boolean {
    const banned =
      this.db
        .query("UPDATE devices SET banned_at=? WHERE id=?")
        .run(Date.now(), deviceId).changes > 0;
    if (banned) {
      this.dataVersion += 1;
    }
    return banned;
  }

  clientAutoUpdateSettings(): ClientAutoUpdateSettings {
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const row = this.db
      .query(
        "SELECT value FROM gateway_settings WHERE key='client_auto_update'"
      )
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      .get() as { value: string } | null;
    if (!row) {
      return { ...DEFAULT_CLIENT_AUTO_UPDATE_SETTINGS };
    }
    try {
      const value = clientAutoUpdateSettingsSchema.safeParse(
        JSON.parse(row.value)
      );
      if (
        value.success &&
        value.data.windowStartHour !== value.data.windowEndHour
      ) {
        return value.data;
      }
    } catch {
      // Invalid persisted settings fall back to the safe disabled default.
    }
    return { ...DEFAULT_CLIENT_AUTO_UPDATE_SETTINGS };
  }

  setClientAutoUpdateSettings(
    settings: ClientAutoUpdateSettings
  ): ClientAutoUpdateSettings {
    this.db
      .query(
        "INSERT INTO gateway_settings(key,value) VALUES('client_auto_update',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      )
      .run(JSON.stringify(settings));
    return settings;
  }

  activeDeviceIds(): string[] {
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const rows = this.db
      .query("SELECT id FROM devices WHERE banned_at IS NULL ORDER BY name")
      .all() as { id: string }[];
    return rows.map((row) => row.id);
  }

  clientUpdateRequest(): ClientUpdateRequest | undefined {
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const row = this.db
      .query(
        "SELECT value FROM gateway_settings WHERE key='client_update_request'"
      )
      .get() as { value: string } | null;
    if (!row) {
      return undefined;
    }
    try {
      const value = clientUpdateRequestSchema.safeParse(JSON.parse(row.value));
      return value.success ? value.data : undefined;
    } catch {
      return undefined;
    }
  }

  createClientUpdateRequest(
    draft: ClientUpdateRequestDraft
  ): ClientUpdateRequest {
    const request: ClientUpdateRequest = {
      ...draft,
      createdAt: Date.now(),
      id: crypto.randomUUID(),
      results: {},
    };
    this.saveClientUpdateRequest(request);
    return request;
  }

  /** The active request if it targets this device and it has not reported back. */
  pendingClientUpdateFor(deviceId: string): ClientUpdateRequest | undefined {
    const request = this.clientUpdateRequest();
    return request?.deviceIds.includes(deviceId) && !request.results[deviceId]
      ? request
      : undefined;
  }

  recordClientUpdateResult(
    deviceId: string,
    requestId: string,
    result: ClientUpdateResult
  ): boolean {
    const request = this.clientUpdateRequest();
    if (
      request?.id !== requestId ||
      !request.deviceIds.includes(deviceId) ||
      request.results[deviceId]
    ) {
      return false;
    }
    request.results[deviceId] = result;
    this.saveClientUpdateRequest(request);
    return true;
  }

  private saveClientUpdateRequest(request: ClientUpdateRequest): void {
    this.db
      .query(
        "INSERT INTO gateway_settings(key,value) VALUES('client_update_request',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      )
      .run(JSON.stringify(request));
  }

  cursorDashboardSettings(): CursorDashboardSettings {
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const row = this.db
      .query("SELECT value FROM gateway_settings WHERE key='cursor_dashboard'")
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      .get() as { value: string } | null;
    if (!row) {
      return { ...DEFAULT_CURSOR_DASHBOARD_SETTINGS };
    }
    try {
      const parsed = cursorDashboardSettingsSchema.safeParse(
        JSON.parse(row.value)
      );
      if (parsed.success) {
        return normalizeCursorDashboardSettings(parsed.data);
      }
    } catch {
      // Invalid persisted settings fall back to the enabled default.
    }
    return { ...DEFAULT_CURSOR_DASHBOARD_SETTINGS };
  }

  setCursorDashboardSettings(
    settings: CursorDashboardSettings
  ): CursorDashboardSettings {
    // An omitted API key keeps the stored one, so the dashboard never needs
    // to receive the secret to round-trip other settings.
    const next = normalizeCursorDashboardSettings(
      settings,
      this.cursorDashboardSettings()
    );
    this.db
      .query(
        "INSERT INTO gateway_settings(key,value) VALUES('cursor_dashboard',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      )
      .run(JSON.stringify(next));
    return next;
  }

  cloudAgentAccounts(): CloudAgentAccount[] {
    // SAFETY: the query selects the non-null `value` column from gateway_settings.
    const row = this.db
      .query(
        "SELECT value FROM gateway_settings WHERE key='cursor_cloud_agent_accounts'"
      )
      .get() as { value: string } | null;
    if (!row) {
      return [];
    }
    try {
      const parsed = cloudAgentAccountsSchema.safeParse(JSON.parse(row.value));
      return parsed.success ? parsed.data : [];
    } catch {
      return [];
    }
  }

  cloudAgentAccountOverview(): CloudAgentAccountOverview[] {
    return this.cloudAgentAccounts().map(({ id, label }) => ({ id, label }));
  }

  addCloudAgentAccount(
    label: string,
    apiKey: string
  ): CloudAgentAccountOverview {
    const accounts = this.cloudAgentAccounts();
    const normalizedLabel = label.trim();
    if (
      accounts.some(
        (account) =>
          account.label.localeCompare(normalizedLabel, undefined, {
            sensitivity: "accent",
          }) === 0
      )
    ) {
      throw new Error(
        `Cloud Agent account label already exists: ${normalizedLabel}`
      );
    }
    const account: CloudAgentAccount = {
      apiKey: apiKey.trim(),
      id: crypto.randomUUID(),
      label: normalizedLabel,
    };
    this.db
      .query(
        "INSERT INTO gateway_settings(key,value) VALUES('cursor_cloud_agent_accounts',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      )
      .run(JSON.stringify([...accounts, account]));
    return { id: account.id, label: account.label };
  }

  removeCloudAgentAccount(id: string): boolean {
    const accounts = this.cloudAgentAccounts();
    const next = accounts.filter((account) => account.id !== id);
    if (next.length === accounts.length) {
      return false;
    }
    this.db
      .query(
        "INSERT INTO gateway_settings(key,value) VALUES('cursor_cloud_agent_accounts',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      )
      .run(JSON.stringify(next));
    return true;
  }

  providerDashboardSettings(): ProviderDashboardSettings {
    const cursor = this.cursorDashboardSettings();
    // SAFETY: the query selects the non-null `value` column from gateway_settings.
    const row = this.db
      .query(
        "SELECT value FROM gateway_settings WHERE key='provider_dashboard'"
      )
      .get() as { value: string } | null;
    if (!row) {
      return { copilot: { ...DEFAULT_COPILOT_DASHBOARD_SETTINGS }, cursor };
    }
    try {
      const parsed = providerDashboardSettingsSchema.safeParse(
        JSON.parse(row.value)
      );
      if (parsed.success) {
        return {
          copilot: normalizeCopilotDashboardSettings(parsed.data.copilot ?? {}),
          cursor: normalizeCursorDashboardSettings(
            parsed.data.cursor ?? cursor,
            cursor
          ),
        };
      }
    } catch {
      // Invalid persisted settings fall back to the individual provider defaults.
    }
    return { copilot: { ...DEFAULT_COPILOT_DASHBOARD_SETTINGS }, cursor };
  }

  setProviderDashboardSettings(
    settings: ProviderDashboardSettings
  ): ProviderDashboardSettings {
    const next: ProviderDashboardSettings = {
      copilot: normalizeCopilotDashboardSettings(settings.copilot),
      cursor: normalizeCursorDashboardSettings(
        settings.cursor,
        this.cursorDashboardSettings()
      ),
    };
    this.db
      .query(
        "INSERT INTO gateway_settings(key,value) VALUES('provider_dashboard',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      )
      .run(JSON.stringify(next));
    // Preserve the old record so existing gateway versions and endpoints stay compatible.
    this.setCursorDashboardSettings(next.cursor);
    return next;
  }

  recordCursorDeviceStatus(status: CursorDeviceStatus): CursorDeviceStatus {
    const body = cursorDeviceStatusSchema.parse({
      accounts: status.accounts,
      desktopEmail: status.desktopEmail,
      desktopSignedIn: status.desktopSignedIn,
      lastError: status.lastError,
      lastSyncAt: status.lastSyncAt,
      syncIntervalMs: clampCursorSyncIntervalMs(status.syncIntervalMs),
    });
    const stored: CursorDeviceStatus = { ...body, deviceId: status.deviceId };
    this.db
      .query(
        "INSERT INTO cursor_device_status(device_id,updated_at,status) VALUES(?,?,?) ON CONFLICT(device_id) DO UPDATE SET updated_at=excluded.updated_at,status=excluded.status"
      )
      .run(status.deviceId, Date.now(), JSON.stringify(stored));
    return stored;
  }

  enqueueCursorCommand(
    deviceId: string,
    command: CursorCommandDraft
  ): CursorDeviceCommand {
    const queued = cursorDeviceCommandSchema.parse({
      ...command,
      id: crypto.randomUUID(),
    });
    const now = Date.now();
    this.pruneCursorCommands(now);
    this.db
      .query(
        "INSERT INTO cursor_device_commands(id,device_id,created_at,command) VALUES(?,?,?,?)"
      )
      .run(queued.id, deviceId, now, JSON.stringify(queued));
    return queued;
  }

  private pruneCursorCommands(now: number): void {
    this.db
      .query("DELETE FROM cursor_device_commands WHERE created_at<?")
      .run(now - CURSOR_COMMAND_TTL_MS);
  }

  cursorCommandsForDevice(deviceId: string): CursorDeviceCommand[] {
    this.pruneCursorCommands(Date.now());
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const rows = this.db
      .query(
        "SELECT command FROM cursor_device_commands WHERE device_id=? ORDER BY created_at"
      )
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      .all(deviceId) as { command: string }[];
    const commands: CursorDeviceCommand[] = [];
    for (const row of rows) {
      try {
        const parsed = cursorDeviceCommandSchema.safeParse(
          JSON.parse(row.command)
        );
        if (parsed.success) {
          commands.push(parsed.data);
        }
      } catch {
        // Skip malformed command payloads.
      }
    }
    return commands;
  }

  ackCursorCommands(deviceId: string, commandIds: string[]): number {
    const statement = this.db.query(
      "DELETE FROM cursor_device_commands WHERE device_id=? AND id=?"
    );
    return this.db.transaction(() => {
      let removed = 0;
      for (const commandId of commandIds) {
        removed += statement.run(deviceId, commandId).changes;
      }
      return removed;
    })();
  }

  /**
   * Leases a Claude account's cloud sessions to one device so they are only
   * counted once. A device that takes over an expired lease inherits the
   * account: the previous owner's uploaded copies are removed.
   */
  claimClaudeCloudAccount(
    accountId: string,
    deviceId: string,
    now = Date.now()
  ): boolean {
    const claimed = this.db.transaction(() => {
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      const lease = this.db
        .query(
          "SELECT device_id,renewed_at FROM claude_cloud_leases WHERE account_id=?"
        )
        // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
        .get(accountId) as { device_id: string; renewed_at: number } | null;
      if (
        lease &&
        lease.device_id !== deviceId &&
        now - lease.renewed_at < CLAUDE_CLOUD_LEASE_TTL_MS
      ) {
        return { owner: false, removed: 0 };
      }
      this.db
        .query(
          "INSERT INTO claude_cloud_leases(account_id,device_id,renewed_at) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET device_id=excluded.device_id,renewed_at=excluded.renewed_at"
        )
        .run(accountId, deviceId, now);
      if (!lease || lease.device_id === deviceId) {
        return { owner: true, removed: 0 };
      }
      // Clients cache cloud sessions under <data>/claude-cloud/<account>/; `_`
      // matches either path separator.
      const { changes } = this.db
        .query("DELETE FROM sessions WHERE device_id=? AND source_path LIKE ?")
        .run(lease.device_id, `%claude-cloud_${accountId}_%`);
      return { owner: true, removed: changes };
    })();
    if (claimed.removed > 0) {
      this.dataVersion += 1;
      this.scheduleSummaryWarmup();
    }
    return claimed.owner;
  }

  cursorDashboardOverview(): CursorDashboardOverview {
    const settings = this.cursorDashboardSettings();
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const names = new Map(
      (
        this.db
          .query("SELECT id,name FROM devices")
          // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
          .all() as { id: string; name: string }[]
      ).map((device) => [device.id, device.name])
    );
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const rows = this.db
      .query(
        "SELECT device_id as deviceId, updated_at as updatedAt, status FROM cursor_device_status ORDER BY updated_at DESC"
      )
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      .all() as { deviceId: string; status: string; updatedAt: number }[];
    const devices: CursorDashboardOverview["devices"] = [];
    for (const row of rows) {
      try {
        const parsed = storedCursorDeviceStatusSchema.safeParse(
          JSON.parse(row.status)
        );
        if (!parsed.success) {
          continue;
        }
        devices.push({
          ...parsed.data,
          deviceId: row.deviceId,
          name: names.get(row.deviceId),
          updatedAt: row.updatedAt,
        });
      } catch {
        // Skip malformed status payloads.
      }
    }
    return { ...settings, devices };
  }

  ingest(payload: IngestRequest) {
    const now = Date.now();
    if (
      payload.sentAt !== undefined &&
      Math.abs(now - payload.sentAt) > INGESTION_REQUEST_TTL_MS
    ) {
      return { accepted: 0, expired: true, receivedAt: now };
    }
    const transaction = this.db.transaction(() => {
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      const banned = this.db
        .query("SELECT banned_at FROM devices WHERE id=?")
        // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
        .get(payload.device.id) as { banned_at: number | null } | null;
      if (banned?.banned_at) {
        return false;
      }
      this.db
        .query(
          "INSERT INTO devices(id,name,platform,last_seen) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,platform=excluded.platform,last_seen=excluded.last_seen"
        )
        .run(
          payload.device.id,
          payload.device.name,
          payload.device.platform,
          now
        );
      if (payload.requestId) {
        this.db
          .query("DELETE FROM ingestion_requests WHERE received_at<?")
          .run(now - INGESTION_REQUEST_TTL_MS);
        const inserted = this.db
          .query(
            "INSERT OR IGNORE INTO ingestion_requests(device_id,request_id,received_at) VALUES(?,?,?)"
          )
          .run(payload.device.id, payload.requestId, now);
        if (inserted.changes === 0) {
          return "replay" as const;
        }
      }
      const put = this.db.query(
        "INSERT INTO sessions(device_id,source_path,source_mtime_ms,source_size,session_id,project,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(device_id,source_path,session_id) DO UPDATE SET source_mtime_ms=excluded.source_mtime_ms,source_size=excluded.source_size,project=excluded.project,updated_at=excluded.updated_at"
      );
      const deleteUsage = this.db.query(
        "DELETE FROM session_usage WHERE device_id=? AND source_path=? AND session_id=?"
      );
      const putUsage = this.usageInsertStatement();
      const updates =
        payload.sourceUpdates ??
        [...new Set(payload.sessions.map((session) => session.sourcePath))].map(
          (sourcePath) => ({ mode: "replace" as const, sourcePath })
        );
      for (const update of updates) {
        if (update.mode === "replace") {
          this.db
            .query("DELETE FROM sessions WHERE device_id=? AND source_path=?")
            .run(payload.device.id, update.sourcePath);
        } else {
          const remove = this.db.query(
            "DELETE FROM sessions WHERE device_id=? AND source_path=? AND session_id=?"
          );
          for (const sessionId of update.removedSessionIds ?? []) {
            remove.run(payload.device.id, update.sourcePath, sessionId);
          }
        }
      }
      for (const s of payload.sessions) {
        put.run(
          payload.device.id,
          s.sourcePath,
          s.sourceMtimeMs,
          s.sourceSize,
          s.sessionId,
          s.project ?? null,
          now
        );
        deleteUsage.run(payload.device.id, s.sourcePath, s.sessionId);
        for (const [index, message] of s.messages.entries()) {
          Store.insertUsage(
            putUsage,
            payload.device.id,
            s.sourcePath,
            s.sessionId,
            index,
            message
          );
        }
      }
    });
    const accepted = transaction();
    if (accepted === false) {
      return { accepted: 0, banned: true, receivedAt: now };
    }
    if (accepted === "replay") {
      return { accepted: 0, receivedAt: now, replayed: true };
    }
    this.dataVersion += 1;
    this.scheduleSummaryWarmup();
    return { accepted: payload.sessions.length, receivedAt: now };
  }

  sessions(
    query: string,
    deviceIds: string[] = [],
    agentNames: string[] = [],
    limit = 20,
    offset = 0,
    sessionSort: SessionSort = "lastSeen"
  ): SessionSummary[] {
    return Store.filterSessions(
      this.sessionSummaries(deviceIds),
      query,
      agentNames,
      limit,
      offset,
      sessionSort
    );
  }

  /**
   * Session search for the API. Per-session summaries are computed once per
   * data change (on the worker) and each search only filters and sorts them,
   * so typing in the search box does not rescan all usage.
   */
  async sessionsAsync(
    query: string,
    deviceIds: string[] = [],
    agentNames: string[] = [],
    limit = 20,
    offset = 0,
    sessionSort: SessionSort = "lastSeen"
  ): Promise<SessionSummary[]> {
    this.sessionsRequestedAt = Date.now();
    const version = this.dataVersion;
    if (this.sessionSummaryCache?.version !== version) {
      const promise = this.loadSessionSummaries();
      this.sessionSummaryCache = { promise, version };
    }
    const all = await this.sessionSummaryCache.promise;
    const devices = new Set(deviceIds);
    return Store.filterSessions(
      devices.size > 0
        ? all.filter((session) => devices.has(session.deviceId))
        : all,
      query,
      agentNames,
      limit,
      offset,
      sessionSort
    );
  }

  private async loadSessionSummaries(): Promise<SessionSummary[]> {
    try {
      return await this.runInWorker({ kind: "sessions" }, () =>
        this.sessionSummaries()
      );
    } catch (error) {
      // Do not keep serving a failed computation.
      this.sessionSummaryCache = undefined;
      throw error;
    }
  }

  private static filterSessions(
    sessions: SessionSummary[],
    query: string,
    agentNames: string[],
    limit: number,
    offset: number,
    sessionSort: SessionSort
  ): SessionSummary[] {
    const terms = sessionQueryTerms(query);
    const agents = new Set(agentNames);
    return sessions
      .filter(
        (session) =>
          (agents.size === 0 || agents.has(session.client)) &&
          matchesSessionQuery(session, terms)
      )
      .toSorted((a, b) => b[sessionSort] - a[sessionSort])
      .slice(offset, offset + limit);
  }

  sessionSummaries(deviceIds: string[] = []): SessionSummary[] {
    const deviceWhere = deviceIds.length
      ? `device_id IN (${deviceIds.map(() => "?").join(",")})`
      : "";
    const where = deviceWhere ? ` WHERE ${deviceWhere}` : "";
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const rows = this.db
      .query(
        `SELECT device_id,source_path,session_id,project FROM sessions${where}`
      )
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      .all(...deviceIds) as StoredSessionRow[];
    // Load usage once for every session instead of rescanning the whole
    // usage table per session (which was quadratic in stored sessions).
    const usage = this.usageForSessions(rows, deviceIds);
    return rows.map((row) =>
      Store.summarizeSession(row, usage.get(sessionKey(row)) ?? [])
    );
  }

  session(id: string, deviceIds: string[] = []): SessionSummary | undefined {
    const identity = parseSessionApiId(id);
    if (
      !identity ||
      (deviceIds.length > 0 && !deviceIds.includes(identity.deviceId))
    ) {
      return undefined;
    }
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const row = this.db
      .query(
        "SELECT device_id,source_path,session_id,project FROM sessions WHERE device_id=? AND source_path=? AND session_id=?"
      )
      .get(
        identity.deviceId,
        identity.sourcePath,
        identity.sessionId
        // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      ) as StoredSessionRow | null;
    if (!row) {
      return undefined;
    }
    const usage = this.usageForSession(row);
    return Store.summarizeSession(row, usage, true);
  }

  /**
   * Dashboard summaries scan every usage row in range, and the dashboard asks
   * for two on every page load. Reuse results until usage changes.
   */
  summary(
    deviceIds: string[] = [],
    range: TimeRange = "month",
    includeAllDevices = false,
    sessionSort: SessionSort = "lastSeen",
    date?: string
  ): DashboardSummary {
    const args: SummaryArguments = [
      [...deviceIds].toSorted(),
      range,
      includeAllDevices,
      sessionSort,
      date,
    ];
    const now = Date.now();
    this.recordSummaryRequest(args, now);
    return this.cachedSummary(args, now);
  }

  /** Like summary(), but computed off the request thread. */
  summaryAsync(
    deviceIds: string[] = [],
    range: TimeRange = "month",
    includeAllDevices = false,
    sessionSort: SessionSort = "lastSeen",
    date?: string
  ): Promise<DashboardSummary> {
    const args: SummaryArguments = [
      [...deviceIds].toSorted(),
      range,
      includeAllDevices,
      sessionSort,
      date,
    ];
    const now = Date.now();
    this.recordSummaryRequest(args, now);
    return this.cachedSummaryAsync(args, now);
  }

  private recordSummaryRequest(args: SummaryArguments, now: number): void {
    const argsKey = JSON.stringify(args);
    if (
      !this.summaryRequests.has(argsKey) &&
      this.summaryRequests.size >= MAX_CACHED_SUMMARIES
    ) {
      this.summaryRequests.clear();
    }
    this.summaryRequests.set(argsKey, { args, requestedAt: now });
  }

  private static summaryCacheKey(args: SummaryArguments, now: number): string {
    // Calendar ranges start at local midnight / month / year boundaries.
    return `${JSON.stringify(args)}\u0000${new Date(now).toDateString()}`;
  }

  private freshCachedSummary(
    key: string,
    now: number
  ): DashboardSummary | undefined {
    const cached = this.summaryCache.get(key);
    return cached &&
      cached.version === this.dataVersion &&
      now - cached.createdAt < SUMMARY_CACHE_TTL_MS
      ? cached.summary
      : undefined;
  }

  private storeCachedSummary(
    key: string,
    summary: DashboardSummary,
    createdAt: number,
    version: number
  ): void {
    if (
      !this.summaryCache.has(key) &&
      this.summaryCache.size >= MAX_CACHED_SUMMARIES
    ) {
      this.summaryCache.clear();
    }
    this.summaryCache.set(key, { createdAt, summary, version });
  }

  private cachedSummaryAsync(
    args: SummaryArguments,
    now: number
  ): Promise<DashboardSummary> {
    const key = Store.summaryCacheKey(args, now);
    const cached = this.freshCachedSummary(key, now);
    if (cached) {
      return Promise.resolve(cached);
    }
    const version = this.dataVersion;
    const inFlightKey = `${key}\u0000${version}`;
    const inFlight = this.summaryInFlight.get(inFlightKey);
    if (inFlight) {
      return inFlight;
    }
    const promise = (async () => {
      try {
        const summary = await this.runInWorker({ args, kind: "summary" }, () =>
          this.computeSummary(...args)
        );
        this.storeCachedSummary(key, summary, now, version);
        return summary;
      } finally {
        this.summaryInFlight.delete(inFlightKey);
      }
    })();
    this.summaryInFlight.set(inFlightKey, promise);
    return promise;
  }

  private runInWorker(
    task: { args: SummaryArguments; kind: "summary" },
    fallback: () => DashboardSummary
  ): Promise<DashboardSummary>;
  private runInWorker(
    task: { kind: "sessions" },
    fallback: () => SessionSummary[]
  ): Promise<SessionSummary[]>;
  private async runInWorker(
    task: SummaryWorkerTask,
    fallback: () => DashboardSummary | SessionSummary[]
  ): Promise<DashboardSummary | SessionSummary[]> {
    const worker = this.summaryWorker();
    if (!worker) {
      return fallback();
    }
    this.workerRequestId += 1;
    const id = this.workerRequestId;
    // Worker replies arrive as message events, so bridge them to a promise.
    // eslint-disable-next-line promise/avoid-new
    const result = await new Promise<SummaryWorkerResponse["result"]>(
      (resolve, reject) => {
        this.workerRequests.set(id, { reject, resolve });
        const request: SummaryWorkerRequest = {
          databasePath: this.path,
          id,
          task,
        };
        // Worker postMessage has no target origin.
        // eslint-disable-next-line unicorn/require-post-message-target-origin
        worker.postMessage(request);
      }
    );
    if (!result) {
      throw new Error("Summary worker returned no result");
    }
    return result;
  }

  private summaryWorker(): Worker | undefined {
    if (
      this.path === ":memory:" ||
      process.env.TOKTRACKER_SUMMARY_WORKER === "0"
    ) {
      return undefined;
    }
    if (this.worker) {
      return this.worker;
    }
    const worker = new Worker(summaryWorkerUrl());
    worker.addEventListener(
      "message",
      (event: MessageEvent<SummaryWorkerResponse>) => {
        const pending = this.workerRequests.get(event.data.id);
        if (!pending) {
          return;
        }
        this.workerRequests.delete(event.data.id);
        if (event.data.error === undefined) {
          pending.resolve(event.data.result);
        } else {
          pending.reject(new Error(event.data.error));
        }
      }
    );
    worker.addEventListener("error", (event) => {
      this.stopWorker(new Error(`Summary worker failed: ${event.message}`));
    });
    this.worker = worker;
    return worker;
  }

  private stopWorker(error: Error): void {
    this.worker?.terminate();
    this.worker = undefined;
    for (const pending of this.workerRequests.values()) {
      pending.reject(error);
    }
    this.workerRequests.clear();
  }

  private cachedSummary(args: SummaryArguments, now: number): DashboardSummary {
    const key = Store.summaryCacheKey(args, now);
    const cached = this.freshCachedSummary(key, now);
    if (cached) {
      return cached;
    }
    const summary = this.computeSummary(...args);
    this.storeCachedSummary(key, summary, now, this.dataVersion);
    return summary;
  }

  private async warmSummary(
    args: SummaryArguments,
    now: number
  ): Promise<void> {
    try {
      await this.cachedSummaryAsync(args, now);
    } catch (error) {
      console.warn("TokTracker: summary warmup failed", error);
    }
  }

  private async warmSessions(): Promise<void> {
    const version = this.dataVersion;
    if (this.sessionSummaryCache?.version === version) {
      return;
    }
    const promise = this.loadSessionSummaries();
    this.sessionSummaryCache = { promise, version };
    try {
      await promise;
    } catch (error) {
      console.warn("TokTracker: session warmup failed", error);
    }
  }

  private scheduleSummaryWarmup(): void {
    const sessionsRecentlyRequested =
      Date.now() - this.sessionsRequestedAt <= SUMMARY_WARMUP_WINDOW_MS;
    if (
      this.summaryWarmup ||
      (this.summaryRequests.size === 0 && !sessionsRecentlyRequested)
    ) {
      return;
    }
    this.summaryWarmup = setTimeout(() => {
      this.summaryWarmup = undefined;
      const now = Date.now();
      if (now - this.sessionsRequestedAt <= SUMMARY_WARMUP_WINDOW_MS) {
        this.warmSessions();
      }
      for (const [key, request] of this.summaryRequests) {
        if (now - request.requestedAt > SUMMARY_WARMUP_WINDOW_MS) {
          this.summaryRequests.delete(key);
          continue;
        }
        this.warmSummary(request.args, now);
      }
    }, SUMMARY_WARMUP_DELAY_MS);
    this.summaryWarmup.unref?.();
  }

  computeSummary(
    deviceIds: string[],
    range: TimeRange,
    includeAllDevices: boolean,
    sessionSort: SessionSort,
    date?: string
  ): DashboardSummary {
    const where = deviceIds.length
      ? ` WHERE device_id IN (${deviceIds.map(() => "?").join(",")})`
      : "";
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const rows = this.db
      .query(
        `SELECT device_id,source_path,session_id,project FROM sessions${where}`
      )
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      .all(...deviceIds) as StoredSessionRow[];
    const selected = Store.parseLocalDate(date);
    const day = range === "day" ? selected : undefined;
    // A date with the year range selects that whole calendar year (Wrapped).
    const year = range === "year" ? selected?.getFullYear() : undefined;
    let rangeStart = Store.rangeStart(range);
    let rangeEnd = Number.POSITIVE_INFINITY;
    if (day) {
      rangeStart = day.getTime();
      rangeEnd = new Date(
        day.getFullYear(),
        day.getMonth(),
        day.getDate() + 1
      ).getTime();
    } else if (year !== undefined) {
      rangeStart = new Date(year, 0, 1).getTime();
      rangeEnd = new Date(year + 1, 0, 1).getTime();
    }
    const messages: UsageMessage[] = [
      ...this.usageForSessions(rows, deviceIds, rangeStart, rangeEnd).values(),
    ].flat();
    const core = summarize(messages, { hourly: range === "day" });
    if (range === "day") {
      core.hourly = Store.hourlyBuckets(core.hourly, day);
    }
    const deviceFilter =
      includeAllDevices || deviceIds.length === 0
        ? ""
        : ` WHERE id IN (${deviceIds.map(() => "?").join(",")})`;
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const devices = this.db
      .query(
        // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
        `SELECT id,name,platform,last_seen as lastSeen FROM devices${deviceFilter} ORDER BY name`
      )
      .all(
        ...(includeAllDevices ? [] : deviceIds)
        // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      ) as DashboardSummary["devices"];
    const bySession = new Map<string, UsageMessage[]>();
    const byAgent = new Map<string, UsageMessage[]>();
    const byModel = new Map<string, UsageMessage[]>();
    const byProject = new Map<string, UsageMessage[]>();
    for (const message of messages) {
      appendGroup(bySession, message.sessionId, message);
      appendGroup(byAgent, message.client, message);
      if (totalTokens(message.tokens) > 0) {
        appendGroup(byModel, canonicalModelId(message.modelId), message);
      }
      const project = projectLabel(message);
      if (project) {
        appendGroup(byProject, project, message);
      }
    }
    const agentDetails = summarizeGroups(byAgent);
    const modelDetails = summarizeGroups(byModel);
    const projectDetails = summarizeGroups(byProject);
    const sessions = [...bySession].map(([id, list]) => {
      const identity = parseSessionApiId(id);
      if (!identity) {
        throw new Error("Could not decode stored session identity");
      }
      let createdAt = Number.POSITIVE_INFINITY;
      let lastSeen = Number.NEGATIVE_INFINITY;
      for (const message of list) {
        createdAt = Math.min(createdAt, message.timestamp);
        lastSeen = Math.max(lastSeen, message.timestamp);
      }
      return {
        client: list[0]?.client ?? "unknown",
        cost: list.reduce((value, message) => value + message.cost, 0),
        createdAt,
        deviceId: identity.deviceId,
        id,
        lastSeen,
        model: canonicalModelId(topCostModel(list) ?? "unknown"),
        project: sessionProject(list),
        sessionId: identity.sessionId,
        sourcePath: identity.sourcePath,
        title: list.find((message) => message.sessionTitle?.trim())
          ?.sessionTitle,
        tokens: list.reduce(
          (value, message) => value + totalTokens(message.tokens),
          0
        ),
      };
    });
    let firstSession: (typeof sessions)[number] | undefined;
    for (const session of sessions) {
      if (!firstSession || session.createdAt < firstSession.createdAt) {
        firstSession = session;
      }
    }
    const recentSessions = sessions
      .toSorted((a, b) => b[sessionSort] - a[sessionSort])
      .slice(0, 20);
    return {
      ...core,
      agentDetails,
      devices,
      firstSession,
      modelDetails,
      projectDetails,
      recentSessions,
    };
  }

  private issueDashboardCredentials(
    deviceId: string,
    now: number
  ): DashboardCredentials {
    const accessToken = randomToken();
    const refreshToken = randomToken();
    const accessTokenExpiresAt = now + ACCESS_TOKEN_TTL_MS;
    const refreshTokenExpiresAt = now + REFRESH_TOKEN_TTL_MS;
    const insert = this.db.query(
      "INSERT INTO dashboard_tokens(token_hash,device_id,kind,created_at,expires_at) VALUES(?,?,?,?,?)"
    );
    insert.run(
      hashSecret(accessToken),
      deviceId,
      "access",
      now,
      accessTokenExpiresAt
    );
    insert.run(
      hashSecret(refreshToken),
      deviceId,
      "refresh",
      now,
      refreshTokenExpiresAt
    );
    return {
      accessToken,
      accessTokenExpiresAt,
      refreshToken,
      refreshTokenExpiresAt,
    };
  }

  private usageInsertStatement() {
    return this.db.query(
      "INSERT INTO session_usage(device_id,source_path,session_id,message_index,client,model_id,provider_id,workspace_key,workspace_label,timestamp,date,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,cost,cost_source,duration_ms,message_count,agent,dedup_key,session_title,is_turn_start) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    );
  }

  private static insertUsage(
    statement: ReturnType<Database["query"]>,
    deviceId: string,
    sourcePath: string,
    sessionId: string,
    index: number,
    message: UsageMessage
  ): void {
    statement.run(
      deviceId,
      sourcePath,
      sessionId,
      index,
      message.client,
      message.modelId,
      message.providerId,
      message.workspaceKey ?? null,
      message.workspaceLabel ?? null,
      message.timestamp,
      message.date,
      message.tokens.input,
      message.tokens.output,
      message.tokens.cacheRead,
      message.tokens.cacheWrite,
      message.tokens.reasoning,
      message.cost,
      message.costSource,
      message.durationMs ?? null,
      message.messageCount,
      message.agent ?? null,
      message.dedupKey ?? null,
      cleanSessionTitle(message.sessionTitle) ?? null,
      message.isTurnStart ? 1 : 0
    );
  }

  /**
   * Loads usage for the given sessions in one ordered scan. The scan is
   * narrowed in SQL by device and time range so large histories are not
   * materialized just to be discarded.
   */
  private usageForSessions(
    rows: StoredSessionRow[],
    deviceIds: string[] = [],
    rangeStart = Number.NEGATIVE_INFINITY,
    rangeEnd = Number.POSITIVE_INFINITY
  ): Map<string, UsageMessage[]> {
    const sessions = new Map(
      rows.map((row) => [
        sessionKey(row),
        { apiId: sessionApiId(sessionIdentity(row)), row },
      ])
    );
    const conditions: string[] = [];
    const parameters: (number | string)[] = [];
    if (deviceIds.length > 0) {
      conditions.push(`device_id IN (${deviceIds.map(() => "?").join(",")})`);
      parameters.push(...deviceIds);
    }
    if (Number.isFinite(rangeStart)) {
      conditions.push(
        `(CASE WHEN abs(timestamp)>${MILLISECOND_TIMESTAMP_THRESHOLD} THEN timestamp ELSE timestamp*1000 END)>=?`
      );
      parameters.push(rangeStart);
    }
    if (Number.isFinite(rangeEnd)) {
      conditions.push(
        `(CASE WHEN abs(timestamp)>${MILLISECOND_TIMESTAMP_THRESHOLD} THEN timestamp ELSE timestamp*1000 END)<?`
      );
      parameters.push(rangeEnd);
    }
    const where =
      conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
    const messages = new Map<string, UsageMessage[]>();
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const usageRows = this.db
      .query(
        `SELECT * FROM session_usage${where} ORDER BY device_id,source_path,session_id,message_index`
      )
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      .all(...parameters) as StoredUsageRow[];
    for (const usage of usageRows) {
      const key = sessionKey(usage);
      const session = sessions.get(key);
      if (!session) {
        continue;
      }
      const message = messageFromRow(usage, session.apiId, session.row.project);
      const list = messages.get(key);
      if (list) {
        list.push(message);
      } else {
        messages.set(key, [message]);
      }
    }
    return messages;
  }

  private usageForSession(row: StoredSessionRow): UsageMessage[] {
    const apiId = sessionApiId(sessionIdentity(row));
    // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
    const usageRows = this.db
      .query(
        "SELECT * FROM session_usage WHERE device_id=? AND source_path=? AND session_id=? ORDER BY message_index"
      )
      // SAFETY: bun:sqlite returns rows matching the explicitly selected columns and database schema.
      .all(row.device_id, row.source_path, row.session_id) as StoredUsageRow[];
    return usageRows.map((usage) => messageFromRow(usage, apiId, row.project));
  }

  private static summarizeSession(
    row: StoredSessionRow,
    list: UsageMessage[],
    includeParts = false
  ): SessionSummary {
    const identity = sessionIdentity(row);
    const id = sessionApiId(identity);
    const topModel = topCostModel(list);
    let cost = 0;
    let createdAt = Number.POSITIVE_INFINITY;
    let lastSeen = 0;
    let tokens = 0;
    for (const message of list) {
      cost += message.cost;
      createdAt = Math.min(createdAt, message.timestamp);
      lastSeen = Math.max(
        lastSeen,
        message.timestamp + (message.durationMs ?? 0)
      );
      tokens += totalTokens(message.tokens);
    }
    const summary: SessionSummary = {
      client: list[0]?.client ?? "unknown",
      cost,
      createdAt: list.length > 0 ? createdAt : 0,
      deviceId: identity.deviceId,
      id,
      lastSeen,
      model: topModel ? canonicalModelId(topModel) : "unknown",
      project: sessionProject(list),
      sessionId: identity.sessionId,
      sourcePath: identity.sourcePath,
      title: list.find((message) => message.sessionTitle?.trim())?.sessionTitle,
      tokens,
    };
    if (includeParts) {
      summary.parts = sessionParts(list);
    }
    return summary;
  }

  /** Parses `YYYY-MM-DD` as local midnight; undefined for anything else. */
  static parseLocalDate(value: string | undefined): Date | undefined {
    const match = value ? LOCAL_DATE_PATTERN.exec(value) : null;
    if (!match) {
      return undefined;
    }
    const year = Number(match.groups?.year);
    const month = Number(match.groups?.month);
    const dayOfMonth = Number(match.groups?.day);
    const parsed = new Date(year, month - 1, dayOfMonth);
    return parsed.getFullYear() === year &&
      parsed.getMonth() === month - 1 &&
      parsed.getDate() === dayOfMonth
      ? parsed
      : undefined;
  }

  private static hourlyBuckets(
    hourly: DashboardSummary["hourly"],
    selectedDay: Date = new Date()
  ): DashboardSummary["hourly"] {
    const values = new Map(hourly.map((point) => [point.date, point]));
    const now = selectedDay;
    const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    return Array.from({ length: 24 }, (_, hour) => {
      const date = `${day}T${pad(hour)}:00`;
      return values.get(date) ?? { cost: 0, date, tokens: 0 };
    });
  }

  private static rangeStart(range: TimeRange): number {
    const now = new Date();
    if (range === "all") {
      return Number.NEGATIVE_INFINITY;
    }
    if (range === "day") {
      return new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate()
      ).getTime();
    }
    if (range === "week") {
      return now.getTime() - 7 * 24 * 60 * 60 * 1000;
    }
    if (range === "month") {
      return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    }
    return new Date(now.getFullYear(), 0, 1).getTime();
  }
}
