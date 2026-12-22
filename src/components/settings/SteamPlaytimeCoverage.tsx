import type { SteamPlaytimeHealth } from '@/lib/sync/steam-playtime-state';

const STATE_LABELS: Record<SteamPlaytimeHealth['state'], string> = {
  active: 'Active',
  stale: 'Sampling stalled',
  recovering: 'Recovering — some games still need samples',
  no_eligible_work: 'No sampling work due',
  insufficient_reviews: 'Insufficient reviews — retrying normally',
  failure: 'Fetch or malformed-response failure',
  unknown: 'Sample history unknown',
};

export function SteamPlaytimeCoverage({ health }: { health: SteamPlaytimeHealth }) {
  return (
    <div className="space-y-2 text-xs mb-3">
      <p className="font-medium">{STATE_LABELS[health.state]}</p>
      <p className="text-muted-foreground">Last real sample: {health.lastSampleAt ? new Date(health.lastSampleAt).toLocaleString() : 'unknown'}</p>
      <dl className="space-y-2">
        {health.collections.map(collection => (
          <div key={collection.collection}>
            <dt className="font-medium">{collection.collection}: {collection.covered}/{collection.eligible} covered</dt>
            <dd className="text-muted-foreground">
              {collection.pending} pending · {collection.smallSamples} small samples · {collection.fetchFailures} fetch failures
              {collection.collection === 'Wishlist' && <> · {collection.due} due · {collection.zeroYield} repeatedly empty</>}
            </dd>
          </div>
        ))}
      </dl>
      <p className="text-muted-foreground">Automatic sampling: wishlist first, then owned games. Pending has no usable cached sample; small samples and failures may overlap.</p>
      {health.warning && <p role="status" className="text-amber-500">{health.warning.message} {health.warning.nextStep}</p>}
    </div>
  );
}
