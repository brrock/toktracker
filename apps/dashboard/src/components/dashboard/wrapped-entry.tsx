import type { DashboardSummary } from "@toktracker/shared";
import { ChevronRight, Gift, X } from "lucide-react";
import { useState } from "react";

import { EmptyState } from "@/components/dashboard/primitives";
import { buttonVariants } from "@/components/ui/button";
import { compact } from "@/lib/dashboard";
import { Link } from "@/lib/navigation";
import {
  dismissWrapped,
  isWrappedDismissed,
  isWrappedSeason,
  wrappedYears,
} from "@/lib/wrapped";

/** December's invitation to this year's Wrapped on the overview. */
export const WrappedBanner = () => {
  const now = new Date();
  const year = now.getFullYear();
  const [dismissed, setDismissed] = useState(() => isWrappedDismissed(year));
  if (!isWrappedSeason(now) || dismissed) {
    return null;
  }
  return (
    <div className="surface-card mb-6 flex items-center gap-4 p-4">
      <span className="brand-gradient grid size-10 shrink-0 place-items-center rounded-lg text-primary-foreground shadow-glow">
        <Gift className="size-5" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-heading font-semibold">
          Your {year} Wrapped is here
        </p>
        <p className="text-sm text-muted-foreground">
          Your year in tokens, agents and models, told as a story.
        </p>
      </div>
      <Link to={`/wrapped/${year}`} className={buttonVariants()}>
        Open Wrapped
      </Link>
      <button
        type="button"
        aria-label="Dismiss Wrapped"
        onClick={() => {
          dismissWrapped(year);
          setDismissed(true);
        }}
        className="grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition hover:bg-muted hover:text-foreground"
      >
        <X className="size-4" />
      </button>
    </div>
  );
};

/** Every year's Wrapped, reopenable from settings. */
export const WrappedSettings = ({ data }: { data: DashboardSummary }) => {
  const now = new Date();
  const years = wrappedYears(data.daily, now);
  const tokensByYear = new Map<number, number>();
  for (const point of data.daily) {
    const year = Number(point.date.slice(0, 4));
    tokensByYear.set(year, (tokensByYear.get(year) ?? 0) + point.tokens);
  }
  return (
    <section className="max-w-3xl">
      <h2 className="text-2xl font-semibold tracking-tight">Wrapped</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        A story of your year with coding agents. Each year’s Wrapped opens in
        December and stays here afterwards.
      </p>
      {years.length === 0 ? (
        <div className="mt-8">
          <EmptyState icon={<Gift />}>
            Your first Wrapped opens in December {now.getFullYear()}.
          </EmptyState>
        </div>
      ) : (
        <div className="mt-8 surface-card">
          <ul className="divide-y">
            {years.map((year) => (
              <li key={year}>
                <Link
                  to={`/wrapped/${year}`}
                  className="flex items-center gap-4 p-4 transition hover:bg-muted/60"
                >
                  <Gift className="size-4 text-primary" />
                  <span className="flex-1">
                    <span className="block font-medium">{year} Wrapped</span>
                    <span className="block text-sm text-muted-foreground">
                      {compact(tokensByYear.get(year) ?? 0)} tokens
                    </span>
                  </span>
                  <ChevronRight className="size-4 text-muted-foreground" />
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
};
