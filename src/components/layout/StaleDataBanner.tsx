'use client';

import { useState, useEffect } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { SourcesResponse } from '@/lib/sync/api-types';
import type { SteamPlaytimeHealth } from '@/lib/sync/steam-playtime-state';

const STALE_THRESHOLDS: Record<string, { label: string; hours: number }> = {
  steam_library: { label: 'Library', hours: 48 },
  steam_wishlist: { label: 'Wishlist', hours: 48 },
  itad_prices: { label: 'Prices', hours: 24 },
  hltb: { label: 'HLTB', hours: 336 }, // 14 days
  metadata_refresh: { label: 'Metadata', hours: 26 }, // daily cron at 6am UTC
  backup: { label: 'Backup', hours: 25 }, // daily cron at 4am
};

export function StaleDataBanner() {
  const [staleItems, setStaleItems] = useState<string[]>([]);
  const [playtimeWarning, setPlaytimeWarning] = useState<SteamPlaytimeHealth['warning']>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/health')
      .then(res => res.json())
      .then(data => {
        if (cancelled) return;
        const now = Date.now();
        const stale: string[] = [];
        const lastSyncs = data.checks?.lastSyncs ?? {};

        for (const [source, config] of Object.entries(STALE_THRESHOLDS)) {
          const lastSync = lastSyncs[source];
          if (!lastSync) {
            stale.push(config.label);
            continue;
          }
          const age = now - new Date(lastSync as string).getTime();
          if (age > config.hours * 60 * 60 * 1000) {
            stale.push(config.label);
          }
        }
        setStaleItems(stale);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const response = await fetch('/api/sync/sources');
        if (!response.ok) return;
        const body = await response.json() as { data: SourcesResponse };
        if (!cancelled) setPlaytimeWarning(body.data.sources.find(source => source.source === 'steam_playtime')?.playtime?.warning ?? null);
      } catch {
        // Keep the standing warning across transient read failures.
      }
    };
    void refresh();
    const interval = setInterval(refresh, 60_000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  if (staleItems.length === 0 && !playtimeWarning) return null;

  return (
    <div className="flex items-center gap-2 px-4 py-2 text-xs text-primary bg-primary/10 border-b border-primary/20">
      <AlertTriangle className="h-3.5 w-3.5 flex-shrink-0" />
      <div>
        {staleItems.length > 0 && <span>Stale data: {staleItems.join(', ')} sync{staleItems.length > 1 ? 's are' : ' is'} overdue</span>}
        {playtimeWarning && (
          <p role="status">
            Steam playtime: {playtimeWarning.message}{' '}
            <a className="underline" href="/settings/system">Check Settings → System</a>. {playtimeWarning.nextStep}
          </p>
        )}
      </div>
    </div>
  );
}
