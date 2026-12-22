import { NextRequest, NextResponse } from 'next/server';
import { getAutomaticBasisPreview, switchToAutomaticBasis } from '@/lib/db/queries';
import { basisSwitchSchema, formatZodError } from '@/lib/validations';
import { apiSuccess, apiError, apiValidationError, withAuth } from '@/lib/utils/api';

/**
 * GET /api/games/purchase-basis
 *
 * What the Automatic purchase basis would change for the signed-in user's older
 * games: { rows: BasisPreviewRow[], rankedCount: number }. Reads Hoard's own
 * database only and writes nothing, so it stays open in demo mode.
 */
export async function GET(request: NextRequest) {
  return withAuth(request, (userId) => {
    try {
      return apiSuccess(getAutomaticBasisPreview(userId));
    } catch (error) {
      console.error('[GET /api/games/purchase-basis]', error);
      return apiError('Failed to load the preview');
    }
  });
}

/**
 * POST /api/games/purchase-basis
 *
 * Switch confirmed games to Automatic. Covered by the existing
 * `{ method: 'POST', prefix: '/api/games' }` DEMO_BLOCKED rule in proxy.ts.
 *
 * Body: { entries: { gameId: number, token: string }[] }, 1 to 500 games, each
 * token from the preview row the user saw.
 *
 * Returns { applied: number[], alreadyApplied: number[] }. If any entry changed
 * since its preview, or is not this user's to switch, nothing is written and the
 * answer is 409 with { data: { rejected: number[] }, error }. The body keeps
 * `data` beside `error` so the screen can name the games; a missing or foreign
 * game reads the same as a changed one.
 */
export async function POST(request: NextRequest) {
  return withAuth(request, async (userId) => {
    try {
      const body = await request.json().catch(() => null);
      if (body === null) {
        return apiValidationError('Invalid JSON');
      }
      const parsed = basisSwitchSchema.safeParse(body);
      if (!parsed.success) {
        return apiValidationError(formatZodError(parsed.error));
      }

      const result = switchToAutomaticBasis(parsed.data.entries, userId);
      if (!result.ok) {
        return NextResponse.json(
          {
            data: { rejected: result.rejected },
            error: 'Some of these games changed since you opened this page. This request switched nothing.',
          },
          { status: 409 },
        );
      }
      return apiSuccess({ applied: result.applied, alreadyApplied: result.alreadyApplied });
    } catch (error) {
      console.error('[POST /api/games/purchase-basis]', error);
      return apiError('Failed to switch games to Automatic');
    }
  });
}
