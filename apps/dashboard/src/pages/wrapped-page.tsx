import "@/wrapped-fonts.css";
import type { DashboardSummary } from "@toktracker/shared";
import { ArrowDown, Check, ChevronLeft, Palette } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";

import {
  buildSlides,
  messageSlide,
  shareSlide,
} from "@/components/dashboard/wrapped-slides";
import type { Slide } from "@/components/dashboard/wrapped-slides";
import { useAppearance } from "@/components/theme-provider";
import { apiFetch } from "@/lib/api";
import { dashboardSummarySchema } from "@/lib/schemas";
import { cn } from "@/lib/utils";
import {
  WRAPPED_THEMES,
  initialWrappedTheme,
  isWrappedSeason,
  saveWrappedTheme,
  wrappedStats,
} from "@/lib/wrapped";
import type { WrappedTheme } from "@/lib/wrapped";

const YEAR_PATTERN = /^\d{4}$/u;

type LoadState =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; summary: DashboardSummary };

const fetchYearSummary = async (
  year: number,
  signal: AbortSignal
): Promise<DashboardSummary> => {
  const parameters = new URLSearchParams({
    date: `${year}-01-01`,
    includeAllDevices: "true",
    range: "year",
  });
  const response = await apiFetch(`/api/v1/summary?${parameters}`, { signal });
  if (!response.ok) {
    throw new Error("Wrapped summary request failed");
  }
  return dashboardSummarySchema.parse(await response.json());
};

const useYearSummary = (year: number, enabled: boolean): LoadState => {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const controller = new AbortController();
    setState({ status: "loading" });
    const load = async (): Promise<void> => {
      try {
        const summary = await fetchYearSummary(year, controller.signal);
        setState({ status: "ready", summary });
      } catch {
        if (!controller.signal.aborted) {
          setState({ status: "failed" });
        }
      }
    };
    load();
    return () => controller.abort();
  }, [enabled, year]);
  return state;
};

const ControlButton = ({
  children,
  label,
  onClick,
}: {
  children: ReactNode;
  label: string;
  onClick: () => void;
}) => (
  <button
    type="button"
    aria-label={label}
    onClick={onClick}
    className="wrapped-control grid place-items-center rounded-full bg-wrapped-control text-wrapped-chrome transition hover:opacity-80 [&>svg]:size-1/2"
  >
    {children}
  </button>
);

const TokTrackerMark = () => (
  <span className="wrapped-control grid place-items-center rounded-full bg-wrapped-chrome text-wrapped-on-chrome">
    <svg viewBox="0 0 24 24" aria-hidden="true" className="size-1/2">
      <rect x="3" y="12" width="4.2" height="9" rx="2.1" fill="currentColor" />
      <rect
        x="9.9"
        y="7.5"
        width="4.2"
        height="13.5"
        rx="2.1"
        fill="currentColor"
      />
      <rect
        x="16.8"
        y="3"
        width="4.2"
        height="18"
        rx="2.1"
        fill="currentColor"
      />
    </svg>
  </span>
);

/** Where the sound button sits in the original: here, the theme picker. */
const ThemeMenu = ({
  onPick,
  theme,
}: {
  onPick: (theme: WrappedTheme) => void;
  theme: WrappedTheme;
}) => {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <ControlButton label="Wrapped theme" onClick={() => setOpen(!open)}>
        <Palette />
      </ControlButton>
      {open && (
        <>
          <button
            type="button"
            aria-label="Close theme menu"
            tabIndex={-1}
            onClick={() => setOpen(false)}
            className="fixed inset-0 cursor-default"
          />
          <div
            aria-label="Wrapped theme"
            className="absolute top-full right-0 z-10 mt-2 w-40 rounded-xl bg-wrapped-chrome p-1 text-wrapped-on-chrome shadow-lg"
          >
            {WRAPPED_THEMES.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={theme === option.value}
                onClick={() => {
                  onPick(option.value);
                  setOpen(false);
                }}
                className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm font-semibold transition hover:bg-wrapped-on-chrome/10"
              >
                {option.label}
                {theme === option.value && <Check className="size-4" />}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
};

/** Timer, then Next and Share once the page has been read. */
const StoryFooter = ({
  hasNext,
  onFinish,
  onNext,
  read,
  slide,
  theme,
  year,
}: {
  hasNext: boolean;
  onFinish: () => void;
  onNext: () => void;
  read: boolean;
  slide: Slide;
  theme: WrappedTheme;
  year: number;
}) => {
  const [copied, setCopied] = useState(false);
  const share = async (): Promise<void> => {
    try {
      setCopied((await shareSlide(slide, year)) === "copied");
    } catch {
      // Cancelled by the viewer, or the clipboard was refused.
    }
  };
  if (!read) {
    return (
      <div
        key={`${slide.id}-${theme}`}
        className="mb-2 h-1 w-full overflow-hidden rounded-full bg-wrapped-track"
      >
        <div
          className="wrapped-timer h-full rounded-full bg-wrapped-chrome"
          style={{ "--slide-duration": `${slide.duration}ms` }}
          onAnimationEnd={onFinish}
        />
      </div>
    );
  }
  return (
    <div className="wrapped-fade relative flex w-full items-end justify-center">
      {hasNext && (
        <div className="absolute bottom-0 left-0 flex flex-col items-center gap-1">
          <span className="wrapped-caption text-wrapped-chrome">Next</span>
          <ControlButton label="Next page" onClick={onNext}>
            <ArrowDown />
          </ControlButton>
        </div>
      )}
      {slide.share && (
        <button
          type="button"
          onClick={share}
          className="wrapped-chip rounded-full bg-wrapped-chrome font-bold text-wrapped-on-chrome transition hover:opacity-90"
        >
          {copied ? "Copied" : "Share this story"}
        </button>
      )}
    </div>
  );
};

const lockedSlides = (open: boolean, failed: boolean): Slide[] | undefined => {
  if (!open) {
    return [
      messageSlide(
        "locked",
        "Not yet",
        "Each year’s Wrapped opens in December."
      ),
    ];
  }
  if (failed) {
    return [
      messageSlide(
        "failed",
        "Couldn’t unwrap this year",
        "TokTracker couldn’t load it. Try again in a moment."
      ),
    ];
  }
  return undefined;
};

const isWrappedOpen = (yearParam: string, now: Date): boolean => {
  const year = Number(yearParam);
  return (
    YEAR_PATTERN.test(yearParam) &&
    (year < now.getFullYear() ||
      (year === now.getFullYear() && isWrappedSeason(now)))
  );
};

/** Arrow keys page through the story; Escape closes it. */
const useStoryKeys = (
  goNext: () => void,
  goPrevious: () => void,
  close: () => void
): void => {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        goNext();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        goPrevious();
      } else if (event.key === "Escape") {
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [close, goNext, goPrevious]);
};

export const WrappedPage = ({
  allDaily,
}: {
  allDaily: DashboardSummary["daily"];
}) => {
  const { year: yearParam = "" } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { appearance } = useAppearance();
  const year = Number(yearParam);
  const open = isWrappedOpen(yearParam, new Date());
  const state = useYearSummary(year, open);
  const stats = useMemo(
    () =>
      state.status === "ready" ? wrappedStats(state.summary, year) : undefined,
    [state, year]
  );
  const [chosenTheme, setChosenTheme] = useState<WrappedTheme>();
  const theme = chosenTheme ?? initialWrappedTheme(stats?.agents[0]?.name);
  // The page index belongs to one year; another year starts from the top.
  const [cursor, setCursor] = useState({ index: 0, year });
  const [pushDown, setPushDown] = useState(false);
  const [readIndex, setReadIndex] = useState<number>();

  const slides = useMemo(
    (): Slide[] =>
      lockedSlides(open, state.status === "failed") ??
      (stats
        ? buildSlides({
            allDaily,
            name: appearance.displayName.trim(),
            onReplay: () => {
              setPushDown(true);
              setCursor({ index: 0, year: stats.year });
            },
            stats,
            theme,
          })
        : []),
    [allDaily, appearance.displayName, open, state.status, stats, theme]
  );

  const last = Math.max(slides.length - 1, 0);
  const current = Math.min(cursor.year === year ? cursor.index : 0, last);
  const slide = slides[current];
  const goTo = useCallback(
    (target: number) => {
      setPushDown(target < current);
      setCursor({ index: target, year });
    },
    [current, year]
  );
  const goNext = useCallback(
    () => goTo(Math.min(current + 1, last)),
    [current, goTo, last]
  );
  const goPrevious = useCallback(
    () => goTo(Math.max(current - 1, 0)),
    [current, goTo]
  );
  const close = useCallback(() => {
    // A direct visit has no dashboard page to go back to.
    if (location.key === "default") {
      navigate("/");
    } else {
      navigate(-1);
    }
  }, [location.key, navigate]);
  // The timer is the page's reading time: teasers then move on, other pages
  // hand over to the Next and Share controls.
  const finishReading = (): void => {
    if (slide?.autoAdvance && current < last) {
      goNext();
      return;
    }
    setReadIndex(current);
  };

  useStoryKeys(goNext, goPrevious, close);

  useEffect(() => {
    const { title } = document;
    document.title = `${yearParam} Wrapped | TokTracker`;
    return () => {
      document.title = title;
    };
  }, [yearParam]);

  const pickTheme = (value: WrappedTheme): void => {
    setChosenTheme(value);
    saveWrappedTheme(value);
  };
  const frameAttributes = {
    "data-art": slide?.art ?? "arcs",
    "data-key": slide?.chapter ?? 1,
    "data-wrapped-theme": theme,
  };

  return (
    <dialog
      open
      aria-modal="true"
      aria-label={`${yearParam} Wrapped`}
      className="fixed inset-0 z-50 m-0 grid size-full max-h-none max-w-none place-items-center border-0 bg-wrapped-ground p-0"
      {...frameAttributes}
    >
      <section
        aria-roledescription="carousel"
        aria-label="Wrapped story"
        className="wrapped-frame relative overflow-hidden shadow-2xl ring-1 ring-wrapped-rule"
        {...frameAttributes}
      >
        <div aria-hidden="true" className="wrapped-art absolute inset-0" />
        {theme === "spotify" && (
          <div aria-hidden="true" className="wrapped-grain absolute inset-0" />
        )}

        {slides.length > 1 && (
          <>
            <button
              type="button"
              aria-label="Previous page"
              tabIndex={-1}
              onClick={goPrevious}
              className="absolute inset-y-20 left-0 w-1/3"
            />
            <button
              type="button"
              aria-label="Next page"
              tabIndex={-1}
              onClick={goNext}
              className="absolute inset-y-20 right-0 w-2/3"
            />
          </>
        )}

        {/* Taps fall through to the zones above, except on the page's own
            controls, which opt back in with pointer-events-auto. */}
        <div
          aria-live="polite"
          aria-roledescription="slide"
          aria-label={`${current + 1} of ${slides.length}: ${slide?.label ?? ""}`}
          key={`${slide?.id}-${theme}`}
          className={cn(
            "pointer-events-none relative h-full",
            pushDown ? "wrapped-push-down" : "wrapped-push-up"
          )}
        >
          {slide?.content ?? (
            <div className="wrapped-stack">
              <p
                aria-label={`Unwrapping ${yearParam}`}
                className="wrapped-display wrapped-year animate-pulse text-wrapped-chrome"
              >
                •••
              </p>
            </div>
          )}
        </div>

        <header className="absolute inset-x-0 top-0 flex items-center justify-between p-4">
          <ControlButton label="Close Wrapped" onClick={close}>
            <ChevronLeft />
          </ControlButton>
          <TokTrackerMark />
          <ThemeMenu onPick={pickTheme} theme={theme} />
        </header>

        <footer className="absolute inset-x-0 bottom-0 flex h-24 items-end px-6 pb-6">
          {slide && (
            <StoryFooter
              key={`${current}-${theme}`}
              hasNext={current < last}
              onFinish={finishReading}
              onNext={goNext}
              read={readIndex === current}
              slide={slide}
              theme={theme}
              year={year}
            />
          )}
        </footer>
      </section>
    </dialog>
  );
};
