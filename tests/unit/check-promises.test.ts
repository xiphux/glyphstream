import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { findPromiseMistakes } from '../../scripts/check-promises.ts';

/**
 * The check passes when it finds nothing, so a TypeScript API or content mapper
 * change that blinds it would look like a clean tree. Each line marked with a
 * problem must be reported as that, and no other line at all: ambient `declare module` types (node, svelte)
 * and `.svelte` files are the cases other linters miss.
 */
const FILES = {
	'a.ts': `
import { writeFile } from 'node:fs/promises';
import { tick } from 'svelte';
declare const ready: boolean;
declare const maybe: Promise<void> | undefined;
export async function load(): Promise<number> { return 1; }
export async function run(): Promise<number> {
	load(); // dropped
	writeFile('a', 'b'); // dropped
	tick(); // dropped
	maybe; // dropped
	ready && load(); // dropped
	ready ? load() : null; // dropped
	load().then(() => {}); // dropped
	load().finally(() => {}); // dropped
	(async () => {})(); // dropped
	[load(), load()]; // dropped
	await load();
	void load();
	load().catch(() => {});
	load().catch(() => {}).finally(() => {});
	load().then(() => {}, () => {});
	const kept = load();
	ready || console.log('x');
	return kept;
}
export async function test(names: string[]): Promise<unknown> {
	const allowed = async (name: string) => name !== '';
	if (load()) return 1; // condition
	if (!load()) return 2; // condition
	if (ready && !load()) return 3; // condition
	if (ready || load()) return 4; // condition
	while (load()) break; // condition
	do { break; } while (load()); // condition
	for (; load(); ) break; // condition
	const label = load() ? 'a' : 'b'; // condition
	const either = load() && 'x'; // condition
	const copy = { ...load() }; // spread
	const kept = names.filter(async (name) => name !== ''); // predicate
	const any = names.some(allowed); // predicate
	if (maybe) return 5;
	if (!maybe) return 6;
	if (await load()) return 7;
	if (!(await load())) return 8;
	for (;;) break;
	const pending = maybe ?? load();
	const spread = { ...(await load()), ...(ready && { a: 1 }) };
	const long = names.filter((name) => name.length > 3);
	const all = await Promise.all(names.map(allowed));
	return [label, either, copy, kept, any, pending, spread, long, all];
}
`,
	'B.svelte': `<script lang="ts">
	import { tick } from 'svelte';
	import { load } from './a.js';
	async function local() {}
	function go() {
		local(); // dropped
		load(); // dropped
		tick(); // dropped
		void local();
	}
</script>

<button onclick={go}>go</button>
{#if !load()}<!-- // condition -->
	never
{/if}
<button onclick={() => { load(); /* // dropped */ }}>inline</button>
<button onclick={() => void load()}>handled</button>
`,
};

let root: string;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'check-promises-'));
	await symlink(resolve('node_modules'), join(root, 'node_modules'));
	for (const [name, text] of Object.entries(FILES)) await writeFile(join(root, name), text);
	await writeFile(
		join(root, 'tsconfig.json'),
		JSON.stringify({
			compilerOptions: {
				strict: true,
				module: 'esnext',
				moduleResolution: 'bundler',
				target: 'esnext',
				types: ['node'],
			},
			contentMappers: [{ package: '@sveltejs/ts-content-mapper' }],
			include: ['*.ts', '*.svelte'],
		}),
	);
});

afterAll(() => rm(root, { recursive: true, force: true }));

it('reports every promise mistake, and nothing that is handled', () => {
	const expected = Object.entries(FILES).flatMap(([file, text]) =>
		text.split('\n').flatMap((line, i) => {
			const problem = line.match(/\/\/ (dropped|condition|spread|predicate)\b/)?.[1];
			return problem ? [`${file}:${i + 1} ${problem}`] : [];
		}),
	);
	const found = findPromiseMistakes(root, ['tsconfig.json']).map(
		(p) => `${p.file}:${p.line} ${p.problem}`,
	);
	expect(found.sort()).toEqual(expected.sort());
});
