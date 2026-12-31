export function TestModeBanner() {
  if (process.env.NEXT_PUBLIC_HOARD_TEST_MODE !== 'true') return null;
  return (
    <div role="status" className="bg-amber-200 text-black px-4 py-2 text-sm font-mono break-all">
      TEST MODE · commit {process.env.NEXT_PUBLIC_HOARD_TEST_COMMIT} · run {process.env.HOARD_TEST_RUN}
    </div>
  );
}
