import { readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, posix, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { PAGE_READS } from '@/lib/pageCheck';
import packageJson from '../../../package.json';
import { DASHBOARD_READS } from './dashboard';
import { LIBRARY_READS } from './library';

const FRONT_PAGE = 'src/app/(app)/page.tsx';
const LIBRARY_PAGE = 'src/app/(app)/library/page.tsx';
const DATABASE = ['src/lib/db/index.ts', 'src/lib/db/queries.ts'];

/** Packages that open a database file themselves, with whatever path follows the name. */
const DRIVER = /^(better-sqlite3|(node:)?sqlite|drizzle-orm\/better-sqlite3)(\/|$)/;

/**
 * The two pages and every file Next renders around them, by its naming
 * convention. A folder that starts with @ is a slot, rendered beside the page.
 */
const ENTRY =
  /^src\/app\/(\(app\)\/)?(library\/)?(@[^/]+\/(.+\/)?)?(page|default|layout|template|loading|error|global-error|not-found|forbidden|unauthorized)\.[jt]sx?$/;

/**
 * What the pages and the check take from the shared lists, as `<file>#<name>`.
 * Any other name, and any of these names from another file, is followed like
 * the rest.
 */
const LISTED = [
  'src/lib/pageReads/dashboard.ts#DASHBOARD_READS',
  'src/lib/pageReads/dashboard.ts#readDashboard',
  'src/lib/pageReads/library.ts#LIBRARY_READS',
  'src/lib/pageReads/library.ts#LIBRARY_PAGE_SIZE',
  'src/lib/pageReads/library.ts#libraryFilters',
];

/**
 * Imports that lead to the database outside the lists, with the reason each is
 * accepted: `<importing file> -> <imported file>#<name>`. An entry covers that
 * one name only, and one that matches nothing fails the test.
 */
const EXCEPTIONS: Record<string, string> = {
  'src/app/(app)/layout.tsx -> src/lib/auth-helpers.ts#getSession':
    'The session lookup needs the cookies of a request, which the check does not have.',
  'src/app/(app)/page.tsx -> src/lib/auth-helpers.ts#getSession':
    'The session lookup needs the cookies of a request, which the check does not have.',
  'src/app/(app)/library/page.tsx -> src/lib/auth-helpers.ts#getSession':
    'The session lookup needs the cookies of a request, which the check does not have.',
  'src/app/(app)/page.tsx -> src/lib/onboarding/state.ts#getOnboardingState':
    'Decides on the onboarding redirect before the reads. The checklist read runs the same query.',
  'src/app/(app)/page.tsx -> src/lib/db/queries.ts#getUserGameCount':
    'Decides on the onboarding redirect before the reads. The checklist read runs the same query.',
  'src/app/(app)/page.tsx -> src/lib/onboarding/state.ts#updateOnboardingState':
    'Writes, once per upgraded account. The check is read-only.',
};

/** Source text by path from the repository root. */
type Sources = Map<string, string>;

/** Every file under src, listed from disk so that a path must match in upper and lower case too. */
function readSources(): Sources {
  const root = process.cwd();
  return new Map(
    readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [relative(root, path), readFileSync(path, 'utf8')]),
  );
}

/** `path` is null when it is not written out; `names` is `['*']` for a whole module. */
interface Import {
  path: string | null;
  names: string[];
}

function valueNames(elements: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[]): string[] {
  if (elements.length === 0) return ['*'];
  return elements.filter((element) => !element.isTypeOnly).map((element) => (element.propertyName ?? element.name).text);
}

function importedNames(clause: ts.ImportClause | undefined): string[] {
  if (!clause) return ['*'];
  if (clause.isTypeOnly) return [];
  const names = clause.name ? ['default'] : [];
  if (!clause.namedBindings) return names;
  return [...names, ...(ts.isNamedImports(clause.namedBindings) ? valueNames(clause.namedBindings.elements) : ['*'])];
}

function exportedNames(node: ts.ExportDeclaration): string[] {
  if (node.isTypeOnly) return [];
  return node.exportClause && ts.isNamedExports(node.exportClause) ? valueNames(node.exportClause.elements) : ['*'];
}

/** Every import of a value in a file, whatever its form. */
function importsOf(source: ts.SourceFile): Import[] {
  const found: Import[] = [];
  const add = (path: ts.Node | undefined, names: string[]) => {
    if (names.length > 0) found.push({ path: path && ts.isStringLiteralLike(path) ? path.text : null, names });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      add(node.moduleSpecifier, importedNames(node.importClause));
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      add(node.moduleSpecifier, exportedNames(node));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, node.isTypeOnly ? [] : ['*']);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        add(node.arguments[0], ['*']);
        node.arguments.forEach((argument) => visit(argument));
        return;
      }
    } else if (ts.isIdentifier(node) && ['require', 'createRequire', 'getBuiltinModule'].includes(node.text)) {
      // Not called by its own name here, so what it loads cannot be told.
      add(undefined, ['*']);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function isClientModule(source: ts.SourceFile): boolean {
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) return false;
    if (statement.expression.text === 'use client') return true;
  }
  return false;
}

/**
 * Whether a file declares this name itself, as an exported variable or function.
 * A listed name that is only re-exported is not declared, so its file is followed.
 * Nor is one marked `declare`: that is a type only, and the code can come from an
 * `export *` beside it.
 * What a declared one contains is trusted and not looked at: a read added inside
 * readDashboard passes, and so does `export const readDashboard = imported`.
 */
function declaresExport(file: string, name: string, sources: Sources): boolean {
  const source = ts.createSourceFile(file, sources.get(file) ?? '', ts.ScriptTarget.Latest);
  return source.statements.some((statement) => {
    if (!ts.isVariableStatement(statement) && !ts.isFunctionDeclaration(statement)) return false;
    const has = (kind: ts.SyntaxKind) => statement.modifiers?.some((modifier) => modifier.kind === kind) ?? false;
    // A default export is not exported under its own name.
    if (!has(ts.SyntaxKind.ExportKeyword) || has(ts.SyntaxKind.DefaultKeyword)) return false;
    if (has(ts.SyntaxKind.DeclareKeyword)) return false;
    const declared: (ts.DeclarationName | undefined)[] = ts.isFunctionDeclaration(statement)
      ? [statement.name]
      : statement.declarationList.declarations.map((declaration) => declaration.name);
    return declared.some((own) => own !== undefined && ts.isIdentifier(own) && own.text === name);
  });
}

const CODE = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

/** The file an import path names, or null when that is not exactly one file under src. */
function resolveInSrc(path: string, from: string, sources: Sources): string | null {
  if (!path.startsWith('@/') && !path.startsWith('.')) return null;
  const base = path.startsWith('@/') ? posix.join('src', path.slice(2)) : posix.join(posix.dirname(from), path);
  const candidates = [base, ...CODE.flatMap((extension) => [`${base}${extension}`, `${base}/index${extension}`])];
  const files = candidates.filter((candidate) => sources.has(candidate));
  return files.length === 1 ? files[0] : null;
}

function isPackage(path: string): boolean {
  const name = path.split('/').slice(0, path.startsWith('@') ? 2 : 1).join('/');
  return isBuiltin(path) || Object.hasOwn(packageJson.dependencies, name);
}

/**
 * Follows the imports of a file through its server modules. Returns each way to
 * the database that is neither listed nor an exception, each import that cannot
 * be followed, and the exceptions it met.
 */
function followImports(entry: string, sources: Sources, exceptions: Record<string, string> = {}) {
  const problems: string[] = [];
  const usedExceptions = new Set<string>();
  const seen = new Set<string>();

  const visit = (file: string, chain: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = sources.get(file);
    if (text === undefined) throw new Error(`${file} does not exist`);
    if (!CODE.includes(posix.extname(file))) return;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    if (isClientModule(source)) return;

    for (const { path, names } of importsOf(source)) {
      if (path === null) {
        problems.push(`${chain}: loads a module whose path is not written out`);
        continue;
      }
      if (DRIVER.test(path)) {
        problems.push(`${chain} -> ${path} (${names.join(', ')})`);
        continue;
      }
      if (isPackage(path)) continue;
      const target = resolveInSrc(path, file, sources);
      if (target === null) {
        problems.push(`${chain}: cannot resolve '${path}'`);
        continue;
      }
      const around = names.filter((name) => {
        if (LISTED.includes(`${target}#${name}`) && declaresExport(target, name, sources)) return false;
        const key = `${file} -> ${target}#${name}`;
        if (!Object.hasOwn(exceptions, key)) return true;
        usedExceptions.add(key);
        return false;
      });
      if (around.length === 0) continue;
      const next = `${chain} -> ${target}`;
      if (DATABASE.includes(target)) problems.push(`${next} (${around.join(', ')})`);
      else visit(target, next);
    }
  };

  visit(entry, entry);
  return { problems, usedExceptions: [...usedExceptions] };
}

function entryFiles(sources: Sources): string[] {
  return [...sources.keys()].filter((file) => ENTRY.test(file)).sort();
}

// A read made anywhere else is one the check after a deploy never times. If this
// fails, move the read into src/lib/pageReads.
describe('the pages read the database only through their shared list', () => {
  const sources = readSources();

  it('front page', () => {
    expect(followImports(FRONT_PAGE, sources, EXCEPTIONS).problems).toEqual([]);
  });

  it('library', () => {
    expect(followImports(LIBRARY_PAGE, sources, EXCEPTIONS).problems).toEqual([]);
    const used = [...(sources.get(LIBRARY_PAGE) ?? '').matchAll(/LIBRARY_READS\.(\w+)\(/g)].map(([, name]) => name);
    expect(used.sort()).toEqual(Object.keys(LIBRARY_READS).sort());
  });

  it('the root layout and any other file around them', () => {
    const around = entryFiles(sources).filter((file) => file !== FRONT_PAGE && file !== LIBRARY_PAGE);
    expect(around).toContain('src/app/layout.tsx');
    expect(around).toContain('src/app/(app)/layout.tsx');
    expect(around.flatMap((file) => followImports(file, sources, EXCEPTIONS).problems)).toEqual([]);
  });

  it('every exception is still needed', () => {
    const used = entryFiles(sources).flatMap((file) => followImports(file, sources, EXCEPTIONS).usedExceptions);
    expect(used.sort()).toEqual(Object.keys(EXCEPTIONS).sort());
  });
});

it('starts at the pages and at every file Next renders around them, and at no other', () => {
  const around = [
    'src/app/(app)/@panel/default.tsx',
    'src/app/(app)/@panel/recent/page.tsx',
    'src/app/(app)/error.tsx',
    'src/app/(app)/layout.tsx',
    'src/app/(app)/library/@panel/page.tsx',
    'src/app/(app)/library/layout.tsx',
    'src/app/(app)/library/loading.js',
    'src/app/(app)/library/page.tsx',
    'src/app/(app)/not-found.tsx',
    'src/app/(app)/page.tsx',
    'src/app/(app)/template.tsx',
    'src/app/@panel/default.tsx',
    'src/app/@panel/recent/page.tsx',
    'src/app/error.tsx',
    'src/app/layout.tsx',
    'src/app/library/@panel/page.tsx',
    'src/app/library/layout.tsx',
    'src/app/library/loading.js',
    'src/app/library/page.tsx',
    'src/app/not-found.tsx',
    'src/app/page.tsx',
    'src/app/template.tsx',
  ];
  const others = [
    'src/app/(app)/layout.test.tsx',
    'src/app/(app)/library/pending-prices/page.tsx',
    'src/app/(app)/settings/layout.tsx',
    'src/app/(other)/layout.tsx',
    'src/app/(other)/library/page.tsx',
    'src/app/layout.test.tsx',
    'src/app/library/pending-prices/page.tsx',
    'src/app/settings/layout.tsx',
    'src/components/layout.tsx',
  ];
  expect(entryFiles(new Map([...others, ...around].map((file) => [file, ''])))).toEqual(around);
});

describe('following the imports of a page', () => {
  const QUERIES = 'src/lib/db/queries.ts';
  /** One export with a listed name and one without, both reading the database. */
  const SHARED_LIST = `import { read } from '@/lib/db/queries';
export const readDashboard = () => read();
export const readMore = () => read();`;

  function follow(page: string, others: Record<string, string> = {}, exceptions?: Record<string, string>) {
    const sources = new Map(Object.entries({ ...others, [FRONT_PAGE]: page }));
    for (const file of DATABASE) sources.set(file, '');
    return followImports(FRONT_PAGE, sources, exceptions);
  }

  it.each([
    ['a relative path', `import { read } from '../../lib/db/queries';`, 'read'],
    ['the alias', `import { read } from '@/lib/db/queries';`, 'read'],
    ['double quotes', `import { read } from "@/lib/db/queries";`, 'read'],
    ['several lines', `import {\n  read,\n  other as renamed,\n} from '@/lib/db/queries';`, 'read, other'],
    ['a value beside a type', `import { type Row, read } from '@/lib/db/queries';`, 'read'],
    ['a default import', `import read from '@/lib/db/queries';`, 'default'],
    ['a namespace import', `import * as queries from '@/lib/db/queries';`, '*'],
    ['an import without names', `import '@/lib/db/queries';`, '*'],
    ['an import with empty braces', `import {} from '@/lib/db/queries';`, '*'],
    ['a dynamic import', `const load = () => import('@/lib/db/queries');`, '*'],
    ['a dynamic import in backticks', 'const load = () => import(`@/lib/db/queries`);', '*'],
    ['require', `const { read } = require('@/lib/db/queries');`, '*'],
    ['require inside another import', `const load = () => import('react', require('@/lib/db/queries'));`, '*'],
    ['import with require', `import queries = require('@/lib/db/queries');`, '*'],
    ['a named re-export', `export { read } from '@/lib/db/queries';`, 'read'],
    ['a full re-export', `export * from '@/lib/db/queries';`, '*'],
    ['a client directive that is not at the top', `import { read } from '@/lib/db/queries';\n'use client';`, 'read'],
  ])('finds the database through %s', (_form, page, names) => {
    expect(follow(page).problems).toEqual([`${FRONT_PAGE} -> ${QUERIES} (${names})`]);
  });

  it('finds the database through its index file', () => {
    expect(follow(`import { getDb } from '@/lib/db';`).problems).toEqual([
      `${FRONT_PAGE} -> src/lib/db/index.ts (getDb)`,
    ]);
  });

  it.each([
    ['better-sqlite3', `import Database from 'better-sqlite3';`, 'default'],
    ['better-sqlite3/lib/database', `const open = () => import('better-sqlite3/lib/database');`, '*'],
    ['node:sqlite', `const { DatabaseSync } = require('node:sqlite');`, '*'],
    ['sqlite', `export * from 'sqlite';`, '*'],
    ['drizzle-orm/better-sqlite3', `import { drizzle } from "drizzle-orm/better-sqlite3";`, 'drizzle'],
    ['drizzle-orm/better-sqlite3/driver', `import { drizzle } from 'drizzle-orm/better-sqlite3/driver';`, 'drizzle'],
  ])('finds a database opened with %s behind a server module', (driver, reads, names) => {
    expect(follow(`import '@/lib/reads';`, { 'src/lib/reads.ts': reads }).problems).toEqual([
      `${FRONT_PAGE} -> src/lib/reads.ts -> ${driver} (${names})`,
    ]);
  });

  it('finds the database behind a module that re-exports it', () => {
    const others = { 'src/lib/reads.ts': `export { read } from './db/queries';` };
    expect(follow(`import { read } from '@/lib/reads';`, others).problems).toEqual([
      `${FRONT_PAGE} -> src/lib/reads.ts -> ${QUERIES} (read)`,
    ]);
  });

  it('finds the database behind a server component', () => {
    const card = `import { read } from '@/lib/db/queries';\nexport const Card = () => <p>{read()}</p>;`;
    expect(follow(`import { Card } from '@/components/Card';`, { 'src/components/Card.tsx': card }).problems).toEqual([
      `${FRONT_PAGE} -> src/components/Card.tsx -> ${QUERIES} (read)`,
    ]);
  });

  it('stops at a client component', () => {
    const chart = `// Chart\n'use client';\nimport { read } from '@/lib/db/queries';`;
    expect(follow(`import { Chart } from '@/components/Chart';`, { 'src/components/Chart.tsx': chart }).problems).toEqual([]);
  });

  it.each([
    ['import type', `import type { Row } from '@/lib/db/queries';`],
    ['names all marked type', `import { type Row, type Other } from '@/lib/db/queries';`],
    ['export type', `export type { Row } from '@/lib/db/queries';`],
    ['a type taken from an import', `type Row = import('@/lib/db/queries').Row;`],
    ['import type with require', `import type queries = require('@/lib/db/queries');`],
    ['a type from the driver', `import type Database from 'better-sqlite3';`],
  ])('does not count %s', (_form, page) => {
    expect(follow(page).problems).toEqual([]);
  });

  it('accepts the shared list, but not another export beside it', () => {
    const others = { 'src/lib/pageReads/dashboard.ts': SHARED_LIST };
    expect(follow(`import { readDashboard } from '@/lib/pageReads/dashboard';`, others).problems).toEqual([]);
    expect(follow(`import { readMore } from '@/lib/pageReads/dashboard';`, others).problems).toEqual([
      `${FRONT_PAGE} -> src/lib/pageReads/dashboard.ts -> ${QUERIES} (read)`,
    ]);
  });

  it.each([
    ['another export renamed to a listed name', `import { readMore as readDashboard } from '@/lib/pageReads/dashboard';`],
    ['the whole module', `import * as dashboard from '@/lib/pageReads/dashboard';`],
  ])('does not accept %s from the shared list', (_what, page) => {
    expect(follow(page, { 'src/lib/pageReads/dashboard.ts': SHARED_LIST }).problems).toEqual([
      `${FRONT_PAGE} -> src/lib/pageReads/dashboard.ts -> ${QUERIES} (read)`,
    ]);
  });

  it.each([
    ['another module in the same folder', 'lib/pageReads/extra'],
    ['the other shared list', 'lib/pageReads/library'],
    ['a module outside the folder', 'lib/extra'],
  ])('does not accept a listed name from %s', (_where, path) => {
    const page = `import { readDashboard } from '@/${path}';`;
    expect(follow(page, { [`src/${path}.ts`]: SHARED_LIST }).problems).toEqual([
      `${FRONT_PAGE} -> src/${path}.ts -> ${QUERIES} (read)`,
    ]);
  });

  it.each([
    ['passed on by name', `export { readDashboard } from '@/lib/reads';`],
    ['passed on under a new name', `export { read as readDashboard } from '@/lib/reads';`],
    ['passed on as a namespace', `export * as readDashboard from '@/lib/reads';`],
    ['passed on with everything else', `export * from '@/lib/reads';`],
    ['imported and exported again', `import { readDashboard } from '@/lib/reads';\nexport { readDashboard };`],
    ['unpacked from an import', `import * as reads from '@/lib/reads';\nexport const { readDashboard } = reads;`],
    [
      'passed on beside an export of the file itself',
      `export { readDashboard } from '@/lib/reads';\nexport const readMore = () => [];`,
    ],
    [
      'passed on beside a private function of that name',
      `export { readDashboard } from '@/lib/reads';\nfunction readDashboard() {}`,
    ],
    [
      'passed on beside a default function of that name',
      `export { readDashboard } from '@/lib/reads';\nexport default function readDashboard() {}`,
    ],
    [
      'passed on beside a type-only function of that name',
      `export * from '@/lib/reads';\nexport declare function readDashboard(userId: string): unknown;`,
    ],
    [
      'passed on beside a type-only constant of that name',
      `export * from '@/lib/reads';\nexport declare const readDashboard: (userId: string) => unknown;`,
    ],
  ])('does not accept a listed name that is %s', (_how, dashboard) => {
    const others = { 'src/lib/pageReads/dashboard.ts': dashboard, 'src/lib/reads.ts': `import '@/lib/db/queries';` };
    expect(follow(`import { readDashboard } from '@/lib/pageReads/dashboard';`, others).problems).toEqual([
      `${FRONT_PAGE} -> src/lib/pageReads/dashboard.ts -> src/lib/reads.ts -> ${QUERIES} (*)`,
    ]);
  });

  it.each(['./missing', '@/lib/missing', 'src/lib/db/queries', '#db', 'reads', '@/lib/DB/queries'])(
    'fails on %s, which names no file or package',
    (path) => {
      expect(follow(`import { read } from '${path}';`, { 'src/app/reads.ts': '' }).problems).toEqual([
        `${FRONT_PAGE}: cannot resolve '${path}'`,
      ]);
    },
  );

  it('fails on a path that names two files', () => {
    const others = { 'src/lib/reads.ts': '', 'src/lib/reads/index.ts': '' };
    expect(follow(`import { read } from '@/lib/reads';`, others).problems).toEqual([
      `${FRONT_PAGE}: cannot resolve '@/lib/reads'`,
    ]);
  });

  it.each([
    ['a computed import', 'const load = (name: string) => import(`@/lib/${name}`);'],
    ['a computed require', `const load = (name: string) => require('@/lib/' + name);`],
    ['require under another name', `const load = require;`],
    ['createRequire', `const load = nodeModule.createRequire(import.meta.url);`],
    ['getBuiltinModule', `const sqlite = process.getBuiltinModule('node:sqlite');`],
  ])('fails on %s', (_form, page) => {
    expect(follow(page).problems).toEqual([`${FRONT_PAGE}: loads a module whose path is not written out`]);
  });

  it('passes over packages and files that are not code', () => {
    const page = `import Link from 'next/link';\nimport { sql } from 'drizzle-orm';\nimport { join } from 'node:path';\nimport './page.css';`;
    expect(follow(page, { 'src/app/(app)/page.css': `import '@/lib/db/queries';` }).problems).toEqual([]);
  });

  it('ends when modules import each other', () => {
    const others = { 'src/lib/a.ts': `import './b';`, 'src/lib/b.ts': `import './a';` };
    expect(follow(`import '@/lib/a';`, others).problems).toEqual([]);
  });

  it('applies an exception to its own name only, and reports which ones it met', () => {
    const met = `${FRONT_PAGE} -> ${QUERIES}#read`;
    const exceptions = { [met]: 'known', [`${FRONT_PAGE} -> ${QUERIES}#gone`]: 'no longer imported' };
    expect(follow(`import { read, other } from '@/lib/db/queries';`, {}, exceptions)).toEqual({
      problems: [`${FRONT_PAGE} -> ${QUERIES} (other)`],
      usedExceptions: [met],
    });
  });
});

it('the check runs every read of both lists, in the order the pages run them', () => {
  expect(PAGE_READS.map(([name]) => name)).toEqual([
    ...Object.keys(DASHBOARD_READS).map((name) => `dashboard.${name}`),
    ...Object.keys(LIBRARY_READS).map((name) => `library.${name}`),
  ]);
});
