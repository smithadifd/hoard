import { redirect } from 'next/navigation';
import { getAutomaticBasisPreview } from '@/lib/db/queries';
import { getSession } from '@/lib/auth-helpers';
import { BasisSwitchPreview } from '@/components/settings/BasisSwitchPreview';
import type { BasisPreview } from '@/lib/scoring/basisPreview';

export const dynamic = 'force-dynamic';

export default async function EstimatesPage() {
  const session = await getSession();
  if (!session) redirect('/login');

  // null = the preview could not be read; the screen says so and offers a retry.
  let preview: BasisPreview | null = null;
  try {
    preview = getAutomaticBasisPreview(session.user.id);
  } catch (error) {
    console.error('[settings/scoring/estimates]', error);
  }

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Update older estimates</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          See what the Automatic basis would change for games you added earlier, and switch only the ones you choose.
        </p>
      </div>
      <BasisSwitchPreview initialPreview={preview} />
    </section>
  );
}
