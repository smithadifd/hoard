'use client';

import { useState, useRef, useSyncExternalStore } from 'react';
import { Eye, EyeOff, Star, Loader2, Bell, BellOff, BellRing, Check, Ban, ListMinus, ListPlus } from 'lucide-react';
import { useApiMutation } from '@/hooks/useApiMutation';
import { ExternalAppLink } from '@/components/layout/ExternalAppLink';
import { InterestButtons } from './PurchaseMarks';
import { PurchaseAlerts, PurchaseDetail, type PurchaseSlots } from './PurchaseDetail';

interface GameUserControlsProps {
  gameId: number;
  steamAppId: number;
  isWishlisted: boolean;
  interest: number;
  isWatchlisted: boolean;
  isIgnored: boolean;
  autoAlertDisabled: boolean;
  notes?: string;
  priceThreshold?: number;
  notifyOnAllTimeLow?: boolean;
  notifyOnThreshold?: boolean;
  currentPrice?: number;
  lastNotifiedAt?: string;
  purchase?: PurchaseSlots;
  explicitInterest?: number;
  alertActive?: boolean;
}

/** Tailwind's `lg`, from which the purchase page has two columns. */
const TWO_COLUMNS = '(min-width: 1024px)';

/** True on the server, which cannot know. */
function useTwoColumns(): boolean {
  return useSyncExternalStore(
    (onStoreChange) => {
      const query = window.matchMedia?.(TWO_COLUMNS);
      query?.addEventListener('change', onStoreChange);
      return () => query?.removeEventListener('change', onStoreChange);
    },
    () => window.matchMedia?.(TWO_COLUMNS).matches ?? true,
    () => true,
  );
}

export function GameUserControls({
  gameId,
  steamAppId,
  isWishlisted: initialWishlisted,
  interest: initialInterest,
  isWatchlisted: initialWatchlisted,
  isIgnored: initialIgnored,
  autoAlertDisabled: initialAutoAlertDisabled,
  notes: initialNotes,
  priceThreshold: initialThreshold,
  notifyOnAllTimeLow: initialAtl = true,
  notifyOnThreshold: initialThresholdNotify = true,
  currentPrice,
  lastNotifiedAt,
  purchase,
  explicitInterest,
  alertActive,
}: GameUserControlsProps) {
  const [isWishlisted, setIsWishlisted] = useState(initialWishlisted);
  const [showSteamHint, setShowSteamHint] = useState(false);
  const [interest, setInterest] = useState(purchase ? explicitInterest : initialInterest);
  const [active, setActive] = useState(alertActive === true);
  const [savedThreshold, setSavedThreshold] = useState(initialThreshold);
  const [isWatchlisted, setIsWatchlisted] = useState(initialWatchlisted);
  const [isIgnored, setIsIgnored] = useState(initialIgnored);
  const [autoAlertDisabled, setAutoAlertDisabled] = useState(initialAutoAlertDisabled);
  const [notes, setNotes] = useState(initialNotes || '');
  const [notifyAtl, setNotifyAtl] = useState(initialAtl);
  const [notifyThreshold, setNotifyThreshold] = useState(initialThresholdNotify);
  const [thresholdSaved, setThresholdSaved] = useState(false);
  const thresholdRef = useRef<HTMLInputElement>(null);
  const twoColumns = useTwoColumns();

  const gameMutation = useApiMutation<Record<string, unknown>>(
    () => `/api/games/${gameId}`,
    { method: 'PATCH' }
  );

  const alertMutation = useApiMutation<Record<string, unknown>>(
    '/api/alerts',
    { method: 'POST' }
  );

  const saving = gameMutation.isPending || alertMutation.isPending;

  const save = (updates: Record<string, unknown>) => gameMutation.mutate(updates);

  const saveAlert = (updates: Record<string, unknown>) =>
    alertMutation.mutate({ gameId, ...updates });

  const removeFromWishlist = () => {
    setIsWishlisted(false);
    setShowSteamHint(true);
    save({ isWishlisted: false }).then(result => {
      if (purchase && result !== undefined) setIsWatchlisted(false);
    });
    setTimeout(() => setShowSteamHint(false), 8000);
  };

  const addToWishlist = () => {
    setIsWishlisted(true);
    setShowSteamHint(false);
    save({ isWishlisted: true });
  };

  const handleInterestChange = (value: number) => {
    if (!purchase) setInterest(value);
    save({ personalInterest: value }).then(result => {
      if (purchase && result !== undefined) setInterest(value);
    });
  };

  const toggleWatchlist = () => {
    const newValue = !isWatchlisted;
    if (!purchase) setIsWatchlisted(newValue);
    save({ isWatchlisted: newValue }).then(result => {
      if (purchase && result !== undefined) {
        setIsWatchlisted(newValue);
        setActive(newValue);
      }
    });
  };

  const toggleIgnored = () => {
    const newValue = !isIgnored;
    setIsIgnored(newValue);
    save({ isIgnored: newValue });
  };

  const toggleAutoAlert = () => {
    const newValue = !autoAlertDisabled;
    setAutoAlertDisabled(newValue);
    save({ autoAlertDisabled: newValue });
  };

  const handleNotesBlur = () => {
    if (notes !== (initialNotes || '')) {
      save({ notes });
    }
  };

  const handleThresholdSave = () => {
    const value = thresholdRef.current?.value;
    const numValue = value ? parseFloat(value) : undefined;
    if (numValue === undefined || isNaN(numValue)) return;
    setThresholdSaved(false);
    if (purchase && !thresholdRef.current?.validity.valid) return;
    save({ priceThreshold: numValue }).then(result => {
      if (purchase) {
        if (result === undefined) return;
        setSavedThreshold(numValue);
        setActive(true);
        if (thresholdRef.current) thresholdRef.current.value = numValue.toFixed(2);
      }
      setThresholdSaved(true);
      setTimeout(() => setThresholdSaved(false), 2000);
    });
  };

  const handleAtlToggle = () => {
    const newValue = !notifyAtl;
    if (!purchase) setNotifyAtl(newValue);
    saveAlert({ notifyOnAllTimeLow: newValue }).then(result => {
      if (purchase && result !== undefined) {
        setNotifyAtl(newValue);
        setActive(true);
      }
    });
  };

  const handleThresholdNotifyToggle = () => {
    const newValue = !notifyThreshold;
    if (!purchase) setNotifyThreshold(newValue);
    saveAlert({ notifyOnThreshold: newValue }).then(result => {
      if (purchase && result !== undefined) {
        setNotifyThreshold(newValue);
        setActive(true);
      }
    });
  };

  const wishlist = (
      <div className="space-y-1">
        {isWishlisted ? (
          <button
            onClick={removeFromWishlist}
            className="w-full flex items-center justify-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-colors bg-secondary text-secondary-foreground hover:bg-destructive/10 hover:text-destructive"
          >
            <ListMinus className="h-4 w-4" />
            Remove from Wishlist
          </button>
        ) : (
          <button
            onClick={addToWishlist}
            className="w-full flex items-center justify-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-colors bg-secondary text-secondary-foreground hover:bg-primary/10 hover:text-primary"
          >
            <ListPlus className="h-4 w-4" />
            Add to Wishlist
          </button>
        )}
        {showSteamHint && (
          <p className="text-xs text-muted-foreground text-center">
            Removed.{' '}
            <ExternalAppLink
              href={`https://store.steampowered.com/app/${steamAppId}/`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              Remove from Steam too
            </ExternalAppLink>
          </p>
        )}
      </div>
  );
  const watch = (
      <button
        onClick={toggleWatchlist}
        className={`w-full flex items-center justify-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-colors ${
          isWatchlisted && !purchase
            ? 'bg-primary text-primary-foreground hover:bg-primary/90'
            : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'
        }`}
      >
        {isWatchlisted ? (
          <>
            <EyeOff className="h-4 w-4" />
            Remove from Watchlist
          </>
        ) : (
          <>
            <Eye className="h-4 w-4" />
            Add to Watchlist
          </>
        )}
      </button>
  );
  const ignore = (
      <button
        onClick={toggleIgnored}
        className={`w-full flex items-center justify-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-colors ${
          isIgnored
            ? 'bg-destructive/10 text-destructive hover:bg-destructive/20'
            : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'
        }`}
      >
        <Ban className="h-4 w-4" />
        {isIgnored ? 'Excluded from Backlog' : 'Exclude from Backlog'}
      </button>
  );
  const automatic = <>
      {isWishlisted && (
        <button
          onClick={toggleAutoAlert}
          className={`w-full flex items-center justify-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-colors ${
            autoAlertDisabled
              ? 'bg-secondary text-secondary-foreground hover:bg-secondary/80'
              : 'bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20'
          }`}
        >
          <BellRing className="h-4 w-4" />
          {autoAlertDisabled ? 'Auto Deal Alerts Disabled' : 'Auto Deal Alerts Enabled'}
        </button>
      )}
  </>;
  const automaticSwitch = isWishlisted && (
    <button type="button" role="switch" aria-checked={!autoAlertDisabled} onClick={toggleAutoAlert}
      className="group flex min-h-11 w-full items-center justify-between gap-3 rounded-md text-left text-sm focus-visible:ring-2 ring-ring">
      Auto deal alerts
      <span aria-hidden className="flex h-6 w-10 shrink-0 items-center rounded-full bg-surface-highest p-1 transition-colors group-aria-checked:bg-price-low">
        <span className="size-4 rounded-full bg-foreground transition-transform group-aria-checked:translate-x-4" />
      </span>
    </button>
  );
  const switches = <>
          <div className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer min-h-[44px]">
              <input
                type="checkbox"
                checked={notifyAtl}
                onChange={handleAtlToggle}
                className="rounded border-input"
              />
              <span className="text-sm text-muted-foreground">Alert at all-time low</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer min-h-[44px]">
              <input
                type="checkbox"
                checked={notifyThreshold}
                onChange={handleThresholdNotifyToggle}
                className="rounded border-input"
              />
              <span className="text-sm text-muted-foreground">Alert at price threshold</span>
            </label>
          </div>

          {/* Last Notified */}
          {lastNotifiedAt && (
            <p className="text-xs text-muted-foreground flex items-center gap-1">
              <BellOff className="h-3 w-3" />
              Last notified: {new Date(lastNotifiedAt).toLocaleDateString('en-US', {
                month: 'short',
                day: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
              })}
            </p>
          )}
  </>;
  const notesBox = (
      <div className="space-y-1">
        <label className="text-sm font-medium">Notes</label>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          onBlur={handleNotesBlur}
          placeholder="Add personal notes..."
          rows={3}
          className="w-full px-3 py-2 rounded-md bg-background border border-input text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring resize-none"
        />
      </div>
  );

  if (purchase) {
    return <PurchaseDetail {...purchase} stacked={!twoColumns}
      interest={<InterestButtons rating={interest} saving={saving} onChange={handleInterestChange} />}
      threshold={isWatchlisted && active && notifyThreshold ? savedThreshold : undefined}
      alerts={<PurchaseAlerts watched={isWatchlisted} threshold={savedThreshold} input={thresholdRef}
        saving={saving} saved={thresholdSaved} save={handleThresholdSave} edit={() => setThresholdSaved(false)}
        watch={watch} automatic={automaticSwitch} switches={switches} />}
      sidebar={<>{wishlist}{ignore}{notesBox}</>} />;
  }

  return (
    <div className="space-y-4">
      {/* Interest Rating */}
      <div className="rounded-xl bg-card p-4 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium">Interest</span>
          {saving && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
        </div>
        <div className="flex gap-1">
          {[1, 2, 3, 4, 5].map((value) => (
            <button
              key={value}
              aria-label={`Set interest to ${value} of 5`}
              onClick={() => handleInterestChange(value)}
              className={`p-2 transition-colors min-w-[44px] min-h-[44px] flex items-center justify-center ${
                interest != null && value <= interest ? 'text-yellow-500' : 'text-muted-foreground/30'
              } hover:text-yellow-400`}
            >
              <Star className="h-6 w-6 fill-current" />
            </button>
          ))}
        </div>
      </div>

      {wishlist}

      {watch}

      {ignore}

      {automatic}

      {/* Alert Controls (shown when watchlisted) */}
      {isWatchlisted && (
        <div className="rounded-xl bg-card p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm font-medium">Price Alerts</span>
          </div>

          {/* Price Threshold */}
          <div className="space-y-1">
            <label htmlFor="price-threshold" className="text-xs text-muted-foreground">
              Notify when price drops below
            </label>
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <div className="flex items-center gap-2 flex-1">
                <span className="text-sm text-muted-foreground">$</span>
                <input
                  id="price-threshold"
                  ref={thresholdRef}
                  type="number"
                  step="0.01"
                  min="0"
                  defaultValue={initialThreshold ?? ''}
                  placeholder="e.g. 9.99"
                  className="flex-1 px-2 py-2.5 rounded-md bg-background border border-input text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={handleThresholdSave}
                  disabled={saving}
                  className="px-3 py-2.5 rounded-md bg-primary text-primary-foreground text-xs font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 min-h-[44px]"
                >
                  Save
                </button>
                {thresholdSaved && (
                  <Check className="h-4 w-4 text-deal-great" />
                )}
              </div>
            </div>
            {currentPrice !== undefined && (
              <p className="text-xs text-muted-foreground">
                Current price: ${currentPrice.toFixed(2)}
              </p>
            )}
          </div>

          {switches}
        </div>
      )}

      {notesBox}
    </div>
  );
}
