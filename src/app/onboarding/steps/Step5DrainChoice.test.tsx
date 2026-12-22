// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Step5DrainChoice } from './Step5DrainChoice';
import type { StepProps, WizardSharedState } from '../OnboardingWizard';

function props(shared: Partial<WizardSharedState>, onNext = () => undefined): StepProps {
  return {
    step: 5,
    totalSteps: 7,
    shared: {
      steamApiKey: 'k',
      steamUserId: '1',
      steamGameCount: 200,
      itadApiKey: '',
      discordWebhookUrl: '',
      discordOpsWebhookUrl: '',
      libraryCount: 200,
      ...shared,
    },
    setShared: () => undefined,
    onNext,
    onBack: () => undefined,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Step5DrainChoice', () => {
  it('starts Lite without an IsThereAnyDeal key, promising Steam reviewer hours and no prices', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: {} }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const onNext = vi.fn();
    render(<Step5DrainChoice {...props({ itadApiKey: '' }, onNext)} />);

    const lite = screen.getByRole('button', { name: /^Lite/ });
    expect(lite.textContent).toContain('Steam reviewer hours and metadata');
    expect(lite.textContent).toContain('No prices');
    expect((screen.getByRole('button', { name: /^Full/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/HLTB|HowLongToBeat|play-time estimates/i)).toBeNull();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start drain' })); });

    expect(fetchMock).toHaveBeenCalledWith('/api/onboarding/drain', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ mode: 'lite' }),
    }));
  });

  it('describes Full with a key as Steam reviewer hours first, then prices', () => {
    render(<Step5DrainChoice {...props({ itadApiKey: 'itad' })} />);
    const full = screen.getByRole('button', { name: /^Full/ });
    expect((full as HTMLButtonElement).disabled).toBe(false);
    expect(full.textContent).toContain('Steam reviewer hours first, then prices');
  });

  it('tells Cron only users nothing is fetched now', () => {
    render(<Step5DrainChoice {...props({})} />);
    const cron = screen.getByRole('button', { name: /^Cron only/ });
    expect(cron.textContent).toContain('no calls now');
    expect(cron.textContent).toContain('Steam reviewer hours included');
  });
});
