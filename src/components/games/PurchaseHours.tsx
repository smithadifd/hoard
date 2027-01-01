import type { PlaytimePreference } from '@/lib/playtimeSource';
import type { PurchaseBasis } from '@/lib/scoring/engine';
import { duration, usd, type Hours } from '../prices/purchaseDisplay';
import { HoursBar } from '../prices/PurchaseOffer';

interface Props {
  hours: Hours;
  preference: PlaytimePreference;
  basis: PurchaseBasis;
  saving: boolean;
  storyBlocked: boolean;
  steamAvailable: boolean;
  select: (source: PlaytimePreference) => void;
}

const choices = { auto: 'Automatic', hltb: 'Main story', steam_reviews: 'Steam reviewers’ median' };

export function PurchaseHours({ hours, preference, basis, saving, storyBlocked, steamAvailable, select }: Props) {
  const { goal, hltb, steam_reviews: median } = hours;
  const maximum = Math.max(goal?.hours ?? 0, hltb?.hours ?? 0, median?.hours ?? 0);
  const active = basis.source && hours[basis.source] ? basis.source : null;
  return <section className="rounded-xl bg-card p-4 space-y-3 tabular-nums">
    <div className="flex flex-wrap justify-between gap-1">
      <h2 className="font-headline font-bold">Hours</h2>
      {hours.price && <span className="text-sm text-muted-foreground">{hours.price}</span>}
    </div>
    <div role="group" aria-label="Choose the estimate for cost per hour" className="space-y-2">
      {(['auto', 'hltb', 'steam_reviews'] as const).map(source => {
        const row = source === 'auto' ? null : hours[source];
        const selected = source === preference;
        const name = choices[source];
        return <div key={source}>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <button type="button" aria-label={name} aria-pressed={selected} onClick={() => select(source)}
              disabled={saving || (source === 'hltb' && storyBlocked) || (source === 'steam_reviews' && !steamAvailable)}
              className="min-h-11 rounded-lg px-2 text-left hover:bg-accent focus-visible:ring-2 ring-ring aria-pressed:bg-accent disabled:text-muted-foreground">
              {name}{source !== 'auto' && !row && ' · Not available'}
            </button>
            {selected && <span className="text-xs text-primary">Selected</span>}
            {source === active && <span className="text-xs font-bold">In use</span>}
            {row && <span className="ml-auto font-label">{duration(row.hours)}</span>}
            {row?.cost != null && <span className="min-w-16 text-right font-label">{usd(row.cost, true)}/h</span>}
          </div>
          {row && <HoursBar hours={row.hours} maximum={maximum} goal={goal?.hours} active={source === active} />}
        </div>;
      })}
    </div>
    {!active && <p>No playtime estimate</p>}
    {goal && <p className="text-primary">{duration(goal.hours)} of play to reach your {goal.rate} target</p>}
    {hours.invalidTarget && <p>No hourly target</p>}
  </section>;
}
