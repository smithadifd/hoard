'use client';

import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Clock, Loader2 } from 'lucide-react';
import type { FormEvent } from 'react';

interface HltbEditorProps {
  gameId: number;
  hltbMain?: number;
  hltbMainExtra?: number;
  hltbCompletionist?: number;
  hltbManual?: boolean;
  onSaved?: () => void;
  compact?: boolean;
}

export function HltbEditor({
  gameId, hltbMain, hltbMainExtra, hltbCompletionist, hltbManual, onSaved, compact,
}: HltbEditorProps) {
  const router = useRouter();
  const id = useId();
  const [isEditing, setIsEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasData = hltbMain !== undefined || hltbMainExtra !== undefined || hltbCompletionist !== undefined;
  const isExcluded = hltbManual === true && !hasData;

  const save = async (data: Record<string, number | boolean | null>) => {
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(`/api/games/${gameId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        setError(body.error ?? 'Could not save story times.');
        return;
      }
      setIsEditing(false);
      router.refresh();
      onSaved?.();
    } catch {
      setError('Could not save story times.');
    } finally {
      setSaving(false);
    }
  };

  const handleSave = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void save({
      hltbMain: form.get('hltbMain') === '' ? null : Number(form.get('hltbMain')),
      hltbMainExtra: form.get('hltbMainExtra') === '' ? null : Number(form.get('hltbMainExtra')),
      hltbCompletionist: form.get('hltbCompletionist') === '' ? null : Number(form.get('hltbCompletionist')),
    });
  };

  return (
    <section className={`rounded-xl bg-card space-y-3 ${compact ? 'p-2' : 'p-4'}`}>
      <h2 className="flex items-center gap-2 text-sm font-medium">
        <Clock className="h-4 w-4 text-muted-foreground" />
        Story times
      </h2>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {isEditing ? (
        <form onSubmit={handleSave} className="space-y-3">
          {([
            ['hltbMain', 'Main story', hltbMain],
            ['hltbMainExtra', 'Main + extras', hltbMainExtra],
            ['hltbCompletionist', 'Completionist', hltbCompletionist],
          ] as const).map(([name, label, value]) => (
            <div key={name} className="space-y-1">
              <label htmlFor={`${id}-${name}`} className="text-xs text-muted-foreground">{label}</label>
              <input
                id={`${id}-${name}`}
                name={name}
                type="number"
                step="any"
                min="0"
                max="10000"
                defaultValue={value ?? ''}
                placeholder="hours"
                disabled={saving}
                className="w-full px-2 py-1.5 rounded-md bg-background border border-input text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
          ))}
          <p className="text-xs text-muted-foreground">
            Enter hours manually. Saved times are protected from scheduled HLTB sync.
            Clearing all times allows scheduled sync to retry; exclude the game to stop it.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={saving} className="px-3 py-2 rounded-md bg-primary text-primary-foreground text-sm min-h-[44px] disabled:opacity-50">
              {saving && <Loader2 className="inline h-4 w-4 mr-1 animate-spin" />}
              Save story times
            </button>
            <button type="button" disabled={saving} onClick={() => { setIsEditing(false); setError(null); }} className="px-3 py-2 rounded-md bg-secondary text-sm min-h-[44px] disabled:opacity-50">
              Cancel
            </button>
            {hasData && (
              <button type="button" disabled={saving} onClick={() => void save({ hltbMain: null, hltbMainExtra: null, hltbCompletionist: null })} className="px-3 py-2 rounded-md bg-secondary text-sm min-h-[44px] disabled:opacity-50">
                Clear story times
              </button>
            )}
          </div>
        </form>
      ) : (
        <>
          {hasData ? (
            <div className="space-y-1 text-sm">
              {hltbMain !== undefined && <div>{hltbMain}h main story</div>}
              {hltbMainExtra !== undefined && <div>{hltbMainExtra}h main + extras</div>}
              {hltbCompletionist !== undefined && <div>{hltbCompletionist}h completionist</div>}
              <span className="text-xs text-muted-foreground">{hltbManual ? 'Manually entered' : 'Cached HLTB'}</span>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              {isExcluded ? 'Excluded from HLTB sync' : 'Story time unknown. Enter hours manually.'}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={saving} onClick={() => setIsEditing(true)} className="px-3 py-2 rounded-md bg-secondary text-sm min-h-[44px] disabled:opacity-50">
              {hasData ? 'Edit story times' : 'Enter story times'}
            </button>
            {!hasData && (
              <button type="button" disabled={saving} onClick={() => void save({ hltbExcluded: !isExcluded })} className="px-3 py-2 rounded-md bg-secondary text-xs min-h-[44px] disabled:opacity-50">
                {isExcluded ? 'Resume scheduled sync' : 'Exclude from HLTB sync'}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
