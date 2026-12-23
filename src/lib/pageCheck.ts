/**
 * The queries behind the front page and the library, run once each on a
 * read-only connection. A deploy runs this in a process of its own
 * (scripts/page-check.mjs starts and limits it); the app never does.
 *
 * It reports one line per event: `start <read>`, `done <read> <ms>`,
 * `fail <read> <code>`, `skip` and `end`. Reads do not overlap, <ms> has one
 * decimal, `skip` only follows the account read, and nothing follows `skip` or
 * `end`. scripts/page-check.mjs fails the check on any other report, so change
 * both together. Nothing a query returned, and no error message, may be
 * reported: both can hold library or account data.
 */

import type BetterSqlite3 from 'better-sqlite3';
import { openDbReadOnly } from '@/lib/db';
import { findFirstUserId } from '@/lib/db/queries';
import { DASHBOARD_READS } from '@/lib/pageReads/dashboard';
import { LIBRARY_READS, libraryFilters } from '@/lib/pageReads/library';
import type { GameFilters } from '@/types';

type PageRead = readonly [name: string, read: (userId: string) => unknown];

// The process that started this one kills it at the limit, but cannot when it is
// itself killed outright (SIGKILL, out of memory). So it passes its own process
// id at the start, and each step first asks whether that is still the parent: an
// orphan is handed to another. The id is not taken from process.ppid here,
// because the parent can be gone before this code has loaded. Without that id no
// step runs. process.ppid is read anew each time and needs no event loop, which
// the synchronous reads do not give back.
// Known limit: the question is only asked between reads. A single query that
// never ends runs on after the parent is gone.

const defaultLibraryFilters = libraryFilters({});

export const PAGE_READS: readonly PageRead[] = [
  ...Object.entries<(userId: string) => unknown>(DASHBOARD_READS).map(
    ([name, read]): PageRead => [`dashboard.${name}`, read],
  ),
  ...Object.entries<(userId: string, filters: GameFilters) => unknown>(LIBRARY_READS).map(
    ([name, read]): PageRead => [`library.${name}`, (userId) => read(userId, defaultLibraryFilters)],
  ),
];

/** The error's code, or its class when it has none. Never its message. */
function errorCode(error: unknown): string {
  for (let current = error; current instanceof Error; current = current.cause) {
    const { code } = current as { code?: unknown };
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code)) return code;
  }
  return error instanceof Error ? error.constructor.name : 'UnknownError';
}

/**
 * Returns a function that says whether a writing statement was prepared since it
 * was last asked. The connection already refuses the write; this catches a read
 * that swallows that refusal.
 */
function watchWrites(sqlite: BetterSqlite3.Database): () => boolean {
  let attempted = false;
  sqlite.prepare = new Proxy(sqlite.prepare, {
    apply(prepare, thisArg, args) {
      const statement = Reflect.apply(prepare, thisArg, args) as BetterSqlite3.Statement;
      if (!statement.readonly) attempted = true;
      return statement;
    },
  });
  return () => {
    const seen = attempted;
    attempted = false;
    return seen;
  };
}

/** Runs the check and returns whether it passed. No account yet counts as passed. */
export function runPageCheck(
  databaseUrl: string,
  report: (line: string) => void,
  parentPid: string | undefined,
  reads: readonly PageRead[] = PAGE_READS,
): boolean {
  let takeWriteAttempt = () => false;

  function step<T>(name: string, read: () => T): { value: T } | null {
    if (String(process.ppid) !== parentPid) return null;
    report(`start ${name}`);
    const startedAt = performance.now();
    let failure: string | null = null;
    let value: T | undefined;
    try {
      value = read();
    } catch (error) {
      failure = errorCode(error);
    }
    const ms = performance.now() - startedAt;
    if (takeWriteAttempt()) failure ??= 'WRITE_ATTEMPT';
    if (failure !== null) {
      report(`fail ${name} ${failure}`);
      return null;
    }
    report(`done ${name} ${ms.toFixed(1)}`);
    return { value: value as T };
  }

  const opened = step('database', () => openDbReadOnly(databaseUrl));
  if (!opened) return false;
  takeWriteAttempt = watchWrites(opened.value.$client);

  const account = step('account', findFirstUserId);
  if (!account) return false;
  const userId = account.value;
  if (userId === null) {
    report('skip');
    return true;
  }

  let passed = true;
  for (const [name, read] of reads) {
    if (!step(name, () => read(userId))) passed = false;
  }
  if (passed) report('end');
  return passed;
}
