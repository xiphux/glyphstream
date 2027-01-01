import { sveltekit } from '@sveltejs/kit/vite';
import { sveltekitOptions } from './sveltekit.config.ts';
import { svelteTesting } from '@testing-library/svelte/vite';
import { defineConfig } from 'vitest/config';

/**
 * Vitest config — kept separate from vite.config.ts so the production
 * build doesn't inherit test-only setup. Includes sveltekit(), with the app's
 * own options (sveltekit.config.ts), so components compile exactly as they do
 * in the build.
 *
 * svelteTesting() (component project only) flips resolve.conditions to
 * prefer the 'browser' export of Svelte over its SSR ('node') export, so
 * testing-library's mount() works rather than throwing `mount is not
 * available on the server`.
 *
 * Its `autoCleanup` is off, and the component project lists the cleanup
 * file itself. In the ROOT config the plugin adds that file to the root's
 * setupFiles, which since vitest 5 don't reach the projects below, so every
 * component test renders into the leftovers of the one before it (400
 * "Found multiple elements" failures). Listing it explicitly keeps cleanup
 * independent of where the plugin is installed.
 */
export default defineConfig({
	plugins: [sveltekit(sveltekitOptions)],
	test: {
		// The environment follows the directory, not a per-file header: a
		// component test that forgets a header runs under `node` and fails
		// confusingly (`document is not defined`, or DOM queries silently
		// missing). Everything above and below this block is
		// shared: `extends: true` gives each project the root plugins, aliases
		// and test options. A header still overrides per file — the few
		// `tests/unit` files that need a DOM but aren't component tests use one.
		// happy-dom over jsdom for speed + lighter footprint.
		// Run one side with `pnpm test --project unit` / `--project component`.
		projects: [
			{
				extends: true,
				test: {
					name: 'unit',
					include: ['tests/unit/**/*.{test,spec}.{js,ts}'],
					environment: 'node',
					// Forked processes, not the root's worker threads. Under threads
					// the run intermittently segfaulted inside node:sqlite
					// (releaseAllSavepoints <- sqlite3BtreeClose <- sqlite3VdbeHalt
					// <- StatementSync::Run, Node 26.1 / SQLite 3.53.0): about one
					// run in fourteen, taking the whole process down with no file
					// named. 38 consecutive forks runs had none. Only this project
					// opens SQLite databases, so the component project keeps threads.
					// The crash reports are in ~/Library/Logs/DiagnosticReports
					// (node-*.ips) if this is ever re-tested on a newer Node.
					pool: 'forks',
					// fetch_url extracts HTML in an esbuild-bundled worker thread.
					globalSetup: ['./tests/unit/_build-fetch-extract-worker.ts'],
				},
			},
			{
				extends: true,
				// Here, not at the root: its 'browser' resolution reaches every module,
				// and `tests/unit` exercises SERVER code. There it swaps in Kit's
				// client build of `redirect()`'s origin check, which reads `window`
				// — and since SvelteKit 3 validates every redirect target, every
				// unit test that hits a redirect dies on `window is not defined`.
				plugins: [svelteTesting({ autoCleanup: false })],
				test: {
					name: 'component',
					include: ['tests/component/**/*.{test,spec}.{js,ts}'],
					environment: 'happy-dom',
					// Unmounts + empties the DOM after each test. See the note above.
					setupFiles: ['@testing-library/svelte/vitest'],
				},
			},
		],
		// Loaded for every test but only adds matchers; harmless to node-env
		// suites. Registers @testing-library/jest-dom extensions
		// (toBeInTheDocument, toHaveAttribute, ...) so component tests can
		// use them without per-file imports.
		setupFiles: ['./tests/component/_setup.ts'],
		// Point config loading at a path that never exists so unit tests can't
		// read the developer's real ./config.toml. Without this, tests that
		// don't fully mock the config layer (e.g. tools-memory, tools-fetch-url)
		// behave differently on a dev machine (real config present) than in CI
		// (no config.toml). The loaders degrade to their documented defaults on
		// ENOENT, so "config absent" is the deterministic, isolated baseline.
		// Lands because #lib/server/env.ts reads process.env, which this sets;
		// Kit's `$env/dynamic/private` is empty under vitest
		// (config-isolation.test.ts guards against env.ts switching to it).
		env: { CONFIG_PATH: '/glyphstream-test-no-such-config.toml' },
		// Run each test file in its own worker so DB tests with global
		// connection state don't cross-contaminate. `isolate: false` really
		// does leak here: run twice in shuffled file order, it fails.
		isolate: true,
		// Worker threads rather than the default forked processes: still one
		// isolated worker per file, as above, but cheaper to start. Measured
		// over five runs each: 44s -> 38s (-14%), all passing.
		//
		// Not a vm pool (vmThreads/vmForks), which vitest doctor measures as
		// faster elsewhere: here both fail, because tests/unit/vision-variant
		// times out running sharp inside a VM context. And in two other
		// projects, both vm pools segfaulted intermittently with coverage
		// on — about one run in ten. Plain threads involve no VM contexts.
		// `npx vitest doctor` re-measures all of this.
		pool: 'threads',
		// Measured with `pnpm test --coverage`, as CI runs it. Much of the UI is
		// covered by the e2e suite instead, which this does not see. The floors
		// are just under what was measured; raise them as it grows.
		coverage: {
			provider: 'v8',
			include: ['src/**/*.{ts,svelte}'],
			reporter: ['text-summary'],
			thresholds: { statements: 79, branches: 73, functions: 79, lines: 81 },
		},
	},
});
