/**
 * The process that runs the page queries. scripts/build-page-check.mjs bundles
 * it with the query code, and scripts/page-check.mjs starts it, limits it and
 * prints its report.
 */

import { writeSync } from 'node:fs';
import { getConfig } from '@/lib/config';
import { runPageCheck } from '@/lib/pageCheck';

// The report has its own pipe, so nothing the app code prints can end up in it.
// Written synchronously: the next query blocks this process, and a killed one
// must already have said which read it was in.
const REPORT_FD = 3;

const passed = runPageCheck(getConfig().databaseUrl, (line) => {
  writeSync(REPORT_FD, `${line}\n`);
});
process.exit(passed ? 0 : 1);
