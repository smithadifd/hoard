'use client';

import * as DialogPrimitive from '@radix-ui/react-dialog';
import Link from 'next/link';
import { ExternalLink, X } from 'lucide-react';
import { LOW_DIGEST_GROUPS, LOW_DIGEST_GROUP_HEADINGS } from '@/lib/scoring/recurrenceText';
import type { DealDigest, DealDigestGame } from './parseDigestGames';
import { ExternalAppLink } from '@/components/layout/ExternalAppLink';

interface DealDigestModalProps {
  /** Non-null opens the modal; null keeps it closed. */
  digest: DealDigest | null;
  onClose: () => void;
}

/** Group a digest for display: new lows, repeats, then too-short history. Ungrouped digests stay flat. */
function sections(games: DealDigestGame[]): Array<{ heading: string | null; games: DealDigestGame[] }> {
  if (!games.some((g) => g.group)) return [{ heading: null, games }];
  return LOW_DIGEST_GROUPS.map((group) => ({
    heading: LOW_DIGEST_GROUP_HEADINGS[group],
    games: games.filter((g) => (g.group ?? 'too-short') === group),
  })).filter((s) => s.games.length > 0);
}

export function DealDigestModal({ digest, onClose }: DealDigestModalProps) {
  const games = digest?.games ?? [];
  const open = digest !== null && games.length > 0;

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-black/60 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[80vh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-white/[0.08] bg-card shadow-xl shadow-black/40 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 duration-200">
          <div className="flex items-start justify-between border-b border-white/[0.06] px-5 pt-5 pb-4">
            <div>
              <DialogPrimitive.Title className="text-base font-semibold text-foreground">
                {digest?.title ?? ''}
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-0.5 text-xs text-muted-foreground">
                {games.length} game{games.length === 1 ? '' : 's'}
              </DialogPrimitive.Description>
            </div>
            <DialogPrimitive.Close
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-white/[0.06] hover:text-foreground"
              aria-label="Close"
            >
              <X className="h-4 w-4" />
            </DialogPrimitive.Close>
          </div>

          <div className="flex-1 overflow-y-auto px-2 py-2">
            {sections(games).map((section) => (
              <section key={section.heading ?? 'all'}>
                {section.heading && (
                  <h3 className="px-3 pt-2 pb-1 text-[10px] font-label font-semibold uppercase tracking-widest text-muted-foreground">
                    {section.heading}
                  </h3>
                )}
                <ul>
                  {section.games.map((g) => (
                    <li key={g.gameId} className="border-b border-white/[0.04] last:border-b-0">
                      <div className="flex items-center gap-3 px-3 py-2.5">
                        <Link
                          href={`/games/${g.gameId}`}
                          onClick={onClose}
                          className="min-w-0 flex-1 hover:text-primary transition-colors"
                        >
                          <p className="truncate text-sm font-medium leading-tight">{g.title}</p>
                          {g.store && (
                            <p className="mt-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                              {g.store}
                            </p>
                          )}
                          {g.detail && (
                            <p className="mt-0.5 text-[11px] font-label text-muted-foreground">{g.detail}</p>
                          )}
                        </Link>
                        <div className="flex shrink-0 items-center gap-2">
                          <div className="text-right">
                            <span className="text-sm font-label font-bold tabular-nums text-deal-great">
                              {g.currentPrice === 0 ? 'Free' : `$${g.currentPrice.toFixed(2)}`}
                            </span>
                            {g.discountPercent > 0 && (
                              <span className="ml-1 text-[10px] font-label font-bold text-deal-good">
                                -{g.discountPercent}%
                              </span>
                            )}
                          </div>
                          {g.storeUrl && (
                            <ExternalAppLink
                              href={g.storeUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="rounded p-1 text-muted-foreground transition-colors hover:bg-white/[0.06] hover:text-foreground"
                              aria-label={`Open ${g.title} on ${g.store}`}
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                            </ExternalAppLink>
                          )}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
