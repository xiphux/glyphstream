import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

/**
 * ci.yml's check jobs may skip, on main and on a release tag, when `gate`
 * finds that this content has already gone green. So `gate` is the only thing
 * standing between a commit and an image that verified nothing — docker.yml
 * runs `build` behind `needs: tests`, and nothing else re-checks.
 *
 * Two properties keep that honest, and both are asserted here rather than
 * left to the comments.
 *
 * First, nothing but `gate` decides to skip: every check job's condition
 * defers to it and says nothing of its own about refs, events or paths.
 *
 * Second, a red check must stop the build. `needs: test` does that — any
 * job in the called workflow going red fails it, including one nobody
 * remembered to wire up. But a workflow is not failed by a job that SKIPS,
 * nor by one that goes red under `continue-on-error`, so a check of either
 * shape would sail straight past that guarantee.
 */

const WORKFLOWS = join(import.meta.dirname, '..', '..', '.github', 'workflows');

interface Step {
	id?: string;
	if?: string;
	name?: string;
	uses?: string;
	with?: Record<string, unknown>;
	run?: string;
	'continue-on-error'?: boolean;
}

interface Job {
	if?: string;
	needs?: string | string[];
	'continue-on-error'?: boolean;
	outputs?: Record<string, string>;
	permissions?: Record<string, string>;
	steps?: Step[];
}

const load = (file: string) =>
	(
		parse(readFileSync(join(WORKFLOWS, file), 'utf8')) as {
			jobs: Record<string, Job>;
		}
	).jobs;

describe('an inherited pass cannot be faked', () => {
	const jobs = load('ci.yml');

	// The one condition a check job may carry: skip iff the gate reported a
	// pass. Deciding WHEN that is legitimate belongs to `gate` alone.
	const GATE_SKIP = "${{ !cancelled() && needs.gate.outputs.passed != 'true' }}";

	// The one exception runs the other way: the `checks` job, which carries the
	// dependency audit, never skips, because an audit's answer changes while the
	// content stands still. It carries no condition at all, and that is pinned
	// too (see ci.yml).
	const NEVER_SKIPS = ['checks'];

	const checks = Object.keys(jobs).filter((name) => name !== 'gate' && !NEVER_SKIPS.includes(name));

	it.each(NEVER_SKIPS)('always runs %s', (name) => {
		expect(jobs[name]).toBeDefined();
		expect(jobs[name]?.if).toBeUndefined();
		expect(jobs[name]?.['continue-on-error'] ?? false).toBe(false);
	});

	it('has check jobs to guard', () => {
		// Without this the suite passes vacuously if the jobs are renamed or the
		// `jobs:` key changes shape — green from a rule that matches nothing.
		expect(checks.length).toBeGreaterThan(0);
	});

	it.each(checks)('cannot let %s pass without running it', (name) => {
		expect(jobs[name]?.if).toBe(GATE_SKIP);
		expect(jobs[name]?.['continue-on-error'] ?? false).toBe(false);
	});

	it.each(checks)('does not let a step in %s fail quietly', (name) => {
		// The job-level key is the obvious way to report an unearned pass; a
		// step-level one is the easy way, and leaves the job green over a red
		// check. `gate` is the one legitimate use here and is outside `checks`.
		const offenders = (jobs[name]?.steps ?? [])
			.map((step, i) => ({
				step,
				label: step.name ?? step.uses ?? `step ${i}`,
			}))
			.filter(({ step }) => step['continue-on-error'])
			.map(({ label }) => label);
		expect(offenders).toEqual([]);
	});
});

describe('the gate asks for an earlier pass of these checks', () => {
	const gate = load('ci.yml').gate;
	const earlier = gate?.steps?.find((step) => step.id === 'earlier');

	it('runs on main and on tags, and nowhere else', () => {
		// Both refs matter and for different reasons: main is the merge case,
		// a tag is the release case. Dropping the tag clause would silently make
		// every publish pay for a full re-run of checks it already has.
		expect(gate?.if).toBe(
			"github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/')",
		);
	});

	it('is only ever asked about pull requests to main', () => {
		// One to another branch is tested together with that branch, and nothing
		// records which one a run was for.
		const { on } = parse(readFileSync(join(WORKFLOWS, 'ci.yml'), 'utf8')) as {
			on: { pull_request: { branches: string[] } };
		};
		expect(on.pull_request.branches).toEqual(['main']);
	});

	it('looks at the runs of both workflows that run the checks', () => {
		// ci.yml has no run of its own on main or a tag: docker.yml calls it, and
		// a called workflow runs inside the caller's run. So a pull request's run
		// is ci.yml's and main's is docker.yml's, and leaving either out would
		// make the merge or the release pay for every check, with nothing red.
		expect(earlier?.uses).toMatch(/^xiphux\/workflows\/earlier-pass@/);
		expect(earlier?.with).toEqual({ workflows: 'ci.yml docker.yml' });
	});

	it('reports what the shared action found and nothing else', () => {
		// Never a literal, and never a fallback whose default is "passed".
		expect(gate?.outputs).toEqual({ passed: '${{ steps.earlier.outputs.passed }}' });
	});

	it('leaves the checks running when the job itself breaks', () => {
		expect(gate?.['continue-on-error']).toBe(true);
	});

	it('is granted the scope its lookups need', () => {
		// The one failure here that is invisible rather than loud: without
		// `actions: read` the lookups fail, nothing counts as passed, and every
		// merge and every tag quietly pays full price with nothing red.
		expect(gate?.permissions?.['actions']).toBe('read');
	});
});

describe('docker.yml cannot act on an unearned pass', () => {
	const jobs = load('docker.yml');

	it('keeps the build gated on the checks actually concluding success', () => {
		// Deliberately bare. A called workflow whose jobs ALL skip concludes
		// `skipped`, not success, so skipping the build is the correct response
		// to the checks having verified nothing -- adding `!cancelled()` or
		// `always()` here would push an image whose checks went red.
		//
		// That cannot arise while `gate` runs on main and tags: it is itself a
		// job that concluded, so the called workflow resolves to success rather
		// than skipped even when every check skips.
		expect(jobs['build']?.needs).toBe('tests');
		expect(jobs['build']?.if).toBeUndefined();
	});

	it('is granted that scope by its caller too', () => {
		// A called workflow is CAPPED by the calling job, and declaring a
		// permission the caller withholds is a hard validation error that
		// rejects the whole file before any job runs -- not a quiet downgrade.
		// Both halves must agree, and only this asserts the caller's half.
		expect(load('docker.yml')['tests']?.permissions).toEqual(
			expect.objectContaining({ actions: 'read' }),
		);
	});
});

/**
 * The tag check in docker.yml's `build` job is the only thing standing between
 * a bad tag and GHCR, and it is the one guard here that `gate` can never cover:
 * gate takes the pass of the same commit, which can be tagged anything.
 *
 * These two assertions pin that the step still exists, and still runs before
 * anything is pushed to the registry (foundry pins its equivalent the same way).
 */
describe('the tag is checked before anything reaches the registry', () => {
	const steps = load('docker.yml')['build']?.steps ?? [];
	const check = steps.findIndex((step) => step.uses?.startsWith('xiphux/workflows/changelog@'));

	it('checks the tag in the job that pushes', () => {
		expect(check, 'a changelog step in the build job').toBeGreaterThan(-1);
		expect(steps[check]?.if).toBe("startsWith(github.ref, 'refs/tags/v')");
		expect(steps[check]?.['continue-on-error']).toBeUndefined();
		// Nothing else: `manifests` could leave out package.json's version.
		expect(steps[check]?.with).toEqual({ tag: '${{ github.ref_name }}' });
	});

	it('refuses a tag on a commit that main has not reached', () => {
		const [checkout, ancestry] = steps;
		// Without the whole history, origin/main is missing and nothing passes.
		expect(checkout?.with?.['fetch-depth']).toBe(0);
		expect(ancestry?.run).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/main');
		expect(ancestry?.if).toBe("startsWith(github.ref, 'refs/tags/v')");
		expect(ancestry?.['continue-on-error']).toBeUndefined();
	});

	it('checks it before the push and before the registry login', () => {
		const push = steps.findIndex((step) => step.uses?.startsWith('docker/build-push-action'));
		const login = steps.findIndex((step) => step.uses?.startsWith('docker/login-action'));

		expect(push).toBeGreaterThan(-1);
		expect(check).toBeLessThan(push);
		if (login > -1) expect(check).toBeLessThan(login);
	});
});
