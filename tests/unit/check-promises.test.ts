import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { findFloatingPromises } from '../../scripts/check-promises.ts';

/**
 * The check passes when it finds nothing, so a TypeScript API or content mapper
 * change that blinds it would look like a clean tree. Each `// floating` line
 * must be reported, and no other: ambient `declare module` types (node, svelte)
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
	load(); // floating
	writeFile('a', 'b'); // floating
	tick(); // floating
	maybe; // floating
	ready && load(); // floating
	ready ? load() : null; // floating
	load().then(() => {}); // floating
	load().finally(() => {}); // floating
	(async () => {})(); // floating
	[load(), load()]; // floating
	await load();
	void load();
	load().catch(() => {});
	load().catch(() => {}).finally(() => {});
	load().then(() => {}, () => {});
	const kept = load();
	ready || console.log('x');
	return kept;
}
`,
	'B.svelte': `<script lang="ts">
	import { tick } from 'svelte';
	import { load } from './a.js';
	async function local() {}
	function go() {
		local(); // floating
		load(); // floating
		tick(); // floating
		void local();
	}
</script>

<button onclick={go}>go</button>
<button onclick={() => { load(); /* // floating */ }}>inline</button>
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

it('reports every dropped promise, and nothing that is handled', () => {
	const expected = Object.entries(FILES).flatMap(([file, text]) =>
		text
			.split('\n')
			.flatMap((line, i) => (line.includes('// floating') ? [`${file}:${i + 1}`] : [])),
	);
	const found = findFloatingPromises(root, ['tsconfig.json']).map((p) => `${p.file}:${p.line}`);
	expect(found.sort()).toEqual(expected.sort());
});
