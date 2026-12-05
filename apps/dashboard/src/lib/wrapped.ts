import type { DashboardSummary } from "@toktracker/shared";

import { writeStorage } from "@/lib/appearance";

/** Wrapped for the current year opens in December; past years stay in settings. */
const WRAPPED_MONTH = 11;
const DAY_MS = 86_400_000;
const TOP_LIMIT = 5;
const THEME_STORAGE_KEY = "toktracker-wrapped-theme";
const DISMISSED_STORAGE_KEY = "toktracker-wrapped-dismissed";

export const WRAPPED_THEMES = [
  { label: "TokTracker", value: "toktracker" },
  { label: "Spotify", value: "spotify" },
  { label: "Claude", value: "claude" },
  { label: "Codex", value: "codex" },
  { label: "Cursor", value: "cursor" },
] as const;

export type WrappedTheme = (typeof WRAPPED_THEMES)[number]["value"];

interface RankedEntry {
  name: string;
  tokens: number;
}

/** One agent's trading card. */
export interface AgentCard extends RankedEntry {
  activeDays: number;
  firstDay?: string;
  model?: string;
  share: number;
}

export interface WrappedStats {
  activeDays: number;
  /** Counts of every agent, model and project used, not just the top five. */
  agentCount: number;
  /** Trading cards for the top five agents, number one first. */
  agentCards: AgentCard[];
  agents: RankedEntry[];
  busiestDay?: { date: string; tokens: number };
  firstDay?: string;
  firstSession?: DashboardSummary["firstSession"];
  longestStreak: number;
  streakStart?: string;
  modelCount: number;
  models: RankedEntry[];
  /** Tokens per calendar month, January first. */
  months: number[];
  projectCount: number;
  projects: RankedEntry[];
  topAgentShare: number;
  topModelShare: number;
  totals: DashboardSummary["totals"];
  year: number;
}

export const isWrappedSeason = (now: Date): boolean =>
  now.getMonth() === WRAPPED_MONTH;

/** Years with usage whose Wrapped is open, newest first. */
export const wrappedYears = (
  daily: DashboardSummary["daily"],
  now: Date
): number[] => {
  const current = now.getFullYear();
  const years = new Set<number>();
  for (const point of daily) {
    const year = Number(point.date.slice(0, 4));
    const open = year < current || (year === current && isWrappedSeason(now));
    if (point.tokens > 0 && open) {
      years.add(year);
    }
  }
  return [...years].toSorted((left, right) => right - left);
};

const used = (entries: RankedEntry[]): RankedEntry[] =>
  entries.filter((entry) => entry.tokens > 0);

const topByTokens = (entries: RankedEntry[]): RankedEntry[] =>
  used(entries)
    .toSorted((left, right) => right.tokens - left.tokens)
    .slice(0, TOP_LIMIT)
    .map(({ name, tokens }) => ({ name, tokens }));

const share = (part: number, entries: RankedEntry[]): number => {
  const total = entries.reduce((sum, entry) => sum + entry.tokens, 0);
  return total ? Math.round((part / total) * 100) : 0;
};

// Whole days since the epoch, so daylight saving never splits a streak.
const dayNumber = (date: string): number =>
  Date.UTC(
    Number(date.slice(0, 4)),
    Number(date.slice(5, 7)) - 1,
    Number(date.slice(8, 10))
  ) / DAY_MS;

/** Length and first index of the longest run of consecutive days. */
const longestRun = (days: number[]): { length: number; start: number } => {
  let longest = { length: 0, start: 0 };
  let current = 0;
  let previous = Number.NaN;
  for (const [position, day] of days.entries()) {
    current = day === previous + 1 ? current + 1 : 1;
    if (current > longest.length) {
      longest = { length: current, start: position - current + 1 };
    }
    previous = day;
  }
  return longest;
};

export const wrappedStats = (
  summary: DashboardSummary,
  year: number
): WrappedStats => {
  const active = summary.daily
    .filter((point) => point.tokens > 0 && point.date.startsWith(`${year}-`))
    .toSorted((left, right) => left.date.localeCompare(right.date));
  const months = Array.from({ length: 12 }, () => 0);
  let busiestDay: WrappedStats["busiestDay"];
  for (const point of active) {
    months[Number(point.date.slice(5, 7)) - 1] += point.tokens;
    if (!busiestDay || point.tokens > busiestDay.tokens) {
      busiestDay = { date: point.date, tokens: point.tokens };
    }
  }
  const agents = topByTokens(summary.agents);
  const models = topByTokens(summary.models);
  const streak = longestRun(active.map((point) => dayNumber(point.date)));
  const agentCards = agents.map((agent): AgentCard => {
    const detail = summary.agentDetails[agent.name];
    const days = (detail?.daily ?? [])
      .filter((point) => point.tokens > 0)
      .map((point) => point.date)
      .toSorted();
    return {
      ...agent,
      activeDays: days.length,
      firstDay: days[0],
      model: topByTokens(detail?.models ?? [])[0]?.name,
      share: share(agent.tokens, summary.agents),
    };
  });
  return {
    activeDays: active.length,
    agentCards,
    agentCount: used(summary.agents).length,
    agents,
    busiestDay,
    firstDay: active[0]?.date,
    firstSession: summary.firstSession,
    longestStreak: streak.length,
    modelCount: used(summary.models).length,
    models,
    months,
    projectCount: used(summary.projects).length,
    projects: topByTokens(summary.projects),
    streakStart: active[streak.start]?.date,
    topAgentShare: share(agents[0]?.tokens ?? 0, summary.agents),
    topModelShare: share(models[0]?.tokens ?? 0, summary.models),
    totals: summary.totals,
    year,
  };
};

const isWrappedTheme = (value: string | null): value is WrappedTheme =>
  WRAPPED_THEMES.some((theme) => theme.value === value);

/** The saved theme, else the brand of the agent that did the most work. */
export const initialWrappedTheme = (topAgent?: string): WrappedTheme => {
  let saved: string | null = null;
  try {
    saved = window.localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    // Without storage the theme follows the top agent.
  }
  if (isWrappedTheme(saved)) {
    return saved;
  }
  const agent = topAgent?.toLowerCase() ?? null;
  return isWrappedTheme(agent) ? agent : "toktracker";
};

export const saveWrappedTheme = (theme: WrappedTheme): void =>
  writeStorage(THEME_STORAGE_KEY, theme);

export const isWrappedDismissed = (year: number): boolean => {
  try {
    return window.localStorage.getItem(DISMISSED_STORAGE_KEY) === String(year);
  } catch {
    return false;
  }
};

export const dismissWrapped = (year: number): void =>
  writeStorage(DISMISSED_STORAGE_KEY, String(year));
