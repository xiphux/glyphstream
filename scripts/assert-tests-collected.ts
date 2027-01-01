/**
 * Fails unless the test runner picked up every test file on disk.
 *
 *   node scripts/assert-tests-collected.ts <report.json> <glob>...
 *
 * The report is Vitest's or Playwright's, from their `json` reporter. A run
 * that finds no files fails by itself, but one that finds fewer than exist is
 * green with less checked, and Renovate merges updates of both runners on a
 * green run. Globs are relative to the current directory.
 */
import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

interface VitestReport {
	testResults: { name: string }[];
}
interface PlaywrightReport {
	config: { rootDir: string };
	suites: { file: string }[];
}

function filesIn(report: VitestReport | PlaywrightReport): string[] {
	return 'testResults' in report
		? report.testResults.map(({ name }) => resolve(name))
		: report.suites.map(({ file }) => resolve(report.config.rootDir, file));
}

const [reportPath, ...patterns] = process.argv.slice(2);
if (!reportPath || patterns.length === 0) {
	console.error('usage: assert-tests-collected.ts <report.json> <glob>...');
	process.exit(2);
}

const collected = new Set(filesIn(JSON.parse(readFileSync(reportPath, 'utf8'))));
const onDisk = globSync(patterns).map((file) => resolve(file));
if (onDisk.length === 0) {
	console.error(`No test files match ${patterns.join(', ')}.`);
	process.exit(1);
}

const missed = onDisk.filter((file) => !collected.has(file));
if (missed.length > 0) {
	console.error(`${missed.length} of ${onDisk.length} test files were not picked up:`);
	for (const file of missed) console.error(`  ${file}`);
	process.exit(1);
}
console.log(`All ${onDisk.length} test files were picked up.`);
