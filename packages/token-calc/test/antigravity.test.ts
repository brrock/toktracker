import { Database } from "bun:sqlite";
/* eslint-disable vitest/prefer-importing-vitest-globals */
import { expect, test } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseAntigravitySqlite } from "../src";

const varint = (value: number): number[] =>
  value < 128
    ? [value]
    : [(value % 128) + 128, ...varint(Math.floor(value / 128))];
const int = (field: number, value: number): number[] => [
  ...varint(field * 8),
  ...varint(value),
];
const bytes = (field: number, value: string | number[]): number[] => {
  const payload = [...Buffer.from(value)];
  return [...varint(field * 8 + 2), ...varint(payload.length), ...payload];
};
const generation = (responseId: string, model: string, usage: number[]) =>
  new Uint8Array(
    bytes(1, [
      ...bytes(4, [...int(1, 1535), ...usage, ...bytes(11, responseId)]),
      ...(model ? bytes(19, model) : []),
      ...bytes(21, "Gemini Neon (XHigh)"),
    ])
  );

test("Antigravity generations from a cleanly closed WAL database", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "toktracker-agy-"));
  const file = path.join(directory, "session-1.db");
  const db = new Database(file);
  db.exec(
    "PRAGMA journal_mode=WAL;CREATE TABLE gen_metadata(idx INTEGER,data BLOB);CREATE TABLE steps(step_type INTEGER,metadata BLOB);CREATE TABLE trajectory_metadata_blob(data BLOB)"
  );
  const addGeneration = db.query("INSERT INTO gen_metadata VALUES(?,?)");
  const usage = [
    ...int(2, 300),
    ...int(3, 50),
    ...int(5, 20_000),
    ...int(9, 30),
    ...int(10, 20),
  ];
  addGeneration.run(0, generation("r1", "gemini-4-neon-s", usage));
  addGeneration.run(1, generation("r1", "gemini-4-neon-s", usage));
  addGeneration.run(2, generation("r2", "", [...int(2, 7), ...int(3, 5)]));
  addGeneration.run(3, generation("", "gemini-4-neon-s", []));
  db.query("INSERT INTO steps VALUES(15,?)").run(
    new Uint8Array([
      ...bytes(1, [...int(1, 1_789_200_000), ...int(2, 5_000_000)]),
      ...bytes(9, bytes(11, "r1")),
    ])
  );
  db.query("INSERT INTO trajectory_metadata_blob VALUES(?)").run(
    new Uint8Array([
      ...bytes(1, bytes(1, "file:///work/my%20app")),
      ...bytes(2, int(1, 1_789_100_000)),
    ])
  );
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  const filesBefore = await readdir(directory);

  const messages = parseAntigravitySqlite(file);

  expect(messages).toHaveLength(2);
  expect(messages[0]).toMatchObject({
    client: "antigravity",
    dedupKey: "r1",
    modelId: "gemini-4-neon",
    providerId: "google",
    sessionId: "session-1",
    timestamp: 1_789_200_000_005,
    tokens: {
      cacheRead: 20_000,
      cacheWrite: 0,
      input: 300,
      output: 20,
      reasoning: 30,
    },
    workspaceLabel: "my app",
  });
  expect(messages[1]).toMatchObject({
    modelId: "gemini-4-neon",
    timestamp: 1_789_100_000_000,
    tokens: { input: 7, output: 5 },
  });
  expect(await readdir(directory)).toEqual(filesBefore);
});
