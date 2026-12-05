/* eslint-disable vitest/prefer-importing-vitest-globals */
import { describe, expect, test } from "bun:test";

import { EMPTY_SUMMARY } from "../src/lib/dashboard.ts";
import { wrappedStats, wrappedYears } from "../src/lib/wrapped.ts";

const point = (date: string, tokens: number) => ({ cost: 0, date, tokens });

describe("wrappedYears", () => {
  const daily = [
    point("2024-03-01", 10),
    point("2025-06-01", 5),
    point("2026-02-01", 7),
    point("2023-01-01", 0),
  ];

  test("opens the current year only in December", () => {
    expect(wrappedYears(daily, new Date(2026, 10, 30))).toEqual([2025, 2024]);
    expect(wrappedYears(daily, new Date(2026, 11, 1))).toEqual([
      2026, 2025, 2024,
    ]);
  });
});

describe("wrappedStats", () => {
  test("derives streaks, busiest day and months for the year", () => {
    const stats = wrappedStats(
      {
        ...EMPTY_SUMMARY,
        agentDetails: {
          claude: {
            agents: [],
            daily: [point("2025-03-30", 10), point("2025-04-01", 0)],
            models: [{ cost: 0, name: "opus", tokens: 75 }],
            projects: [],
          },
        },
        agents: [
          { cost: 0, name: "codex", tokens: 25 },
          { cost: 0, name: "claude", tokens: 75 },
        ],
        daily: [
          point("2025-03-30", 10),
          point("2025-03-31", 40),
          point("2025-04-01", 20),
          point("2025-04-03", 30),
          point("2024-12-31", 99),
        ],
      },
      2025
    );
    expect(stats.activeDays).toBe(4);
    expect(stats.longestStreak).toBe(3);
    expect(stats.busiestDay).toEqual({ date: "2025-03-31", tokens: 40 });
    expect(stats.months[2]).toBe(50);
    expect(stats.months[3]).toBe(50);
    expect(stats.agents[0]?.name).toBe("claude");
    expect(stats.topAgentShare).toBe(75);
    expect(stats.firstDay).toBe("2025-03-30");
    expect(stats.streakStart).toBe("2025-03-30");
    expect(stats.agentCards[0]).toMatchObject({
      activeDays: 1,
      firstDay: "2025-03-30",
      model: "opus",
      name: "claude",
      share: 75,
    });
  });
});
