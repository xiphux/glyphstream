import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * CI tests on the Node in .node-version, and the image ships the one the
 * Dockerfile names. An update of only one of them would test a runtime that
 * production does not run.
 */
const ROOT = join(import.meta.dirname, '..', '..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');
const unique = (text: string, pattern: RegExp) => [
	...new Set([...text.matchAll(pattern)].map((match) => match[1])),
];

describe('one Node major everywhere', () => {
	const major = read('.node-version').trim();

	it('is a major alone, which follows its newest release as the image does', () => {
		expect(major).toMatch(/^\d+$/);
	});

	it.each([
		['the image', 'Dockerfile', /^FROM node:(\d+)-alpine/gm],
		['the bundles built with esbuild', 'package.json', /--target=node(\d+)/g],
		['the floor in devEngines', 'package.json', /"version": ">=(\d+)\./g],
	])('is what %s uses', (_what, file, pattern) => {
		expect(unique(read(file), pattern)).toEqual([major]);
	});

	it('is what every CI job sets up', () => {
		const ci = read('.github/workflows/ci.yml');
		const setups = ci.match(/uses: actions\/setup-node@/g) ?? [];
		expect(setups.length).toBeGreaterThan(0);
		expect(ci.match(/node-version-file: \.node-version$/gm)).toHaveLength(setups.length);
	});
});
