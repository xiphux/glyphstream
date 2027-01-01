import { execFile } from 'node:child_process';
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The parts of biome.jsonc that can stop working while the lint stays green:
 * the import boundaries, whose patterns could stop matching, the plugin, and
 * the rules that Biome files under nursery and may change in any release. Each
 * violation is planted in a scratch tree with the real config, and has to be
 * reported.
 */
const ROOT = join(import.meta.dirname, '..', '..');
const BOUNDARY = 'lint/style/noRestrictedImports';
const SERVER_IMPORT = "import type { X } from '#lib/server/db/schema';\nexport type Y = X;\n";

const PAGE = 'src/lib/components/Planted.svelte';
const planted: [rule: string, path: string, code: string][] = [
	[BOUNDARY, 'src/lib/planted.ts', SERVER_IMPORT],
	[BOUNDARY, 'src/routes/planted.svelte', `<script lang="ts">\n${SERVER_IMPORT}</script>\n`],
	[
		BOUNDARY,
		'tests/e2e/direct.spec.ts',
		"import { test } from '@playwright/test';\ntest('x', () => {});\n",
	],
	[
		'plugin',
		'tests/e2e/predicate.spec.ts',
		'export const f = (page: any) => page.waitForFunction(async () => true);\n',
	],
	[
		'lint/nursery/noUselessAssignment',
		'src/lib/assigned.ts',
		'export function f() {\n\tlet a = 1;\n\tconsole.log(a);\n\ta = 2;\n}\n',
	],
	['lint/nursery/noSvelteAtHtmlTags', PAGE, ''],
	['lint/nursery/noSvelteAtDebugTags', PAGE, ''],
	['lint/nursery/useSvelteRequireEachKey', PAGE, ''],
	['lint/nursery/noSvelteInspect', PAGE, ''],
	['lint/nursery/noSvelteInternal', PAGE, ''],
	['lint/nursery/noSvelteObjectInTextMustaches', PAGE, ''],
	['lint/nursery/noSvelteUnnecessaryStateWrap', PAGE, ''],
	['lint/nursery/noSvelteAsyncStore', PAGE, ''],
];
const PAGE_CODE = `<script lang="ts">
	import { mount } from 'svelte/internal/client';
	import { SvelteMap } from 'svelte/reactivity';
	import { writable } from 'svelte/store';
	let { list }: { list: string[] } = $props();
	$inspect(list, mount);
	export const map = $state(new SvelteMap());
	export const store = writable(0, async (set) => set(1));
</script>

{@debug list}
{@html list[0]}
{#each list as item}{item}{/each}
<p>{{ a: 1 }}</p>
`;
// Server code is what the boundary is for, so it has to stay allowed there.
const ALLOWED = ['src/lib/server/planted.ts', 'src/routes/api/planted/+server.ts'];

let scratch: string;
const reported = new Map<string, Set<string>>();

beforeAll(async () => {
	scratch = mkdtempSync(join(tmpdir(), 'biome-config-'));
	copyFileSync(join(ROOT, 'biome.jsonc'), join(scratch, 'biome.jsonc'));
	cpSync(join(ROOT, 'biome'), join(scratch, 'biome'), { recursive: true });
	const files = new Map(planted.map(([, path, code]) => [path, code]));
	files.set(PAGE, PAGE_CODE);
	for (const path of ALLOWED) files.set(path, SERVER_IMPORT);
	for (const [path, code] of files) {
		mkdirSync(dirname(join(scratch, path)), { recursive: true });
		writeFileSync(join(scratch, path), code);
	}
	// Biome exits with an error, since finding the violations is the point.
	const report = await new Promise<string>((resolve) => {
		execFile(
			join(ROOT, 'node_modules', '.bin', 'biome'),
			['lint', '--vcs-enabled=false', '--reporter=json', '--max-diagnostics=none'],
			{ cwd: scratch, timeout: 20_000 },
			(_error, stdout) => resolve(stdout),
		);
	});
	const { diagnostics } = JSON.parse(report) as {
		diagnostics: { category: string; location: { path: string } }[];
	};
	for (const { category, location } of diagnostics) {
		const rules = reported.get(location.path) ?? new Set();
		reported.set(location.path, rules.add(category));
	}
}, 30_000);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('biome.jsonc', () => {
	it.each(planted)('reports %s in %s', (rule, path) => {
		expect([...(reported.get(path) ?? [])]).toContain(rule);
	});

	it('has a violation planted for every nursery rule', () => {
		const config = readFileSync(join(ROOT, 'biome.jsonc'), 'utf8');
		const block = /"nursery": \{([^}]*)\}/.exec(config)?.[1] ?? '';
		const rules = [...block.matchAll(/"(\w+)": "error"/g)].map(
			([, name]) => `lint/nursery/${name}`,
		);
		expect(rules.length).toBeGreaterThan(0);
		expect(planted.map(([rule]) => rule)).toEqual(expect.arrayContaining(rules));
	});

	it.each(ALLOWED)('lets %s import a server module', (path) => {
		expect([...(reported.get(path) ?? [])]).not.toContain(BOUNDARY);
	});
});
