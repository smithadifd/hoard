export default function EstimatesLoading() {
  return (
    <div role="status" className="space-y-4">
      <span className="sr-only">Loading the preview…</span>
      <div className="h-7 w-56 rounded bg-card motion-safe:animate-pulse" />
      <ul aria-hidden="true" className="space-y-3">
        {[0, 1, 2, 3].map((n) => (
          <li key={n} data-testid="basis-skeleton-row" className="h-48 rounded-xl bg-card motion-safe:animate-pulse" />
        ))}
      </ul>
    </div>
  );
}
