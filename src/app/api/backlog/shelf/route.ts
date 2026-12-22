import { NextRequest } from 'next/server';
import { z } from 'zod';
import { apiSuccess, apiError, apiValidationError, withAuth } from '@/lib/utils/api';
import { formatZodError } from '@/lib/validations';
import {
  getShelf,
  getOwnedGameIdSet,
  recordShelfShown,
  recordShelfAccepted,
  rotateShelf,
  setBacklogState,
} from '@/lib/db/queries';
import { SHELF_BUCKETS, SHELF_REASONS } from '@/lib/backlog/shelf';

/**
 * GET /api/backlog/shelf?coop=1 — the Backlog shelf for today (UTC).
 * Read-only: showing cards is recorded via POST { action: 'shown' }, so a plain
 * fetch never writes (keeps demo mode honest and a refresh stable).
 */
export async function GET(request: NextRequest) {
  return withAuth(request, async (userId) => {
    try {
      const coop = new URL(request.url).searchParams.get('coop') === '1';
      const today = new Date().toISOString().slice(0, 10);
      const { cards, wantedCount, wantedShortCount } = getShelf(userId, { coop, today });
      return apiSuccess({ cards, wantedCount, wantedShortCount });
    } catch (error) {
      console.error('[GET /api/backlog/shelf]', error);
      return apiError('Failed to build the shelf');
    }
  });
}

const gameIdSchema = z.number().int().positive();

const actionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('shown'),
    items: z
      .array(
        z.object({
          gameId: gameIdSchema,
          bucket: z.enum(SHELF_BUCKETS),
          reason: z.enum(SHELF_REASONS),
        }),
      )
      .min(1)
      .max(10),
  }),
  z.object({ action: z.literal('accepted'), gameId: gameIdSchema }),
  z.object({ action: z.literal('rotate'), gameIds: z.array(gameIdSchema).min(1).max(10) }),
  z.object({ action: z.literal('hide'), gameId: gameIdSchema }),
  z.object({ action: z.literal('unhide'), gameId: gameIdSchema }),
]);

type ShelfAction = z.infer<typeof actionSchema>;

function requestedGameIds(data: ShelfAction): number[] {
  switch (data.action) {
    case 'shown':
      return data.items.map((i) => i.gameId);
    case 'rotate':
      return data.gameIds;
    default:
      return [data.gameId];
  }
}

/**
 * POST /api/backlog/shelf — record what the user did with the shelf.
 * Body:
 *   { action: 'shown', items: [{ gameId, bucket: 'shelf-wanted' | 'shelf-resume', reason }] }
 *   { action: 'accepted', gameId }
 *   { action: 'rotate', gameIds }   — dismisses today's open shelf events
 *   { action: 'hide', gameId }      — backlog_state 'dropped'
 *   { action: 'unhide', gameId }    — backlog_state cleared
 * Every game named must be in the user's library.
 */
export async function POST(request: NextRequest) {
  return withAuth(request, async (userId) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiValidationError('Invalid JSON');
    }

    const parsed = actionSchema.safeParse(body);
    if (!parsed.success) {
      return apiValidationError(formatZodError(parsed.error));
    }

    try {
      const data = parsed.data;
      const requested = requestedGameIds(data);
      const owned = getOwnedGameIdSet(userId, requested);
      const notOwned = requested.filter((id) => !owned.has(id));
      if (notOwned.length > 0) {
        return apiValidationError(`Not in your library: ${notOwned.join(', ')}`);
      }

      switch (data.action) {
        case 'shown':
          return apiSuccess({ recorded: recordShelfShown(userId, data.items) });
        case 'accepted':
          return apiSuccess({ updated: recordShelfAccepted(userId, data.gameId) });
        case 'rotate':
          return apiSuccess({ rotated: rotateShelf(userId, data.gameIds) });
        case 'hide':
          return apiSuccess({ updated: setBacklogState(data.gameId, 'dropped', userId) });
        case 'unhide':
          return apiSuccess({ updated: setBacklogState(data.gameId, null, userId) });
      }
    } catch (error) {
      console.error('[POST /api/backlog/shelf]', error);
      return apiError('Failed to record the shelf action');
    }
  });
}
