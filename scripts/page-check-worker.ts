/**
 * The process that runs the page queries. scripts/build-page-check.mjs bundles
 * it with the query code, and scripts/page-check.mjs starts it, limits it and
 * prints its report. The one argument is the process id of that starter; without
 * it, or once that process is no longer the parent, nothing more is read.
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
}, process.argv[2]);
process.exit(passed ? 0 : 1);
