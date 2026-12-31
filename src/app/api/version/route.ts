import { readFileSync } from 'fs';
import { join } from 'path';
import { isTestMode, requireTestContext } from '../../../../scripts/test-mode-policy.mjs';

let cachedBuildId: string | null = null;

function readBuildId(): string {
  if (cachedBuildId !== null) return cachedBuildId;
  try {
    cachedBuildId = readFileSync(join(process.cwd(), isTestMode() ? '.next-test-mode' : '.next', 'BUILD_ID'), 'utf-8').trim();
  } catch {
    cachedBuildId = process.env.NEXT_BUILD_ID ?? 'dev';
  }
  return cachedBuildId;
}

/**
 * GET /api/version
 * Returns the current build identifier so clients can detect new deploys
 * and prompt a reload. Intentionally unauthenticated — no sensitive data.
 */
export async function GET() {
  return Response.json(
    isTestMode()
      ? { buildId: readBuildId(), testMode: true, commit: process.env.NEXT_PUBLIC_HOARD_TEST_COMMIT, runId: requireTestContext().run }
      : { buildId: readBuildId() },
    { headers: { 'Cache-Control': 'no-store, must-revalidate' } }
  );
}
