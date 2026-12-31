/**
 * The rule: no query that a main page runs may repeat a price lookup for every
 * price row. The driver is synchronous, so such a query blocks the whole app
 * once a game has a long price history, while on small test data it is fast and
 * returns the right rows.
 *
 * The reads really run here, the SQL they send is captured, and SQLite's plan
 * for each statement is checked. Nothing is timed. Without ANALYZE statistics,
 * which the app never collects, SQLite plans from the tables, the indexes and
 * the statement alone, so few price rows give the plan that many would give.
 *
 * It does not see: a loop in TypeScript that sends one statement per price row;
 * a statement behind a condition that the made-up data does not meet, such as a
 * filter value that is not in VARIANTS; a server component below a page that
 * reads the database itself; pages and API routes other than those named here;
 * a read sent through $client, which passes the logger by. The game page is opened
 * for one owned game, without parameters. A statement text that is sent several
 * times is planned once, with its last parameters. Ids that are written out or sent
 * as parameters look like one row in the plan, however many they are.
 *
 * It can report a harmless lookup: one by id, one that uses only the game, or a join
 * with a list built from price rows, such as the newest day of each game. A name the
 * rule does not know, or cannot read without doubt, fails the test, also in a harmless read.
 * A further statement with the same steps fails too.
 */
import { readFileSync, readdirSync } from 'node:fs';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import BacklogPage from '@/app/(app)/backlog/page';
import DealsPage from '@/app/(app)/deals/page';
import GameDetailPage from '@/app/(app)/games/[id]/page';
import WishlistPage from '@/app/(app)/wishlist/page';
import { libraryFilters } from '@/lib/pageReads/library';
import type { GameFilters } from '@/types';
import { ensureSchema } from './index';
import * as queries from './queries';
import * as schema from './schema';
import { priceSnapshots } from './schema';
import { seedGame, seedGenre, seedPriceSnapshot, seedUserGame } from './test-helpers';
import type { TestDb } from './test-helpers';

let testDb: TestDb;
let statements: Array<{ query: string; params: unknown[] }> = [];

vi.mock('./index', async (importOriginal) => ({ ...(await importOriginal<object>()), getDb: () => testDb }));
// The real functions, but each one remembers whether it was called.
vi.mock('./queries', { spy: true });
vi.mock('@/lib/auth-helpers', () => ({ getSession: async () => ({ user: { id: 'default' } }) }));

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

interface PlanStep {
  detail: string;
  children: PlanStep[];
}

function planOf(query: string, params: unknown[]): PlanStep {
  const rows = testDb.$client.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as Array<{
    id: number;
    parent: number;
    detail: string;
  }>;
  const unread = rows.find(({ detail }) => /^(SCAN|SEARCH|MATERIALIZE|CO-ROUTINE)\b/.test(detail) && !READS.test(detail) && !BUILDS.test(detail));
  if (unread) throw new Error(`The plan step "${unread.detail}" has no name that can be read, in: ${query}`);
  const root: PlanStep = { detail: 'QUERY', children: [] };
  const steps = new Map([[0, root]]);
  for (const { id, parent, detail } of rows) {
    const step: PlanStep = { detail, children: [] };
    steps.set(id, step);
    const above = steps.get(parent);
    if (!above) throw new Error(`Plan step without a parent: ${detail}`);
    above.children.push(step);
  }
  return root;
}

const RERUN = /^CORRELATED /;
const RUN_ONCE = /^(REUSE )?(SCALAR|LIST) SUBQUERY/;
const ONE_ROW = /USING INTEGER PRIMARY KEY \(rowid=\?\)/;
/** A list of ids or other values: one built for the statement, or a table or index that serves as it stands. */
const ID_LIST = /LIST SUBQUERY| FOR IN-OPERATOR$/;
const ALL_PRICE_IDS = /^USING ROWID SEARCH ON TABLE price_snapshots FOR IN-OPERATOR$/i;
/** One table read through several indexes, one below each `INDEX n`. */
const BY_OR = /^MULTI-INDEX OR$/;
/** A name in a step stands without quotes: one plain word, or one SQLite makes up, such as `(subquery-3)`. */
const STEP_NAME = String.raw`([\w$\u0080-\uffff]+|\((?:subquery|join)-\d+\))`;
/** A step that builds a list first, or row by row, and the name later steps read it by. */
const BUILDS = new RegExp(`^(?:MATERIALIZE|CO-ROUTINE) ${STEP_NAME}$`);
/** A step that reads a table or a built list. */
const READS = new RegExp(`^(?:SCAN|SEARCH) ${STEP_NAME}(?: EXISTS| LEFT-JOIN| USING .*| VIRTUAL TABLE .*)*$`);

/** The words, quoted names and signs of a statement. What SQLite skips is matched too, so that nothing in it counts. */
const TOKENS = /--[^\n]*|\/\*[^]*?\*\/|\ufeff|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|'(?:[^']|'')*'|[\w$\u0080-\uffff]+|\S/g;

const PLAIN_WORD = /^[\w$\u0080-\uffff]+$/;

const tokensOf = (query: string) => [...query.matchAll(TOKENS)].filter(([token]) => !/^(--|\/\*|\ufeff)/.test(token));

/**
 * Fails when a quoted name in the statement is not one plain word. The plan writes
 * names without quotes, so there `"games USING fake"` looks like the table games.
 */
function refuseUnreadableNames(query: string): void {
  // SQLite puts the same sign in place of every half of a character pair, so two names could become one.
  if (/\p{Surrogate}/u.test(query)) throw new Error(`Half a character pair cannot be read, in: ${query}`);
  for (const { 0: token, index } of tokensOf(query)) {
    if (!/^["`'[]/.test(token) || PLAIN_WORD.test(token.slice(1, -1))) continue;
    if (token.startsWith("'") && isTextValue(query, index, index + token.length)) continue;
    throw new Error(
      `The quoted name ${token} is not one plain word, so the plan cannot be read. Write it as one plain word (letters, digits, underscore), such as price_row, in: ${query}`,
    );
  }
}

/** Whether single quotes hold a text and not a name: SQLite takes NULL in place of a text, but never in place of a name. */
function isTextValue(query: string, start: number, end: number): boolean {
  try {
    testDb.$client.prepare(`${query.slice(0, start)} NULL ${query.slice(end)}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * `name alias` and `name AS alias`, for each of these names. A keyword after a name
 * is taken too, and so is AS, which can be an alias itself when it is quoted. A
 * table in round brackets is an error: SQLite lets an alias behind them rename it.
 */
function aliasesOf(names: Set<string>, query: string): Array<[name: string, alias: string]> {
  const words = tokensOf(query).map(([token]) => (/^["`'[]/.test(token) ? token.slice(1, -1) : token).toLowerCase());
  return words.flatMap((name, i) => {
    if (!names.has(name)) return [];
    const before = words[i - 1] === '.' ? words[i - 3] : words[i - 1];
    if (before === '(' && words[i + 1] !== '.') throw new Error(`"${name}" stands in round brackets, where its alias cannot be read, in: ${query}`);
    const next = words[i + 1] === 'as' ? [words[i + 1], words[i + 2]] : [words[i + 1]];
    return next.filter((alias) => PLAIN_WORD.test(alias ?? '')).map((alias): [string, string] => [name, alias]);
  });
}

/**
 * Each price lookup in a statement that runs again for every price row another
 * step reads, as `<lookup> per row of <that step>`, with a count when a statement
 * has the same one several times.
 *
 * A subquery that uses a value from around it is CORRELATED in the plan: it runs
 * again for each row of the steps beside it, whichever of them the value comes
 * from. A join does the same with its inner table, and SQLite may turn an EXISTS
 * into one. A row found by its id is a single row, unless the ids come from a list.
 * Beside a lookup, that list must itself hold price rows: one pick per game is not
 * many. In a lookup, any list makes it many, because all its ids are looked up
 * again each time.
 *
 * The plan does not say which step beside a subquery its value comes from. So a
 * lookup that uses only the game is reported too when price rows are read beside it.
 *
 * A list built from price rows counts as price rows itself, and so does a list
 * built from that list. A step that reads a name nobody knows is an error, because
 * it could be price rows.
 */
function repeatedPriceLookups(query: string, params: unknown[] = []): string[] {
  refuseUnreadableNames(query);
  const plan = planOf(query, params);
  const lists = buildSteps(plan);
  const tables = testDb.$client.prepare("SELECT lower(name) FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];

  /** Every name a step may read, and whether it holds price rows. A name used twice in a statement holds them if either does. */
  const holdsPrices = new Map<string, boolean>();
  const learn = (name: string, prices: boolean) => void holdsPrices.set(name, prices || holdsPrices.get(name) === true);
  for (const table of tables) learn(table, table === 'price_snapshots');
  for (const { name } of lists) learn(name, false);
  const aliases = aliasesOf(new Set(holdsPrices.keys()), query);

  const readsPrices = ({ detail }: PlanStep): boolean => {
    const name = READS.exec(detail)?.[1];
    if (name === undefined) return false;
    const prices = holdsPrices.get(name.toLowerCase());
    if (prices === undefined) throw new Error(`The plan reads "${name}", which is no table, alias or list known here, in: ${query}`);
    return prices;
  };
  /** The step that gives many price rows: this one, or one inside it. `level` are the steps it stands among. */
  const manyPrices = (step: PlanStep, level: PlanStep[], anyIds = false): PlanStep | undefined => {
    if (RERUN.test(step.detail) || RUN_ONCE.test(step.detail)) return undefined;
    if (!readsPrices(step)) return firstOf(step.children, (child) => manyPrices(child, step.children, anyIds));
    if (!ONE_ROW.test(step.detail)) return step;
    return idListsOf(step, level).some((list) => anyIds || holdsPriceIds(list)) ? step : undefined;
  };
  const manyPricesAmong = (level: PlanStep[]) => firstOf(level, (step) => manyPrices(step, level));
  const holdsPriceIds = (list: PlanStep) => ALL_PRICE_IDS.test(list.detail) || manyPricesAmong(list.children) !== undefined;

  // A list can be built from another list, so repeat until no further name turns out to hold price rows.
  const known = () => [...holdsPrices.values()].filter(Boolean).length;
  for (let before = -1; before < known(); ) {
    before = known();
    for (const [name, alias] of aliases) learn(alias, holdsPrices.get(name) === true);
    for (const { name, step } of lists) learn(name, manyPricesAmong(step.children) !== undefined);
  }

  const found: string[] = [];
  const visit = (step: PlanStep, above: PlanStep[], repeatedBy: PlanStep | undefined): void => {
    const level = above.at(-1)?.children ?? [];
    let driver = repeatedBy;
    if (RUN_ONCE.test(step.detail)) driver = undefined;
    if (RERUN.test(step.detail)) driver = manyPricesAmong(level.filter((other) => other !== step)) ?? driver;
    if (driver && readsPrices(step)) found.push(`${brief(step)} per row of ${brief(driver)}`);
    if (!driver && (readsPrices(step) || BY_OR.test(step.detail))) {
      // The steps before this one are the outer side of its join, except those that only build a list.
      const outer = manyPricesAmong(level.slice(0, level.indexOf(step)).filter(({ detail }) => !BUILDS.test(detail)));
      const lookup = manyPrices(step, level, true);
      if (outer && lookup) found.push(`${brief(lookup)} per row of ${brief(outer)}`);
    }
    for (const child of step.children) visit(child, [...above, step], driver);
  };
  visit(plan, [], undefined);
  return [...new Set(found)].sort().map((lookup) => {
    const times = found.filter((other) => other === lookup).length;
    return times > 1 ? `${lookup}, ${times} times` : lookup;
  });
}

/**
 * The lists a step gets its ids from. They follow it, up to the next step that
 * reads; inside an OR they come first. A list with a bloom filter only checks rows
 * that were found another way.
 */
function idListsOf(step: PlanStep, level: PlanStep[]): PlanStep[] {
  const reads = ({ detail }: PlanStep) => READS.test(detail) || BY_OR.test(detail);
  const at = level.indexOf(step);
  const next = level.findIndex((other, i) => i > at && reads(other));
  const from = level.slice(0, at).some(reads) ? at : 0;
  const lists = level.slice(from, next === -1 ? undefined : next).filter(({ detail }) => ID_LIST.test(detail));
  return lists.filter((list) => !list.children.some(({ detail }) => detail === 'CREATE BLOOM FILTER'));
}

/** The steps that build a list, at any depth. */
function buildSteps(step: PlanStep): Array<{ name: string; step: PlanStep }> {
  const name = BUILDS.exec(step.detail)?.[1].toLowerCase();
  return [...(name ? [{ name, step }] : []), ...step.children.flatMap(buildSteps)];
}

/** `SEARCH ps USING INDEX some_idx (game_id=?)` as `ps (game_id=?)`. */
function brief({ detail }: PlanStep): string {
  const table = READS.exec(detail)?.[1];
  return `${table} ${/\(.*\)$/.exec(detail)?.[0] ?? '(every row)'}`;
}

function firstOf<T, R>(items: T[], pick: (item: T) => R | undefined): R | undefined {
  for (const item of items) {
    const picked = pick(item);
    if (picked !== undefined) return picked;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The reads
// ---------------------------------------------------------------------------

type Params = Record<string, string>;

/** Every sort. A new one that is missing here fails the type check. */
const SORTS: Record<NonNullable<GameFilters['sortBy']>, true> = {
  title: true, playtime: true, review: true, price: true, dealScore: true, hltbMain: true, releaseDate: true,
  lastPlayed: true, atlHitDate: true, discount: true, belowAvgPercent: true, valueWaiting: true, pricePaid: true,
  completionRatio: true, realizedDollarsPerHour: true, valueReceived: true,
};

/** The URL parameters the list pages are opened with, one at a time. */
const VARIANTS: Params[] = [
  {},
  ...Object.keys(SORTS).map((sortBy) => ({ sortBy })),
  { maxPrice: '20' },
  { onSale: 'true' },
  { search: 'Game' },
  { minHours: '1', maxHours: '50' },
  { coop: 'false', earlyAccess: 'false', rated: 'false' },
  { coop: 'true', earlyAccess: 'true', rated: 'true' },
  { genres: 'Puzzle' },
  { minReview: '1', minInterest: '1' },
  { valueReceivedTier: 'unrealized' },
  ...['unplayed', 'underplayed', 'backlog', 'play-again'].map((playtime) => ({ playtime })),
  { showAll: 'true', showUnreleased: 'true', showMissing: 'true' },
];

/** The pages that have no list in src/lib/pageReads: the page itself runs, with these parameters. */
const PAGES: Record<string, { file: string; open: () => Promise<unknown> }> = {
  wishlist: {
    file: 'src/app/(app)/wishlist/page.tsx',
    open: () => each(VARIANTS, (params) => WishlistPage({ searchParams: Promise.resolve(params) })),
  },
  deals: {
    file: 'src/app/(app)/deals/page.tsx',
    open: () => each([{}, { days: '90' }], (params) => DealsPage({ searchParams: Promise.resolve(params) })),
  },
  backlog: {
    file: 'src/app/(app)/backlog/page.tsx',
    open: () => each(VARIANTS, (params) => BacklogPage({ searchParams: Promise.resolve(params) })),
  },
  game: {
    file: 'src/app/(app)/games/[id]/page.tsx',
    open: () => GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) }),
  },
};

/** What the browser asks for as soon as one of these pages is open. */
const FETCHED: Record<string, () => unknown> = {
  'game: getPriceHistory': () => queries.getPriceHistory(1, 5000),
  'game: getGameBackfillState': () => queries.getGameBackfillState(1),
  'backlog: getUpNextQueue': () => queries.getUpNextQueue('default'),
};

async function each(variants: Params[], open: (params: Params) => Promise<unknown>): Promise<void> {
  for (const params of variants) await open(params);
}

type ListedRead = (userId: string, filters: GameFilters) => unknown;

/** Every read of every list in src/lib/pageReads, including a list or a file added later. */
async function listedReads(): Promise<Array<[name: string, read: ListedRead]>> {
  const files = readdirSync('src/lib/pageReads').filter((file) => !file.includes('.test.'));
  const reads: Array<[string, ListedRead]> = [];
  for (const file of files) {
    const exported = (await import(`../pageReads/${file.replace(/\.ts$/, '')}.ts`)) as Record<string, unknown>;
    for (const list of Object.values(exported)) {
      if (typeof list !== 'object' || list === null) continue;
      for (const [name, read] of Object.entries(list)) reads.push([`${file} ${name}`, read as ListedRead]);
    }
  }
  return reads;
}

const PRIOR_LOW = 'ps_prior (game_id=? AND snapshot_date<?)';
const LOW_IN_WINDOW = 'ps_atl (game_id=? AND snapshot_date>?)';

/**
 * Reads that do repeat a price lookup: each entry is one list of steps, the reason
 * each step is accepted, and how many statements of the read have exactly that list.
 * A statement with any other set of steps fails, and so does an entry that no longer
 * matches. A further statement with the same steps fails too.
 */
type Counted = Array<{ steps: string[]; statements: number }>;

const EXCEPTIONS: Record<string, Array<{ statements: number; steps: Record<string, string> }>> = {
  'dashboard.ts recentAtls': [
    {
      statements: 1,
      steps: {
        [`${PRIOR_LOW} per row of ps_new (game_id=? AND snapshot_date>?), 2 times`]:
          'The new-low check (newLowSql) of the rows flagged as a low in the last days, not of the whole history.',
      },
    },
  ],
  deals: [
    // The counts.
    {
      statements: 2,
      steps: {
        [`${PRIOR_LOW} per row of ${LOW_IN_WINDOW}, 2 times`]:
          'The new-low check of the rows flagged as a low in the chosen days, not of the whole history.',
      },
    },
    // The list, which also shows the date of the low and sorts by it.
    {
      statements: 1,
      steps: {
        [`${PRIOR_LOW} per row of ${LOW_IN_WINDOW}, 4 times`]:
          "Two are the filter's check. Two are the earlier-price half of the check for the date of the low; the rule counts them here, not under ps.",
        [`${PRIOR_LOW} per row of ps (game_id=?), 2 times`]:
          'The date of the low. MAX walks from the newest day and stops at the first new low, which the filter put in the chosen days.',
        [`ps (game_id=?) per row of ${LOW_IN_WINDOW}, 2 times`]:
          'It uses only the game. The one of the date column runs at most once per game. The one of the sort can run again for each new low in the chosen days when the game does not make the page. The results stay correct. This was measured on made-up data only. The plan cannot tell how often a lookup runs, so in this one statement another one with the same alias and index would pass in its place.',
      },
    },
  ],
  'game: getPriceHistory': [
    {
      statements: 1,
      steps: {
        'ps2 (game_id=? AND snapshot_date=?) per row of ps (game_id=?)':
          'The cheapest store of the day: it reads the rows of one game on one day, found by the index.',
      },
    },
  ],
};

/**
 * Runs the reads and checks every statement they send. Returns each list of
 * lookups that repeats, with how many statements have that list, and how many
 * statements read prices. A statement text that is sent several times counts once.
 */
async function check(run: () => unknown): Promise<{ steps: Counted; priceStatements: number }> {
  statements = [];
  await run();
  const sent = [...new Map(statements.map((statement) => [statement.query, statement])).values()];
  const steps = sent.map(({ query, params }) => repeatedPriceLookups(query, params)).filter((found) => found.length > 0);
  return { steps: counted(steps), priceStatements: sent.filter(({ query }) => /price_snapshots/i.test(query)).length };
}

/** Each different list once, in a fixed order, with how many statements have it. */
function counted(lists: string[][]): Counted {
  const byKey = new Map<string, { steps: string[]; statements: number }>();
  for (const steps of lists) {
    const key = steps.join('\n');
    const row = byKey.get(key);
    if (row) row.statements += 1;
    else byKey.set(key, { steps, statements: 1 });
  }
  return [...byKey.entries()].sort().map(([, row]) => row);
}

const accepted = (name: string) =>
  counted((EXCEPTIONS[name] ?? []).flatMap((entry) => Array.from({ length: entry.statements }, () => Object.keys(entry.steps).sort())));

/** The same lists, and the same number of statements for each. Fewer is not the same. */
function same(found: Counted, allowed: Counted): boolean {
  const keys = new Set([...found, ...allowed].map((row) => row.steps.join('\n')));
  for (const key of keys) {
    const got = found.find((row) => row.steps.join('\n') === key)?.statements ?? 0;
    const want = allowed.find((row) => row.steps.join('\n') === key)?.statements ?? 0;
    if (got !== want) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------

/** Production's tables and indexes: every migration in order, then what the app adds when it opens the file. */
function productionDatabase(): Database.Database {
  const client = new Database(':memory:');
  const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')) as { entries: { tag: string }[] };
  for (const { tag } of journal.entries) client.exec(readFileSync(`drizzle/${tag}.sql`, 'utf8'));
  ensureSchema(client);
  return client;
}

beforeAll(() => {
  testDb = drizzle(productionDatabase(), {
    schema,
    logger: { logQuery: (query, params) => void statements.push({ query, params }) },
  });
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  // More than one page of games, on every list: half owned, half wishlisted.
  for (let n = 1; n <= 60; n++) {
    const id = seedGame(testDb, {
      steamAppId: n, title: `Game ${n}`, reviewScore: 80, reviewCount: 100, hltbMain: 10, isReleased: true,
    });
    seedUserGame(testDb, id, { isOwned: n % 2 === 1, isWishlisted: n % 2 === 0, personalInterest: 4 });
    seedGenre(testDb, id, 'Puzzle');
    seedPriceSnapshot(testDb, id, { priceCurrent: 40, discountPercent: 0, snapshotDate: ago(40) });
    seedPriceSnapshot(testDb, id, { priceCurrent: 10, historicalLowPrice: 10, isHistoricalLow: true, snapshotDate: ago(1) });
  }
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('no price lookup runs again for every price row', () => {
  it('in the lists of src/lib/pageReads', async () => {
    const broken: Record<string, Counted> = {};
    const expected: Record<string, Counted> = {};
    const reads = await listedReads();
    for (const [name, read] of reads) {
      const { steps } = await check(() => VARIANTS.forEach((params) => read('default', libraryFilters(params))));
      expect(statements, `${name} sent no statement`).not.toHaveLength(0);
      if (steps.length > 0) broken[name] = steps;
      if (accepted(name).length > 0) expected[name] = accepted(name);
    }
    expect(broken).toEqual(expected);
    // The front page and the library are among them.
    expect(reads.map(([name]) => name)).toEqual(
      expect.arrayContaining(['dashboard.ts dealsActive', 'dashboard.ts recentAtls', 'library.ts games']),
    );
  });

  it.each(Object.entries(PAGES))('on the page: %s', async (name, { file, open }) => {
    const { steps, priceStatements } = await check(open);
    expect(steps).toEqual(accepted(name));
    expect(priceStatements).toBeGreaterThan(0);

    // A query function the page imports but did not call here is one nobody checked.
    const imports = /import \{([^}]*)\} from '@\/lib\/db\/queries'/.exec(readFileSync(file, 'utf8'))?.[1] ?? '';
    const names = imports.split(',').map((part) => part.trim()).filter((part) => part && !part.startsWith('type '));
    expect(names).not.toHaveLength(0);
    const called = Object.entries(queries).filter(([, read]) => vi.isMockFunction(read) && read.mock.calls.length > 0);
    expect(called.map(([read]) => read)).toEqual(expect.arrayContaining(names));
  });

  it.each(Object.entries(FETCHED))('fetched once the page is open: %s', async (name, read) => {
    const { steps, priceStatements } = await check(read);
    expect(steps).toEqual(accepted(name));
    if (name.startsWith('game')) expect(priceStatements).toBeGreaterThan(0);
  });

  it('every exception belongs to a read that is checked here', async () => {
    const names = [...(await listedReads()).map(([name]) => name), ...Object.keys(PAGES), ...Object.keys(FETCHED)];
    expect(names).toEqual(expect.arrayContaining(Object.keys(EXCEPTIONS)));
  });

  it('the plans are made without ANALYZE statistics, as in production', () => {
    expect(testDb.all(sql`SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'`)).toEqual([]);
  });

  it('a further statement with the accepted steps fails', async () => {
    const extra = sql`
      SELECT ps.currency
      FROM price_snapshots ps
      WHERE ps.game_id = ${1}
        AND ps.id = (
          SELECT ps2.id FROM price_snapshots ps2
          WHERE ps2.game_id = ${1}
            AND ps2.snapshot_date = ps.snapshot_date
            AND ${queries.currentLinkSql(sql`ps2`)}
          ORDER BY ps2.price_current ASC
          LIMIT 1
        )
    `;
    const { steps } = await check(() => {
      FETCHED['game: getPriceHistory']();
      testDb.all(extra);
    });
    expect(same(steps, accepted('game: getPriceHistory'))).toBe(false);
  });

  it('the same statement text sent twice counts once', async () => {
    const once = await check(() => FETCHED['game: getPriceHistory']());
    const twice = await check(() => {
      FETCHED['game: getPriceHistory']();
      FETCHED['game: getPriceHistory']();
    });
    expect(twice.steps).toEqual(once.steps);
    expect(twice.steps).toEqual(accepted('game: getPriceHistory'));
  });

  it('fewer statements than the entry says fails', async () => {
    const { steps } = await check(() => queries.getEnrichedGames(
      { view: 'new-atls', daysBack: 14, sortBy: 'atlHitDate', sortOrder: 'desc' } as GameFilters,
      1,
      24,
      'default',
    ));
    const allowed = accepted('deals');
    expect(steps.map((row) => row.steps)).toEqual(allowed.map((row) => row.steps));
    expect(same(steps, allowed)).toBe(false);
  });
});

describe('the rule', () => {
  const lookups = (statement: SQL) => {
    statements = [];
    testDb.all(statement);
    return statements.flatMap(({ query, params }) => repeatedPriceLookups(query, params));
  };
  const pick = (game: SQL) => queries.latestSnapshotIdSql(game);

  it.each<[string, SQL]>([
    ['the slow latest-price filter', sql`SELECT * FROM ${priceSnapshots} WHERE ${priceSnapshots.id} = ${pick(sql`${priceSnapshots.gameId}`)}`],
    ['the same, for a list of games', sql`SELECT * FROM price_snapshots p WHERE p.game_id IN (1, 2) AND p.id = ${pick(sql`p.game_id`)}`],
    ['a lookup in the columns', sql`SELECT (SELECT MIN(x.price_current) FROM price_snapshots AS x WHERE x.game_id = p.game_id) FROM price_snapshots AS p`],
    ['a pick per game that is merged into the price join', sql`WITH cur AS NOT MATERIALIZED (SELECT g.id AS game_id, ${pick(sql`g.id`)} AS current_id FROM games g)
      SELECT cur.current_id, p.id FROM cur JOIN price_snapshots p ON p.game_id = cur.game_id`],
    ['a lookup two subqueries down', sql`SELECT (SELECT (SELECT MIN(x.price_current) FROM price_snapshots x WHERE x.game_id = g.id) FROM games g WHERE g.id = p.game_id) FROM price_snapshots p`],
    ['price rows from a list built first', sql`WITH p AS MATERIALIZED (SELECT * FROM price_snapshots) SELECT ${pick(sql`p.game_id`)} FROM p`],
    ['price rows found by a list of their ids', sql`SELECT (SELECT MIN(x.price_current) FROM price_snapshots x WHERE x.game_id = p.game_id) FROM price_snapshots p
      WHERE p.id IN (SELECT y.id FROM price_snapshots y WHERE y.discount_percent > 0)`],
    ['a join of price rows with price rows', sql`SELECT COUNT(*) FROM price_snapshots p JOIN price_snapshots x ON x.game_id = p.game_id AND x.snapshot_date < p.snapshot_date`],
    ['a list built from price rows, read again for each of its rows', sql`WITH history AS MATERIALIZED (SELECT * FROM price_snapshots)
      SELECT (SELECT MIN(history.price_current) FROM history WHERE history.game_id = q.game_id) FROM history q`],
    ['the same, under aliases of the list', sql`WITH History AS MATERIALIZED (SELECT * FROM price_snapshots)
      SELECT (SELECT MIN(x.price_current) FROM HISTORY x WHERE x.game_id = q.game_id) FROM history AS q`],
    ['the same, for a list built from that list', sql`WITH history AS MATERIALIZED (SELECT * FROM price_snapshots), cheap AS MATERIALIZED (SELECT * FROM history WHERE price_current < 20)
      SELECT (SELECT MIN(x.price_current) FROM cheap x WHERE x.game_id = q.game_id) FROM cheap q`],
    ['a list of price rows joined with itself', sql`WITH history AS MATERIALIZED (SELECT * FROM price_snapshots)
      SELECT COUNT(*) FROM history p JOIN history x ON x.game_id = p.game_id AND x.snapshot_date < p.snapshot_date`],
    ['a list of price rows found by their ids', sql`WITH sale AS MATERIALIZED (SELECT * FROM price_snapshots p WHERE p.id IN (SELECT y.id FROM price_snapshots y WHERE y.discount_percent > 0))
      SELECT ${pick(sql`sale.game_id`)} FROM sale`],
    ['that list, joined with price rows', sql`WITH sale AS MATERIALIZED (SELECT * FROM price_snapshots p WHERE p.id IN (SELECT y.id FROM price_snapshots y WHERE y.discount_percent > 0))
      SELECT COUNT(*) FROM sale CROSS JOIN price_snapshots x ON x.game_id = sale.game_id`],
    ['a join with price rows found by a list of their ids', sql`SELECT COUNT(*) FROM price_snapshots p CROSS JOIN price_snapshots x ON x.game_id = p.game_id
      WHERE p.id IN (SELECT y.id FROM price_snapshots y WHERE y.discount_percent > 0)`],
    ['a join with price rows found by an OR over two indexes', sql`SELECT COUNT(*) FROM price_snapshots p CROSS JOIN price_snapshots x ON x.game_id = p.game_id WHERE p.game_id = 1 OR p.id = 5`],
    ['a join with price rows found by the ids of the whole table', sql`SELECT COUNT(*) FROM price_snapshots p CROSS JOIN price_snapshots x ON x.game_id = p.game_id WHERE p.id IN (SELECT id FROM price_snapshots)`],
    ['a join with price rows found by an OR with a list of ids', sql`SELECT COUNT(*) FROM price_snapshots p CROSS JOIN price_snapshots x ON x.game_id = p.game_id
      WHERE p.id = 5 OR p.id IN (SELECT y.id FROM price_snapshots y WHERE y.discount_percent > 0)`],
    ['a join that looks up a list of price ids again', sql`SELECT COUNT(*) FROM price_snapshots p CROSS JOIN price_snapshots x WHERE x.price_current < p.price_current AND x.id IN (SELECT y.id FROM price_snapshots y WHERE y.discount_percent > 0)`],
    ['a join that looks up one pick per game again', sql`SELECT COUNT(*) FROM price_snapshots p CROSS JOIN price_snapshots x WHERE x.price_current < p.price_current AND x.id IN (SELECT ${pick(sql`g.id`)} FROM games g)`],
    ['a join that looks up price rows again by an OR over two indexes', sql`SELECT COUNT(*) FROM price_snapshots p CROSS JOIN price_snapshots x WHERE x.game_id = p.game_id OR x.id = p.id + 1`],
    ['an alias in brackets', sql`SELECT (SELECT MIN(x.price_current) FROM price_snapshots x WHERE x.game_id = p.game_id) FROM price_snapshots [p]`],
    ['an alias in backticks', sql`SELECT (SELECT MIN(x.price_current) FROM price_snapshots x WHERE x.game_id = p.game_id) FROM price_snapshots AS \`p\``],
    ['an alias in double quotes', sql`SELECT (SELECT MIN(x.price_current) FROM price_snapshots x WHERE x.game_id = "p".game_id) FROM "price_snapshots" as "p"`],
    ['an alias in single quotes', sql`SELECT (SELECT MIN(x.price_current) FROM price_snapshots x WHERE x.game_id = p.game_id) FROM price_snapshots 'p'`],
    ['an alias after a comment', sql`SELECT (SELECT MIN(x.price_current) FROM price_snapshots x WHERE x.game_id = p.game_id) FROM price_snapshots /* all */ p`],
    ['an alias after a mark that SQLite skips', sql`SELECT (SELECT MIN(x.price_current) FROM price_snapshots x WHERE x.game_id = games.game_id) FROM price_snapshots \ufeffgames`],
    ['an alias that is the word as', sql`SELECT (SELECT MIN(x.price_current) FROM price_snapshots x WHERE x.game_id = "as".game_id), (SELECT COUNT(*) FROM games AS "as") FROM price_snapshots "as"`],
    ['price rows from a UNION ALL', sql`WITH u AS MATERIALIZED (SELECT g.id AS game_id FROM games g UNION ALL SELECT p.game_id FROM price_snapshots p) SELECT ${pick(sql`u.game_id`)} FROM u`],
    ['price rows with a window function', sql`SELECT ${pick(sql`w.game_id`)} FROM (SELECT p.game_id, ROW_NUMBER() OVER (PARTITION BY p.game_id ORDER BY p.snapshot_date) AS n FROM price_snapshots p) w WHERE w.n < 5`],
    ['price rows from one built list used twice', sql`WITH history AS MATERIALIZED (SELECT * FROM price_snapshots) SELECT (SELECT COUNT(*) FROM history h), ${pick(sql`q.game_id`)} FROM history q`],
    // Harmless, one row per game, but the plan does not say how many rows a list is reduced to.
    ['a join with the newest day of each game', sql`SELECT p.id FROM (SELECT game_id, MAX(snapshot_date) AS day FROM price_snapshots GROUP BY game_id) n
      JOIN price_snapshots p ON p.game_id = n.game_id AND p.snapshot_date = n.day`],
  ])('finds %s', (_what, statement) => {
    expect(lookups(statement)).toHaveLength(1);
  });

  it.each<[string, SQL]>([
    ['one pick per game in a list', sql`SELECT * FROM price_snapshots p WHERE p.id IN (SELECT ${pick(sql`g.id`)} FROM games g)`],
    ['one pick per game in a join', sql`SELECT * FROM games g JOIN price_snapshots p ON p.id = ${pick(sql`g.id`)}`],
    ['one pick per game, built before the price join', sql`WITH cur AS MATERIALIZED (SELECT g.id AS game_id, ${pick(sql`g.id`)} AS current_id FROM games g)
      SELECT cur.current_id, p.id FROM cur JOIN price_snapshots p ON p.game_id = cur.game_id`],
    ['the row of one pick per game, in the columns', sql`SELECT (SELECT p.price_current FROM price_snapshots p WHERE p.id = ${pick(sql`g.id`)}) FROM games g`],
    ['a lookup of the game by its key for each price row', sql`SELECT p.id FROM price_snapshots p WHERE ${queries.currentLinkSql(sql`p`)}`],
    ['a price lookup that runs once', sql`SELECT * FROM price_snapshots p WHERE p.price_current > (SELECT AVG(x.price_current) FROM price_snapshots x)`],
    ['a list built from price rows, read once', sql`WITH history AS MATERIALIZED (SELECT * FROM price_snapshots) SELECT * FROM history`],
    ['a join with the one price row found by its id', sql`SELECT COUNT(*) FROM price_snapshots p CROSS JOIN price_snapshots x ON x.game_id = p.game_id WHERE p.id = 5`],
    ['a join that looks up one price row by its id', sql`SELECT COUNT(*) FROM price_snapshots p CROSS JOIN price_snapshots x ON x.id = p.id + 1 WHERE p.id IN (SELECT y.id FROM price_snapshots y WHERE y.discount_percent > 0)`],
    ['one price row by its id that must also be in a list', sql`SELECT COUNT(*) FROM price_snapshots p CROSS JOIN price_snapshots x ON x.id = p.id + 1 WHERE +x.id IN (SELECT y.id FROM price_snapshots y WHERE y.discount_percent > 0)`],
    ['the price rows of each game, by a list of their ids', sql`SELECT COUNT(*) FROM games g CROSS JOIN price_snapshots p WHERE p.id IN (SELECT y.id FROM price_snapshots y WHERE y.game_id = g.id)`],
    ['one price row beside a list of games', sql`SELECT COUNT(*) FROM price_snapshots p CROSS JOIN games g CROSS JOIN price_snapshots x ON x.game_id = g.id
      WHERE p.id = 5 AND g.id IN (SELECT y.game_id FROM price_snapshots y WHERE y.discount_percent > 0)`],
    ['texts with spaces and quotes', sql`SELECT p.id FROM price_snapshots p WHERE p.currency IN ('games USING fake', 'it''s "x y"', '') OR p.currency LIKE '% %'`],
  ])('accepts %s', (_what, statement) => {
    expect(lookups(statement)).toEqual([]);
  });

  it('checks a statement that writes the table in capitals', async () => {
    const slow = sql`SELECT (SELECT MIN(X.price_current) FROM PRICE_SNAPSHOTS X WHERE X.game_id = P.game_id) FROM PRICE_SNAPSHOTS P`;
    expect(await check(() => testDb.all(slow))).toEqual({ steps: [{ steps: ['X (game_id=?) per row of P (every row)'], statements: 1 }], priceStatements: 1 });
  });

  const lowOf = (alias: string) => `(SELECT MIN(x.price_current) FROM price_snapshots x WHERE x.game_id = ${alias}.game_id)`;
  it.each<[string, string]>([
    ['with a word of the plan', '"games USING fake"'],
    ['with a join of the plan', '"games LEFT-JOIN"'],
    ['in backticks', '`games USING fake`'],
    ['in brackets', '[games USING fake]'],
    ['in single quotes', "'games USING fake'"],
    ['with a double quote inside', '"games ""USING fake"'],
    ['with a space', '"price row"'],
    ['without a letter', '""'],
  ])('fails on an alias %s', (_what, alias) => {
    const message = `The quoted name ${alias} is not one plain word, so the plan cannot be read. Write it as one plain word (letters, digits, underscore), such as price_row, in: SELECT`;
    expect(() => lookups(sql.raw(`SELECT ${lowOf(alias)} FROM price_snapshots AS ${alias}`))).toThrow(message);
    expect(() => lookups(sql.raw(`SELECT ${lowOf(alias)} FROM price_snapshots ${alias}`))).toThrow(message);
  });

  it.each<[string, string, RegExp]>([
    ['the name of a WITH list', `WITH "games USING fake" AS MATERIALIZED (SELECT * FROM price_snapshots) SELECT ${lowOf('"games USING fake"')} FROM "games USING fake"`, /The quoted name "games USING fake" is not/],
    ['a name after a comment with a line mark', `SELECT -- \r '\n ${lowOf('"games USING fake"')} FROM price_snapshots "games USING fake" -- '`, /The quoted name "games USING fake" is not/],
    ['a table in round brackets', `SELECT ${lowOf('games')} FROM (price_snapshots) AS games`, /"price_snapshots" stands in round brackets/],
    ['the same, with its schema', `SELECT ${lowOf('games')} FROM (main.price_snapshots) games`, /"price_snapshots" stands in round brackets/],
    ['a name that is half a character pair', `SELECT ${lowOf('\ud800')}, (SELECT COUNT(*) FROM games \ufffd) FROM price_snapshots \ud800`, /Half a character pair/],
    ['a step without a name', 'SELECT 1', /The plan step "SCAN CONSTANT ROW" has no name/],
  ])('fails on %s', (_what, statement, message) => {
    expect(() => lookups(sql.raw(statement))).toThrow(message);
  });

  it('fails on a name it does not know, and says which and where', () => {
    expect(() => lookups(sql`SELECT value FROM json_each('[1]')`)).toThrow(/reads "json_each", .* in: SELECT value FROM json_each/);
  });
});
