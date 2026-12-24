// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SourceHealthCard } from './SourceHealthCard';
import type { SourceEntry } from '@/lib/sync/api-types';
import { SYNC_SOURCES, type SyncSourceDef } from '@/lib/sync/sources';

function entry(source: string, label: string): SourceEntry {
  return {
    source,
    label,
    description: '',
    service: 'steam',
    supportsManualRun: false,
    manualRunType: null,
    task: null,
    health: 'healthy',
    threshold: null,
    minAttempts: 0,
    recentStats: [],
    apiCalls24h: 0,
    lastRun: null,
  } as SourceEntry;
}

const noop = () => undefined;

function renderCard(source: SourceEntry) {
  return render(<SourceHealthCard source={source} onOpen={noop} onRunComplete={noop} />);
}

/** The source icon is the svg rendered next to the label. */
function iconOf(label: string): Element | null {
  return screen.getByText(label).parentElement?.querySelector('svg') ?? null;
}

describe('SourceHealthCard icon', () => {
  it('renders the registered icon for the source with the card icon classes', () => {
    renderCard(entry('hltb', 'HowLongToBeat'));
    const icon = iconOf('HowLongToBeat');
    expect(icon).not.toBeNull();
    expect(icon?.classList.contains('lucide-clock')).toBe(true);
    expect(icon?.getAttribute('class')).toContain('h-4 w-4 text-muted-foreground shrink-0');
  });

  it('falls back to the database icon for an unknown source', () => {
    renderCard(entry('something_new', 'Something new'));
    expect(iconOf('Something new')?.classList.contains('lucide-database')).toBe(true);
  });

  it('switches icon when the source changes', () => {
    const view = renderCard(entry('hltb', 'HowLongToBeat'));
    view.rerender(<SourceHealthCard source={entry('reviews', 'Reviews')} onOpen={noop} onRunComplete={noop} />);
    expect(iconOf('Reviews')?.classList.contains('lucide-star')).toBe(true);
  });
});

describe('SourceHealthCard run note', () => {
  const HISTORY = 'price-history-backfill';
  const NOTE =
    "Run fetches price history for one batch of games that still need it. Opening a game's page fetches that game's history too, but may skip it if Hoard already has it or has tried before.";

  function registered(def: SyncSourceDef): SourceEntry {
    return { ...entry(def.key, def.label), supportsManualRun: def.supportsManualRun, runNote: def.runNote };
  }

  it('says on the Price History Enrichment card what Run covers', () => {
    const def = SYNC_SOURCES.find((s) => s.key === HISTORY);
    if (!def) throw new Error(`${HISTORY} is not registered`);
    renderCard(registered(def));
    expect(screen.queryByText(NOTE)).not.toBeNull();
  });

  it.each(SYNC_SOURCES.filter((s) => s.key !== HISTORY))('adds no line to the $label card', (def) => {
    const { container } = renderCard(registered(def));
    expect(screen.queryByText(def.label)).not.toBeNull();
    expect(container.querySelector('p')).toBeNull();
    expect(container.textContent).not.toContain('Run fetches');
  });
});
