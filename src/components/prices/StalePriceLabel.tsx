import { stalePriceLabel } from '@/lib/db/price-age';

/**
 * Age label for a latest price older than STALE_PRICE_HOURS, so an ended sale is
 * not read as today's price. Renders nothing for a current price.
 */
export function StalePriceLabel({
  stale,
  ageHours,
  className = '',
}: {
  stale: boolean | undefined;
  ageHours: number | null | undefined;
  className?: string;
}) {
  if (!stale) return null;
  return (
    <span className={`text-[10px] font-label text-amber-500/90 ${className}`}>
      {stalePriceLabel(ageHours)}
    </span>
  );
}
