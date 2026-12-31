import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parse } from 'yaml';

/**
 * The dependency audit is the only thing between an auto-merged update and a
 * serious advisory. xiphux/workflows tests the audit itself, which fails on
 * most mistakes in the workflow: a shallow checkout, a missing permission, a
 * misspelled job. Pinned here is what would let changes through unaudited:
 *
 * - Skipping it, or letting it fail softly. The other checks may skip when the
 *   content already passed (`gate`); the audit may not, since advisories are
 *   published while content stands still.
 * - Renaming the job. Branch protection requires the audit by the check name
 *   GitHub reports, so a rename has to be matched there.
 * - Narrowing it to production dependencies, or taking its baseline from a job
 *   that does not audit.
 */

type Step = {
	name?: string;
	uses?: string;
	if?: string;
	with?: Record<string, unknown>;
	'continue-on-error'?: boolean | string;
};
type Job = {
	name?: string;
	if?: string;
	needs?: string | string[];
	steps?: Step[];
	'continue-on-error'?: boolean | string;
};

const { jobs } = parse(
	readFileSync(path.join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8'),
) as { jobs: Record<string, Job> };
const job = jobs['checks'];
const steps = job?.steps ?? [];

describe('the dependency audit', () => {
	const audit = steps.findIndex((step) =>
		step.uses?.startsWith('xiphux/workflows/audit-dependencies@'),
	);

	it('is a step of the checks job', () => {
		expect(audit).toBeGreaterThan(0);
	});

	it('covers every dependency, against a baseline that was audited', () => {
		expect(steps[audit]?.with).toEqual({ workflows: 'ci.yml docker.yml' });
	});

	it('reports under the name branch protection requires', () => {
		expect(job?.name).toBe('Checks');
	});

	it('never skips, and never fails quietly', () => {
		expect(job?.needs).toBeUndefined();
		expect(job?.if).toBeUndefined();
		expect(job?.['continue-on-error']).toBeUndefined();
		for (const step of steps.slice(0, audit + 1)) {
			expect(step.if, step.name).toBeUndefined();
			expect(step['continue-on-error'], step.name).toBeUndefined();
		}
	});
});
