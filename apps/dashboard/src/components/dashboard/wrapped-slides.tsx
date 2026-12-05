import type { DashboardSummary } from "@toktracker/shared";
import { Play } from "lucide-react";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { AgentLogo, BrandMark } from "@/components/dashboard/primitives";
import { compact, money } from "@/lib/dashboard";
import { cn } from "@/lib/utils";
import type { AgentCard, WrappedStats, WrappedTheme } from "@/lib/wrapped";

/*
 * The story follows the order and page templates of Spotify Wrapped (teaser,
 * count, ranked list, countdown, card pack, trading cards, time machine,
 * share cards), told with TokTracker data. Chapters keep one key colour.
 */

const COUNT_DURATION_MS = 1950;
const ACTIVE_ROW_MS = 1400;
const TEASER_MS = 3000;
const STAT_MS = 5500;
const LIST_MS = 7000;
const LOCKUP_MS = 2500;
const COUNTDOWN = 3;
const PACK_SIZE = 5;
/** Praise above the tokens count, one per colour tier as it climbs. */
const TIER_WORDS = ["Nice", "Bravo", "Impressive", "Stupendous"] as const;
const MONTHS = Array.from({ length: 12 }, (_, month) =>
  new Intl.DateTimeFormat(undefined, { month: "long" }).format(
    new Date(2000, month, 1)
  )
);

export type WrappedArt = "arcs" | "rings" | "blobs" | "glow" | "warp";

export interface Slide {
  art: WrappedArt;
  /** Teasers move on by themselves; other pages wait for Next. */
  autoAdvance?: boolean;
  chapter: 1 | 2 | 3;
  content: ReactNode;
  duration: number;
  id: string;
  label: string;
  share?: boolean;
}

const asIs = (name: string): string => name;

const titleCase = (name: string): string =>
  `${name[0]?.toUpperCase() ?? ""}${name.slice(1)}`;

const dayMonth = (date: Date): string =>
  new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long" }).format(
    date
  );

const localDate = (date: string): Date => new Date(`${date}T00:00:00`);

const clock = (date: Date): string =>
  new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
  }).format(date);

const fullNumber = (value: number): string =>
  Math.round(value).toLocaleString();

const plural = (count: number, word: string): string =>
  `${compact(count)} ${word}${count === 1 ? "" : "s"}`;

// Approximates the study's count curve, cubic-bezier(0.45, 0, 0.4, 1).
const easeInOutCubic = (progress: number): number =>
  progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;

const reducedMotion = (): boolean =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const useProgress = (): number => {
  const [progress, setProgress] = useState(() => (reducedMotion() ? 1 : 0));
  useEffect(() => {
    if (reducedMotion()) {
      return;
    }
    const start = performance.now();
    let frame = 0;
    const tick = (now: number): void => {
      const next = Math.min(1, (now - start) / COUNT_DURATION_MS);
      setProgress(next);
      if (next < 1) {
        frame = requestAnimationFrame(tick);
      }
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);
  return progress;
};

const Light = ({ children }: { children: ReactNode }) => (
  <p className="wrapped-display wrapped-light wrapped-headline">{children}</p>
);

const Headline = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) => (
  <h2
    className={cn(
      "wrapped-display wrapped-headline wrapped-key wrapped-rise whitespace-pre-line",
      className
    )}
  >
    {children}
  </h2>
);

const Body = ({ children }: { children: ReactNode }) => (
  <p className="wrapped-body wrapped-fade">{children}</p>
);

const Data = ({ children }: { children: ReactNode }) => (
  <strong className="font-bold">{children}</strong>
);

const Stack = ({ children }: { children: ReactNode }) => (
  <div className="wrapped-stack">{children}</div>
);

export const BrandLogo = ({
  className = "wrapped-logo",
  theme,
}: {
  className?: string;
  theme: WrappedTheme;
}) => {
  if (theme === "claude") {
    return (
      <img
        src="/agent-logos/client-claude.jpg"
        alt=""
        className={cn(className, "wrapped-zoom rounded-3xl")}
      />
    );
  }
  if (theme === "codex" || theme === "cursor") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          className,
          "wrapped-zoom",
          theme === "codex" ? "wrapped-logo-codex" : "wrapped-logo-cursor"
        )}
      />
    );
  }
  return (
    <span className={cn(className, "wrapped-zoom")}>
      <BrandMark className="size-full rounded-full" />
    </span>
  );
};

/** Models have no artwork, so their maker's agent logo stands in. */
const MODEL_LOGOS = [
  [/^(?:claude|opus|sonnet|haiku)/u, "claude"],
  [/^(?:gpt|o\d|codex)/u, "codex"],
  [/^(?:cursor|composer)/u, "cursor"],
] as const;

const Cover = ({ className, name }: { className: string; name: string }) => {
  const logo = MODEL_LOGOS.find(([pattern]) => pattern.test(name))?.[1];
  if (logo) {
    return <AgentLogo name={logo} size={className} />;
  }
  return (
    <span
      className={cn(
        className,
        "wrapped-display grid shrink-0 place-items-center bg-wrapped-key text-wrapped-ground"
      )}
    >
      <span className="wrapped-headline">{name.slice(0, 2).toUpperCase()}</span>
    </span>
  );
};

const Equalizer = () => (
  <span aria-hidden="true" className="flex h-4 shrink-0 items-end gap-0.5">
    {[0, 1, 2].map((bar) => (
      <span
        key={bar}
        className="wrapped-eq h-full w-1 bg-current"
        style={{ "--stagger-index": bar }}
      />
    ))}
  </span>
);

/** The count climbs through four colour tiers, each with its own praise. */
const TokenCount = ({ tokens }: { tokens: number }) => {
  const progress = useProgress();
  const tier = Math.min(
    Math.floor(progress * TIER_WORDS.length),
    TIER_WORDS.length - 1
  );
  return (
    <Stack>
      <p
        data-tier={tier + 1}
        className="wrapped-display wrapped-headline wrapped-key"
      >
        {TIER_WORDS[tier]}
      </p>
      <p
        data-tier={tier + 1}
        className="wrapped-display wrapped-stat-fit wrapped-key wrapped-glow tabular-nums"
        style={{ "--stat-chars": fullNumber(tokens).length }}
      >
        {fullNumber(tokens * easeInOutCubic(progress))}
      </p>
      <p
        data-tier={tier + 1}
        className="wrapped-display wrapped-headline wrapped-key"
      >
        tokens used
      </p>
    </Stack>
  );
};

const HeroCount = ({ value }: { value: number }) => {
  const progress = useProgress();
  return (
    <p className="wrapped-display wrapped-hero wrapped-key wrapped-glow tabular-nums">
      {fullNumber(value * easeInOutCubic(progress))}
    </p>
  );
};

/** The clock rolls from midnight on 1 January to the year's first session. */
const ClockRoll = ({ at }: { at: Date }) => {
  const progress = useProgress();
  const midnight = new Date(at.getFullYear(), 0, 1).getTime();
  const shown = new Date(
    midnight + (at.getTime() - midnight) * easeInOutCubic(progress)
  );
  return (
    <p className="wrapped-display wrapped-year wrapped-key tabular-nums">
      {dayMonth(shown)}
      <br />
      {clock(shown)}
    </p>
  );
};

/** Ranked rows; one at a time lights up with an equaliser, as if playing. */
const RankedList = ({
  entries,
  format = asIs,
  thumbnails = false,
  title,
}: {
  entries: WrappedStats["models"];
  format?: (name: string) => string;
  thumbnails?: boolean;
  title: string;
}) => {
  const [active, setActive] = useState(0);
  useEffect(() => {
    if (reducedMotion()) {
      return;
    }
    const timer = window.setInterval(
      () => setActive((row) => (row + 1) % entries.length),
      ACTIVE_ROW_MS
    );
    return () => window.clearInterval(timer);
  }, [entries.length]);
  return (
    <div className="flex h-full flex-col justify-center px-4">
      <Headline className="text-center">{title}</Headline>
      <ol className="mt-6 border-t border-wrapped-rule">
        {entries.map((entry, rank) => (
          <li
            key={entry.name}
            className="wrapped-rise flex items-center gap-3 border-b border-wrapped-rule px-2 py-3 text-wrapped-key"
            style={{ "--rank": rank, "--stagger-index": rank + 1 }}
          >
            <span className="wrapped-body w-5 shrink-0 tabular-nums">
              {rank + 1}
            </span>
            {thumbnails && (
              <Cover className="wrapped-thumb rounded-none" name={entry.name} />
            )}
            <span className="min-w-0 flex-1">
              <span className="wrapped-display wrapped-row block truncate">
                {format(entry.name)}
              </span>
              {rank === active && (
                <span className="wrapped-caption block text-wrapped-chrome">
                  {compact(entry.tokens)} tokens
                </span>
              )}
            </span>
            {rank === active ? (
              <Equalizer />
            ) : (
              <Play className="size-4 shrink-0 fill-current" />
            )}
          </li>
        ))}
      </ol>
    </div>
  );
};

const MonthChart = ({ months }: { months: number[] }) => {
  const peak = Math.max(...months, 1);
  return (
    <div className="wrapped-chart wrapped-fade flex w-full items-end gap-1.5">
      {months.map((tokens, month) => (
        <div
          key={MONTHS[month]}
          className="flex h-full flex-1 flex-col items-center justify-end gap-2"
        >
          <div
            className="wrapped-bar animate-grow-up w-full rounded-t-sm"
            style={{ "--bar-size": `${Math.max((tokens / peak) * 100, 1)}%` }}
          />
          <span className="wrapped-caption wrapped-label text-wrapped-muted">
            {MONTHS[month]?.[0]}
          </span>
        </div>
      ))}
    </div>
  );
};

const CardStat = ({ label, value }: { label: string; value: string }) => (
  <span className="block min-w-0">
    <span className="wrapped-caps block opacity-75">{label}</span>
    <span className="wrapped-body block truncate font-bold">{value}</span>
  </span>
);

/** The spine down the right edge of a card or pack. */
const Spine = ({ children, year }: { children?: ReactNode; year: number }) => (
  <span className="wrapped-vertical wrapped-caps absolute top-4 right-3 bottom-4 flex items-center justify-between">
    <span className="wrapped-spine">{year} Wrapped</span>
    {children}
  </span>
);

/** A collectible card for one agent; tap it to flip it over. */
const TradingCard = ({
  card,
  rank,
  year,
}: {
  card: AgentCard;
  rank: number;
  year: number;
}) => {
  const [flipped, setFlipped] = useState(false);
  const firstDay = card.firstDay ? dayMonth(localDate(card.firstDay)) : "—";
  return (
    <button
      type="button"
      aria-label={flipped ? "Show the front of the card" : "Flip the card"}
      onClick={() => setFlipped((value) => !value)}
      className="wrapped-zoom pointer-events-auto perspective-distant"
    >
      <span
        className={cn(
          "grid transition-transform duration-300 transform-3d",
          flipped && "rotate-y-180"
        )}
      >
        <span className="wrapped-card relative col-start-1 row-start-1 flex flex-col justify-end gap-3 p-5 pr-12 text-left backface-hidden">
          <span className="absolute top-5 left-5 overflow-hidden rounded-full ring-4 ring-current/30">
            <AgentLogo name={card.name} size="wrapped-avatar" />
          </span>
          <span className="wrapped-card-name">{titleCase(card.name)}</span>
          <span className="grid grid-cols-2 gap-3 border-t border-current/30 pt-3">
            <CardStat label="Tokens" value={compact(card.tokens)} />
            <CardStat label="Share" value={`${card.share}%`} />
          </span>
          <Spine year={year}>
            <span>#{rank} top agent</span>
          </Spine>
        </span>
        <span className="wrapped-card wrapped-card-back relative col-start-1 row-start-1 grid rotate-y-180 grid-cols-2 content-center gap-4 p-5 pr-12 text-left backface-hidden">
          <span className="wrapped-card-name col-span-2">
            {titleCase(card.name)}
          </span>
          <CardStat label="First session" value={firstDay} />
          <CardStat label="Active days" value={`${card.activeDays}`} />
          <CardStat label="Tokens" value={compact(card.tokens)} />
          <CardStat label="Share" value={`${card.share}%`} />
          {card.model && (
            <span className="col-span-2">
              <CardStat label="Top model" value={card.model} />
            </span>
          )}
          <Spine year={year} />
        </span>
      </span>
    </button>
  );
};

/** Browse every year TokTracker has seen, starting with the first. */
const TimeMachine = ({
  daily,
  firstYear,
}: {
  daily: DashboardSummary["daily"];
  firstYear: number;
}) => {
  const years = new Map<number, { days: number; tokens: number }>();
  for (const point of daily) {
    const pointYear = Number(point.date.slice(0, 4));
    const entry = years.get(pointYear) ?? { days: 0, tokens: 0 };
    if (point.tokens > 0) {
      entry.days += 1;
      entry.tokens += point.tokens;
    }
    years.set(pointYear, entry);
  }
  const options = [...years.keys()].toSorted((left, right) => left - right);
  const [selected, setSelected] = useState(firstYear);
  const current = years.get(selected) ?? { days: 0, tokens: 0 };
  return (
    <>
      <div className="wrapped-stack">
        <div key={selected} className="wrapped-rise text-wrapped-key">
          <Light>
            {selected === firstYear ? "Your first year" : "Back in"}
          </Light>
          <p className="wrapped-display wrapped-year">{selected}</p>
        </div>
        <Body>
          You used <Data>{compact(current.tokens)}</Data> tokens across{" "}
          <Data>{plural(current.days, "day")}</Data>.
        </Body>
      </div>
      <div
        aria-label="Year"
        className="pointer-events-auto absolute right-6 bottom-28 flex gap-1"
      >
        {options.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={option === selected}
            onClick={() => setSelected(option)}
            className={cn(
              "wrapped-chip rounded-full font-bold transition",
              option === selected
                ? "bg-wrapped-key text-wrapped-ground"
                : "text-wrapped-key hover:opacity-80"
            )}
          >
            {option}
          </button>
        ))}
      </div>
    </>
  );
};

const ShareRows = ({
  entries,
  format = asIs,
  label,
}: {
  entries: WrappedStats["models"];
  format?: (name: string) => string;
  label: string;
}) => (
  <div className="min-w-0">
    <p className="wrapped-caption opacity-75">{label}</p>
    <ol className="wrapped-caption mt-1 font-bold">
      {entries.map((entry, rank) => (
        <li key={entry.name} className="truncate">
          {rank + 1} {format(entry.name)}
        </li>
      ))}
    </ol>
  </div>
);

const ShareFact = ({ label, value }: { label: string; value: string }) => (
  <div className="min-w-0">
    <p className="wrapped-caption opacity-75">{label}</p>
    <p className="wrapped-row wrapped-display truncate">{value}</p>
  </div>
);

/** Summary cards side by side, swiped like the share carousel. */
const ShareCards = ({
  name,
  stats,
  theme,
}: {
  name: string;
  stats: WrappedStats;
  theme: WrappedTheme;
}) => {
  const [page, setPage] = useState(0);
  const topMonth = stats.months.indexOf(Math.max(...stats.months));
  const cards = [
    {
      body: (
        <>
          <div className="grid grid-cols-2 gap-3">
            <ShareRows
              entries={stats.agents}
              format={titleCase}
              label="Top agents"
            />
            <ShareRows entries={stats.models} label="Top models" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <ShareFact
              label="Tokens used"
              value={compact(stats.totals.tokens)}
            />
            <ShareFact
              label="Top project"
              value={stats.projects[0]?.name ?? "—"}
            />
          </div>
        </>
      ),
      title: `Your ${stats.year} in Tokens`,
    },
    {
      body: (
        <div className="grid grid-cols-2 gap-3">
          <ShareFact
            label="Longest streak"
            value={plural(stats.longestStreak, "day")}
          />
          <ShareFact label="Active days" value={`${stats.activeDays}`} />
          <ShareFact label="Biggest month" value={MONTHS[topMonth] ?? "—"} />
          <ShareFact label="Sessions" value={compact(stats.totals.sessions)} />
        </div>
      ),
      title: "Your Coding Self",
    },
  ];
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4">
      <div
        className="wrapped-carousel pointer-events-auto flex w-full snap-x snap-mandatory gap-3 overflow-x-auto"
        onScroll={(event) => {
          const { clientWidth, scrollLeft } = event.currentTarget;
          setPage(Math.round(scrollLeft / (clientWidth * 0.7)));
        }}
      >
        {cards.map((card, position) => (
          <div
            key={card.title}
            className="wrapped-share-card wrapped-zoom flex shrink-0 snap-center flex-col gap-4 p-5 text-left"
            style={{ "--stagger-index": position }}
          >
            <p className="wrapped-display wrapped-headline">{card.title}</p>
            {position === 0 ? (
              <BrandLogo className="wrapped-avatar self-center" theme={theme} />
            ) : (
              <span className="wrapped-avatar wrapped-display wrapped-stat grid place-items-center self-center rounded-full bg-wrapped-ground text-wrapped-key">
                {(name || "You")[0]?.toUpperCase()}
              </span>
            )}
            <div className="mt-auto space-y-3">{card.body}</div>
            <p className="wrapped-caps flex justify-between">
              <span>TokTracker</span>
              <span>Wrapped {stats.year}</span>
            </p>
          </div>
        ))}
      </div>
      <div aria-hidden="true" className="flex gap-1.5">
        {cards.map((card, position) => (
          <span
            key={card.title}
            className={cn(
              "size-2 rounded-full",
              position === page ? "bg-wrapped-chrome" : "bg-wrapped-track"
            )}
          />
        ))}
      </div>
      <p className="wrapped-body wrapped-display text-wrapped-chrome">
        Swipe for more…
      </p>
    </div>
  );
};

const teaser = (
  id: string,
  chapter: Slide["chapter"],
  art: WrappedArt,
  title: string,
  body?: string
): Slide => ({
  art,
  autoAdvance: true,
  chapter,
  content: (
    <Stack>
      <Headline>{title}</Headline>
      {body && <Body>{body}</Body>}
    </Stack>
  ),
  duration: TEASER_MS,
  id,
  label: title,
});

export const messageSlide = (
  id: string,
  title: string,
  body: string
): Slide => ({
  ...teaser(id, 1, "arcs", title, body),
  autoAdvance: false,
});

/** The models just behind the top one, counted down to it. */
const countdown = (stats: WrappedStats): Slide[] =>
  stats.models
    .slice(1, COUNTDOWN)
    .map((model, index) => ({ model, rank: index + 2 }))
    .toReversed()
    .map(({ model, rank }) => ({
      art: "blobs",
      chapter: 3,
      content: (
        <Stack>
          <span className="wrapped-zoom">
            <Cover className="wrapped-cover rounded-none" name={model.name} />
          </span>
          <div className="wrapped-rise text-wrapped-key">
            <p className="wrapped-display wrapped-headline">#{rank}</p>
            <p className="wrapped-display wrapped-date break-words">
              {model.name}
            </p>
          </div>
          <Body>
            <Data>{compact(model.tokens)}</Data> tokens this year.
          </Body>
        </Stack>
      ),
      duration: STAT_MS,
      id: `model-${rank}`,
      label: `#${rank} model: ${model.name}`,
      share: true,
    }));

/** Cards five to two, dealt from the pack before number one. */
const dealtCards = (stats: WrappedStats): Slide[] =>
  stats.agentCards
    .map((card, index) => ({ card, rank: index + 1 }))
    .slice(1)
    .toReversed()
    .map(({ card, rank }) => ({
      art: "glow",
      chapter: 1,
      content: (
        <Stack>
          <Headline>#{rank}</Headline>
          <TradingCard card={card} rank={rank} year={stats.year} />
          <p className="wrapped-caption wrapped-fade text-wrapped-chrome">
            Tap the card to flip
          </p>
        </Stack>
      ),
      duration: STAT_MS,
      id: `agent-${rank}`,
      label: `#${rank} agent: ${titleCase(card.name)}`,
    }));

const browsableYears = (daily: DashboardSummary["daily"]): number[] =>
  [
    ...new Set(
      daily
        .filter((point) => point.tokens > 0)
        .map((point) => Number(point.date.slice(0, 4)))
    ),
  ].toSorted((left, right) => left - right);

const beginningSlides = (stats: WrappedStats): Slide[] => {
  const first = stats.firstSession;
  if (!first) {
    return [];
  }
  const firstAt = new Date(first.createdAt);
  const { year } = stats;
  return [
    {
      art: "rings",
      autoAdvance: true,
      chapter: 1,
      content: (
        <Stack>
          <p className="wrapped-body text-wrapped-key">
            Let’s start at the very beginning
          </p>
          <ClockRoll at={firstAt} />
        </Stack>
      ),
      duration: TEASER_MS,
      id: "beginning",
      label: "Let’s start at the very beginning",
    },
    {
      art: "blobs",
      chapter: 2,
      content: (
        <Stack>
          <span className="wrapped-zoom">
            <AgentLogo name={first.client} size="wrapped-cover rounded-none" />
          </span>
          <div className="wrapped-rise space-y-2 text-wrapped-key">
            <p className="wrapped-display wrapped-body">
              On {dayMonth(firstAt)} at {clock(firstAt)}
            </p>
            <p className="wrapped-body">
              The first session you started in {year}
            </p>
            <p className="wrapped-display wrapped-headline line-clamp-3">
              {first.title?.trim() || first.project} with{" "}
              {titleCase(first.client)}
            </p>
          </div>
        </Stack>
      ),
      duration: STAT_MS,
      id: "first-session",
      label: "Your first session",
      share: true,
    },
  ];
};

const agentSlides = (stats: WrappedStats): Slide[] => {
  const [topCard] = stats.agentCards;
  if (!topCard) {
    return [];
  }
  const { year } = stats;
  const sealed = Math.min(stats.agentCards.length, PACK_SIZE);
  const slides: (Slide | false)[] = [
    teaser(
      "agents-teaser",
      1,
      "glow",
      `You worked with ${plural(stats.agentCount, "agent")}`,
      `Your top ${sealed === 1 ? "one is" : `${sealed} are`} sealed inside.`
    ),
    {
      art: "glow",
      chapter: 1,
      content: (
        <Stack>
          <div className="wrapped-pack wrapped-zoom relative flex flex-col justify-between p-5 pr-12 text-left">
            <p className="wrapped-pack-title">
              Your Top {sealed}
              <br />
              Agents
            </p>
            <p className="wrapped-caps flex justify-between">
              <span>Trading card pack</span>
              <span>#1–{sealed}</span>
            </p>
            <Spine year={year} />
          </div>
          <p className="wrapped-caption wrapped-fade text-wrapped-chrome">
            Tap to open
          </p>
        </Stack>
      ),
      duration: TEASER_MS,
      id: "pack",
      label: `Your top ${sealed} agents`,
    },
    ...dealtCards(stats),
    {
      art: "glow",
      chapter: 1,
      content: (
        <Stack>
          <div className="wrapped-rise text-wrapped-key">
            <p className="wrapped-display wrapped-headline">Your top agent</p>
            <p className="wrapped-body mt-2">
              You spent <Data>{compact(topCard.tokens)}</Data> tokens with{" "}
              {titleCase(topCard.name)}, <Data>{topCard.share}%</Data> of your
              year.
            </p>
          </div>
          <TradingCard card={topCard} rank={1} year={year} />
        </Stack>
      ),
      duration: STAT_MS,
      id: "top-agent",
      label: `Top agent: ${titleCase(topCard.name)}`,
      share: true,
    },
    stats.agents.length > 1 && {
      art: "glow",
      chapter: 1,
      content: (
        <Stack>
          <Headline>Your top agents</Headline>
          <div className="wrapped-share-card flex flex-col items-center justify-center gap-5 p-5">
            <div className="flex flex-wrap items-center justify-center gap-2">
              {stats.agents.map((agent, rank) => (
                <span
                  key={agent.name}
                  className="wrapped-zoom"
                  style={{ "--stagger-index": rank }}
                >
                  <AgentLogo
                    name={agent.name}
                    size={cn(
                      "rounded-full",
                      rank === 0 ? "wrapped-avatar" : "wrapped-tile"
                    )}
                  />
                </span>
              ))}
            </div>
            <ol className="wrapped-body wrapped-fade space-y-1 text-center">
              {stats.agents.map((agent, rank) => (
                <li key={agent.name}>
                  <span className="opacity-70">{rank + 1} </span>
                  <span className="wrapped-display">
                    {titleCase(agent.name)}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        </Stack>
      ),
      duration: STAT_MS,
      id: "agents",
      label: "Your top agents",
      share: true,
    },
  ];
  return slides.filter((slide): slide is Slide => Boolean(slide));
};

const timeMachineSlides = (allDaily: DashboardSummary["daily"]): Slide[] => {
  const years = browsableYears(allDaily);
  const [firstYear] = years;
  if (firstYear === undefined || years.length < 2) {
    return [];
  }
  return [
    teaser(
      "time-machine",
      3,
      "warp",
      "Oh, and one more thing",
      `We built you a time machine. See you in ${firstYear}.`
    ),
    {
      art: "warp",
      chapter: 3,
      content: <TimeMachine daily={allDaily} firstYear={firstYear} />,
      duration: STAT_MS,
      id: "first-year",
      label: `Your first year: ${firstYear}`,
      share: true,
    },
  ];
};

export const buildSlides = ({
  allDaily,
  name,
  onReplay,
  stats,
  theme,
}: {
  allDaily: DashboardSummary["daily"];
  name: string;
  onReplay: () => void;
  stats: WrappedStats;
  theme: WrappedTheme;
}): Slide[] => {
  const { totals, year } = stats;
  if (totals.tokens === 0) {
    return [
      messageSlide(
        "empty",
        "Nothing to unwrap",
        `TokTracker didn’t record any usage in ${year}.`
      ),
    ];
  }
  const [topModel] = stats.models;
  const topMonth = stats.months.indexOf(Math.max(...stats.months));

  const slides: (Slide | false | undefined)[] = [
    // Chapter 1: hello, and how it began.
    {
      art: "arcs",
      autoAdvance: true,
      chapter: 1,
      content: (
        <Stack>
          <BrandLogo className="wrapped-cover" theme={theme} />
        </Stack>
      ),
      duration: LOCKUP_MS,
      id: "intro",
      label: `Your ${year} Wrapped`,
    },
    teaser("greeting", 1, "arcs", name ? `Buckle up,\n${name}` : "Buckle up"),
    ...beginningSlides(stats),
    // Chapter 3: volume.
    teaser(
      "tally",
      3,
      "blobs",
      "You used a lot of tokens this year",
      "We kept a tally."
    ),
    {
      art: "blobs",
      chapter: 3,
      content: (
        <div className="flex h-full flex-col justify-center">
          <TokenCount tokens={totals.tokens} />
          <div className="wrapped-pad -mt-8 text-center text-wrapped-key">
            <Body>
              That’s <Data>{plural(totals.sessions, "session")}</Data> and{" "}
              <Data>{plural(totals.messages, "message")}</Data>.
            </Body>
          </div>
        </div>
      ),
      duration: STAT_MS,
      id: "tokens",
      label: `${compact(totals.tokens)} tokens used`,
      share: true,
    },
    // Chapter 1: rhythm.
    teaser("streak-teaser", 1, "arcs", "New year, new streak?"),
    {
      art: "arcs",
      chapter: 1,
      content: (
        <Stack>
          <Headline>You were on a roll</Headline>
          <HeroCount value={stats.longestStreak} />
          <Body>
            Your longest run was{" "}
            <Data>{plural(stats.longestStreak, "day")}</Data> in a row
            {stats.streakStart
              ? `, starting ${dayMonth(localDate(stats.streakStart))}`
              : ""}
            . You showed up on <Data>{stats.activeDays}</Data> days in all.
          </Body>
        </Stack>
      ),
      duration: STAT_MS,
      id: "streak",
      label: `${plural(stats.longestStreak, "day")} in a row`,
      share: true,
    },
    {
      art: "rings",
      chapter: 1,
      content: (
        <Stack>
          <Headline>{MONTHS[topMonth]} was your biggest month</Headline>
          <MonthChart months={stats.months} />
          <Body>
            <Data>{compact(stats.months[topMonth] ?? 0)}</Data> tokens in{" "}
            {MONTHS[topMonth]} alone.
          </Body>
        </Stack>
      ),
      duration: STAT_MS,
      id: "months",
      label: `Biggest month: ${MONTHS[topMonth]}`,
      share: true,
    },
    // Chapter 2: projects, as genres.
    stats.projects.length > 0 &&
      teaser(
        "projects-teaser",
        2,
        "rings",
        `You jumped between ${plural(stats.projectCount, "project")}`,
        "Your work must be seen."
      ),
    stats.projects.length > 0 && {
      art: "blobs",
      chapter: 2,
      content: (
        <RankedList entries={stats.projects} title="Your top projects" />
      ),
      duration: LIST_MS,
      id: "projects",
      label: "Your top projects",
      share: true,
    },
    // Chapter 3: models, as songs, counted down.
    topModel &&
      teaser(
        "models-teaser",
        3,
        "arcs",
        `${plural(stats.modelCount, "model")} kept you company`,
        stats.models.length > 1
          ? "But one rose above them all. Cue the countdown."
          : "And one did it all."
      ),
    ...countdown(stats),
    topModel && {
      art: "rings",
      chapter: 3,
      content: (
        <Stack>
          <span className="wrapped-zoom">
            <Cover
              className="wrapped-cover rounded-none"
              name={topModel.name}
            />
          </span>
          <div className="wrapped-rise text-wrapped-key">
            <p className="wrapped-body">Your top model</p>
            <p className="wrapped-display wrapped-date break-words">
              {topModel.name}
            </p>
          </div>
          <Body>
            <Data>{compact(topModel.tokens)}</Data> tokens, or{" "}
            <Data>{stats.topModelShare}%</Data> of your year.
          </Body>
        </Stack>
      ),
      duration: STAT_MS,
      id: "top-model",
      label: `Top model: ${topModel.name}`,
      share: true,
    },
    stats.models.length > 1 && {
      art: "blobs",
      chapter: 3,
      content: (
        <RankedList entries={stats.models} thumbnails title="Your top models" />
      ),
      duration: LIST_MS,
      id: "models",
      label: "Your top models",
      share: true,
    },
    // Chapter 1: agents, as artists, sealed in a card pack.
    ...agentSlides(stats),
    totals.cost > 0 && {
      art: "rings",
      chapter: 2,
      content: (
        <Stack>
          <Headline>There was so much to build</Headline>
          <p className="wrapped-display wrapped-stat wrapped-key wrapped-glow wrapped-rise tabular-nums">
            {money(totals.cost)}
          </p>
          <Body>
            <Data>{money(totals.reportedCost)}</Data> reported by providers and{" "}
            <Data>{money(totals.estimatedCost)}</Data> estimated from list
            prices.
          </Body>
        </Stack>
      ),
      duration: STAT_MS,
      id: "cost",
      label: `${money(totals.cost)} of usage`,
      share: true,
    },
    // Chapter 3: the time machine.
    ...timeMachineSlides(allDaily),
    // The close.
    {
      art: "arcs",
      autoAdvance: true,
      chapter: 1,
      content: (
        <Stack>
          <div className="flex items-center gap-3">
            <BrandLogo className="wrapped-tile" theme={theme} />
            <p className="wrapped-display wrapped-stat wrapped-key wrapped-rise">
              {year}
            </p>
          </div>
        </Stack>
      ),
      duration: LOCKUP_MS,
      id: "lockup",
      label: `${year}`,
    },
    messageSlide("whew", "Whew, what a year", "Now go bask in your glory."),
    {
      art: "rings",
      chapter: 2,
      content: <ShareCards name={name} stats={stats} theme={theme} />,
      duration: STAT_MS,
      id: "share-cards",
      label: "Your share cards",
      share: true,
    },
    {
      art: "arcs",
      chapter: 3,
      content: (
        <Stack>
          <Headline>Play it again</Headline>
          <Body>Come back next December for {year + 1}.</Body>
          <button
            type="button"
            onClick={onReplay}
            className="wrapped-chip wrapped-fade pointer-events-auto rounded-full bg-wrapped-key font-bold text-wrapped-ground"
          >
            Replay
          </button>
        </Stack>
      ),
      duration: TEASER_MS,
      id: "replay",
      label: "Play it again",
    },
  ];
  return slides.filter((slide): slide is Slide => Boolean(slide));
};

/** Shares the page's headline, or copies it where sharing isn't offered. */
export const shareSlide = async (
  slide: Slide,
  year: number
): Promise<"copied" | "shared"> => {
  const text = `${slide.label} · My ${year} TokTracker Wrapped`;
  if (navigator.canShare?.({ text })) {
    await navigator.share({ text });
    return "shared";
  }
  await navigator.clipboard.writeText(text);
  return "copied";
};
