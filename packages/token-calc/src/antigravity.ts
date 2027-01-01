// Ported from tokscale's antigravity_cli.rs (MIT, Junho Yeo), which documents the protobuf field numbers.
import { constants, Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { UsageMessage } from "@toktracker/shared";

import { inferProvider, normalizeWorkspace } from "./identity";
import { canonicalModelId, makeMessage, totalTokens } from "./model";

// Antigravity's internal routing ids, mapped to the models they serve.
const MODEL_ALIASES: ReadonlyMap<string, string> = new Map([
  ["gemini-pro-default", "gemini-3.1-pro"],
  ["gemini-pro-agent", "gemini-3.1-pro"],
  ["gemini-3-flash-a", "gemini-3.5-flash"],
  ["gemini-3-flash-agent", "gemini-3.5-flash"],
  ["gemini-3-flash-b", "gemini-3.5-flash"],
  ["gemini-3-flash-c", "gemini-3-flash-preview"],
  ["gemini-3.5-flash-extra-low", "gemini-3.5-flash"],
  ["gemini-3.5-flash-low", "gemini-3.5-flash"],
  ["gemini-3.5-flash-medium", "gemini-3.5-flash"],
  ["gemini-3.5-flash-high", "gemini-3.5-flash"],
  ["gemini-4-neon-s", "gemini-4-neon"],
  ["gemini-flash-worker-agy", "gemini-4-hydrogen"],
  ["gemini-pro-orchestrator", "gemini-4-carbon"],
  ["gemini-pro-orchestrator-argon", "gemini-4-argon"],
  ["gemini-pro-orchestrator-g1-pro", "gemini-4-argon"],
  ["gemini-pro-orchestrator-neon", "gemini-4-neon"],
]);
const ROUTING_MODEL = "gemini-default";
const PLANNER_STEP_TYPE = 15;

type ProtoFields = Map<number, number | Uint8Array>;

/** Reads the first value of each varint and length-delimited field. */
const readProto = (bytes: Uint8Array): ProtoFields => {
  const fields: ProtoFields = new Map();
  let position = 0;
  const varint = (): number => {
    let value = 0;
    let scale = 1;
    while (position < bytes.length) {
      const byte = bytes[position] ?? 0;
      position += 1;
      value += (byte % 128) * scale;
      if (byte < 128) {
        break;
      }
      scale *= 128;
    }
    return value;
  };
  while (position < bytes.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    let value: number | Uint8Array | undefined;
    if (wireType === 0) {
      value = varint();
    } else if (wireType === 2) {
      const length = varint();
      value = bytes.subarray(position, position + length);
      position += length;
    } else if (wireType === 1) {
      position += 8;
    } else if (wireType === 5) {
      position += 4;
    } else {
      break;
    }
    if (value !== undefined && position <= bytes.length && !fields.has(field)) {
      fields.set(field, value);
    }
  }
  return fields;
};

const messageField = (fields: ProtoFields, field: number): ProtoFields => {
  const value = fields.get(field);
  return value instanceof Uint8Array ? readProto(value) : new Map();
};
const numberField = (fields: ProtoFields, field: number): number => {
  const value = fields.get(field);
  return value === undefined || value instanceof Uint8Array
    ? 0
    : Math.min(value, Number.MAX_SAFE_INTEGER);
};
const stringField = (fields: ProtoFields, field: number): string => {
  const value = fields.get(field);
  return value instanceof Uint8Array
    ? new TextDecoder().decode(value).trim()
    : "";
};
const timestampField = (fields: ProtoFields, field: number): number => {
  const time = messageField(fields, field);
  return (
    numberField(time, 1) * 1000 + Math.trunc(numberField(time, 2) / 1_000_000)
  );
};

const responseModel = (generation: ProtoFields): string => {
  const model = stringField(generation, 19);
  return model === ROUTING_MODEL ? "" : model;
};

// A cleanly closed WAL database has no -wal file, and SQLite can then only open
// it read-only as immutable, because it must not create one in agy's folder.
const openReadonly = (file: string): Database =>
  new Database(
    existsSync(`${file}-wal`) ? file : `${pathToFileURL(file)}?immutable=1`,
    // Linux builds of SQLite only parse file: URLs when asked to.
    constants.SQLITE_OPEN_READONLY + constants.SQLITE_OPEN_URI
  );

const readTitle = (file: string, sessionId: string): string | undefined => {
  const summaries = path.join(
    path.dirname(path.dirname(file)),
    "conversation_summaries.db"
  );
  if (!existsSync(summaries)) {
    return undefined;
  }
  try {
    using db = openReadonly(summaries);
    const row = db
      .query<{ title: string }, [string]>(
        "SELECT title FROM conversation_summaries WHERE conversation_id=?"
      )
      .get(sessionId);
    return row?.title.trim() || undefined;
  } catch {
    // Titles are optional; usage must survive a locked or changed summary store.
    return undefined;
  }
};

const readWorkspace = (trajectory: ProtoFields): string | undefined => {
  try {
    return fileURLToPath(stringField(messageField(trajectory, 1), 1));
  } catch {
    return undefined;
  }
};

/** Throws on an unreadable database so the client retries instead of removing its sessions. */
export const parseAntigravitySqlite = (
  file: string,
  fallback = Date.now()
): UsageMessage[] => {
  using db = openReadonly(file);
  const tables = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master")
      .all()
      .map((row) => row.name)
  );
  if (!tables.has("gen_metadata")) {
    return [];
  }
  const readBlobs = (sql: string): ProtoFields[] =>
    db
      .query<{ data: Uint8Array }, []>(sql)
      .all()
      .map((row) => readProto(row.data));

  const generations = readBlobs(
    "SELECT data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx"
  ).map((row) => messageField(row, 1));
  const [trajectory = new Map()] = tables.has("trajectory_metadata_blob")
    ? readBlobs(
        "SELECT data FROM trajectory_metadata_blob WHERE data IS NOT NULL LIMIT 1"
      )
    : [];
  const steps = tables.has("steps")
    ? readBlobs(
        `SELECT metadata data FROM steps WHERE step_type=${PLANNER_STEP_TYPE} AND metadata IS NOT NULL`
      )
    : [];
  const stepTimes = new Map(
    steps.map((step) => [
      stringField(messageField(step, 9), 11),
      timestampField(step, 1),
    ])
  );

  const sessionId = path.basename(file, ".db");
  const sessionTitle = readTitle(file, sessionId);
  const sessionTime = timestampField(trajectory, 2) || fallback;
  const workspace = normalizeWorkspace(readWorkspace(trajectory));
  // Some turns carry only a display label; a sibling turn then names its model.
  const modelsByLabel = new Map(
    generations
      .filter((generation) => responseModel(generation))
      .map((generation) => [
        stringField(generation, 21),
        responseModel(generation),
      ])
  );

  const seen = new Set<string>();
  const messages: UsageMessage[] = [];
  for (const generation of generations) {
    const usage = messageField(generation, 4);
    const responseId = stringField(usage, 11);
    const reasoning = numberField(usage, 9);
    const tokens = {
      cacheRead: numberField(usage, 5),
      cacheWrite: numberField(usage, 4),
      input: numberField(usage, 2),
      output:
        numberField(usage, 10) ||
        Math.max(0, numberField(usage, 3) - reasoning),
      reasoning,
    };
    if (totalTokens(tokens) === 0 || seen.has(responseId)) {
      continue;
    }
    if (responseId) {
      seen.add(responseId);
    }
    const rawModel =
      responseModel(generation) ||
      modelsByLabel.get(stringField(generation, 21)) ||
      "unknown";
    const modelId = MODEL_ALIASES.get(rawModel) ?? canonicalModelId(rawModel);
    messages.push(
      makeMessage({
        client: "antigravity",
        cost: 0,
        dedupKey: responseId || undefined,
        modelId,
        providerId: inferProvider(modelId) ?? "antigravity",
        sessionId,
        sessionTitle,
        timestamp:
          timestampField(messageField(generation, 9), 4) ||
          stepTimes.get(responseId) ||
          sessionTime,
        tokens,
        workspaceKey: workspace.key,
        workspaceLabel: workspace.label,
      })
    );
  }
  return messages;
};
