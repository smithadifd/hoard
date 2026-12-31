import { isTestMode, requireTestContext } from '../../../scripts/test-mode-policy.mjs';

export function TestModeBanner() {
  if (!isTestMode()) return null;
  const { run } = requireTestContext();
  return (
    <div role="status" className="bg-amber-200 text-black px-4 py-2 text-sm font-mono break-all">
      TEST MODE · commit {process.env.NEXT_PUBLIC_HOARD_TEST_COMMIT} · run {run}
    </div>
  );
}
