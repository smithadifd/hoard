'use client';

import { useState, useRef } from 'react';
import { DollarSign, Loader2, Check, Pencil, X } from 'lucide-react';

/**
 * PricePaidEditor - Inline editor for what the user paid for an owned game.
 * Optional; recording a price unlocks the realized-$/hr money lens on the
 * Value Received card. Rides PATCH /api/games/:id (already demo-blocked).
 *
 * "Date bought" sits beside the price: optional and editable (gifts and free
 * claims look like purchases too). It is prefilled with the confirmed date, or
 * else the date the library sync detected the purchase; an empty field saves as
 * unknown. Only a saved date becomes the purchase date.
 *
 * The price field is prefilled with the recorded price whenever one is
 * recorded, $0 included, so a save that changes only the date sends the price
 * the user sees. An empty price field means no price: none was recorded, or
 * the user cleared it.
 */
interface PricePaidEditorProps {
  gameId: number;
  pricePaid?: number;
  /** Confirmed purchase date (YYYY-MM-DD). */
  purchasedAt?: string;
  /** Detected purchase date (YYYY-MM-DD) used to prefill the field. */
  purchasedAtSuggested?: string;
}

export function PricePaidEditor({ gameId, pricePaid, purchasedAt, purchasedAtSuggested }: PricePaidEditorProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);

  const hasPrice = pricePaid !== undefined && pricePaid > 0;
  // Any recorded price, $0 included. Drives the edit-field prefill only; the
  // read-only display and the Clear action still key on hasPrice.
  const hasRecordedPrice = typeof pricePaid === 'number';

  const save = async (body: { pricePaid: number | null; purchasedAt?: string | null }) => {
    setSaving(true);
    setSaved(false);
    try {
      const resp = await fetch(`/api/games/${gameId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (resp.ok) {
        setSaved(true);
        setTimeout(() => window.location.reload(), 700);
      }
    } catch {
      // Silent fail
    } finally {
      setSaving(false);
    }
  };

  const handleSave = () => {
    const raw = inputRef.current?.value;
    const value = raw ? parseFloat(raw) : null;
    if (value !== null && (Number.isNaN(value) || value < 0)) return;
    // Empty date field = unknown.
    const date = dateRef.current?.value || null;
    save({ pricePaid: value, purchasedAt: date });
  };

  if (!isEditing) {
    return (
      <div className="rounded-xl bg-card p-4 space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <DollarSign className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm font-medium">What you paid</span>
          </div>
          <button
            onClick={() => setIsEditing(true)}
            className="p-1 rounded text-muted-foreground hover:text-foreground transition-colors"
            title="Edit what you paid"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        </div>
        {hasPrice ? (
          <div className="text-sm">
            <span className="font-medium">${pricePaid!.toFixed(2)}</span>
            <span className="text-muted-foreground"> paid</span>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">Optional — unlocks realized $/hr. Assumed USD.</p>
        )}
        {purchasedAt && (
          <p className="text-xs text-muted-foreground">Bought {purchasedAt}</p>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-xl bg-card p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <DollarSign className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm font-medium">What you paid</span>
        </div>
        <button
          aria-label="Cancel"
          onClick={() => setIsEditing(false)}
          className="p-1 rounded text-muted-foreground hover:text-foreground transition-colors"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex items-center gap-2">
        <span className="text-sm text-muted-foreground">$</span>
        <input
          ref={inputRef}
          type="number"
          step="0.01"
          min="0"
          max="100000"
          aria-label="Price paid in dollars"
          defaultValue={hasRecordedPrice ? pricePaid : ''}
          placeholder="0.00"
          className="flex-1 px-2 py-1.5 rounded-md bg-background border border-input text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        />
      </div>
      <label className="flex items-center gap-2 text-sm text-muted-foreground">
        Date bought
        <input
          ref={dateRef}
          type="date"
          aria-label="Date bought"
          defaultValue={purchasedAt ?? purchasedAtSuggested ?? ''}
          className="flex-1 px-2 py-1.5 rounded-md bg-background border border-input text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        />
      </label>
      <p className="text-xs text-muted-foreground">Optional — unlocks realized $/hr. Assumed USD. Leave the date empty if you don&apos;t know it.</p>

      <div className="flex items-center gap-2">
        <button
          onClick={handleSave}
          disabled={saving}
          className="flex-1 flex items-center justify-center gap-1 py-2 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 min-h-[44px]"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : saved ? <Check className="h-4 w-4" /> : null}
          {saved ? 'Saved!' : 'Save'}
        </button>
        {hasPrice && (
          <button
            onClick={() => save({ pricePaid: null })}
            disabled={saving}
            className="flex items-center justify-center px-3 py-2 rounded-md bg-secondary text-sm text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-50 min-h-[44px]"
            title="Clear what you paid"
          >
            Clear
          </button>
        )}
      </div>
    </div>
  );
}
