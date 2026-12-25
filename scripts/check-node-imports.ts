/**
 * Part of `pnpm check`: fails if anything the scripts in this directory reach
 * loads a module through a `#` subpath import (`#lib/...`) or a `$` Kit alias
 * (`$app/...`, `$lib/...`) at runtime.
 *
 * The scripts run under plain `node`, which strips types but rewrites nothing.
 * `tsc -p scripts/tsconfig.json` (nodenext) already refuses the other ways the
 * graph can stop loading: an extensionless relative import, `$lib`, `$app`.
 * It can't refuse `#lib`: the tree imports it as `#lib/x.js`, TypeScript maps
 * that to `x.ts` and is satisfied, and node looks for `x.js`, which doesn't
 * exist. `resolvePackageJsonImports: false` and a `paths` override are both
 * ignored for this under nodenext, so the check walks the program's files.
 * Nor `$app/...`: Kit's types declare those modules ambiently, so tsc accepts
 * them, and only the Vite build can provide them.
 * `import type` is erased before node resolves anything, so it's allowed;
 * `import { type X }` is not — it still loads the module.
 *
 * Only literal specifiers in import/export declarations and `import()` are
 * seen. A computed `import(x)`, `createRequire`, or a reached `.svelte.ts`
 * (runes type-check as ambient globals, but nothing defines them under node)
 * would get past both checks; none exists in the scripts' graph today.
 */
import process from 'node:process';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API } from '@typescript/native/sync';
import { SyntaxKind, type Node } from '@typescript/native/ast';
import {
	isCallExpression,
	isExportDeclaration,
	isImportDeclaration,
	isNoSubstitutionTemplateLiteral,
	isStringLiteral,
} from '@typescript/native/ast/is';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = resolve(root, 'scripts/tsconfig.json');
const offenders: string[] = [];

const isStringLiteralLike = (node: Node) =>
	isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node);

function runtimeSpecifier(node: Node): Node | undefined {
	if (isImportDeclaration(node)) {
		const typeOnly = node.importClause?.phaseModifier === SyntaxKind.TypeKeyword;
		return typeOnly ? undefined : node.moduleSpecifier;
	}
	if (isExportDeclaration(node)) return node.isTypeOnly ? undefined : node.moduleSpecifier;
	if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) {
		return node.arguments[0];
	}
	return undefined;
}

const api = new API({ cwd: root, runExternalCode: true });
try {
	const project = api
		.createSnapshot({ openProjects: [configPath] })
		.getConfiguredProject(configPath);
	if (!project) throw new Error(`could not open ${configPath}`);
	for (const name of project.program.getSourceFileNames()) {
		if (name.endsWith('.d.ts') || name.includes('/node_modules/')) continue;
		const source = project.program.getSourceFile(name);
		if (!source) continue;
		const visit = (node: Node): void => {
			const spec = runtimeSpecifier(node);
			if (spec && isStringLiteralLike(spec) && /^[#$]/.test(spec.text)) {
				const { line } = source.getLineAndCharacterOfPosition(spec.getStart(source));
				offenders.push(`${relative(root, name)}:${line + 1}: '${spec.text}'`);
			}
			node.forEachChild(visit);
		};
		visit(source);
	}
} finally {
	api.close();
}

if (offenders.length > 0) {
	console.error(
		'Files reached from scripts/ must not use # subpath imports or $ Kit aliases — ' +
			'node cannot resolve them (#lib/x.js names a file that only exists as .ts; ' +
			'$app/* exists only inside the Vite build). ' +
			'Use a relative import with a .ts extension:\n  ' +
			offenders.join('\n  '),
	);
	process.exitCode = 1;
}
