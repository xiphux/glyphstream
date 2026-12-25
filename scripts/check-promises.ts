/**
 * Part of `pnpm check`: fails on a promise whose result is dropped, so nothing
 * would notice it rejecting. `await` it, return it, give it a `.catch()`, or
 * write `void` to say that dropping it is deliberate.
 *
 * TypeScript has no flag for this, and no linter that works with TypeScript 7
 * sees it in `.svelte` files. This does because it asks the compiler, which
 * reads them through the content mapper named in tsconfig.json.
 */
import process from 'node:process';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API, type Checker, type Type } from '@typescript/native/sync';
import { SyntaxKind, type Expression, type Node } from '@typescript/native/ast';
import {
	isAsExpression,
	isAwaitExpression,
	isBinaryExpression,
	isCallExpression,
	isConditionalExpression,
	isExpressionStatement,
	isNonNullExpression,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isSatisfiesExpression,
	isVoidExpression,
} from '@typescript/native/ast/is';

export interface FloatingPromise {
	file: string;
	/** 1-based, in the file as written, not in the TypeScript a component maps to. */
	line: number;
	text: string;
}

function unwrap(expr: Expression): Expression {
	while (
		isParenthesizedExpression(expr) ||
		isNonNullExpression(expr) ||
		isAsExpression(expr) ||
		isSatisfiesExpression(expr)
	) {
		expr = expr.expression;
	}
	return expr;
}

/** Collects the parts of a statement's expression whose value nothing handles. */
function collectDropped(expression: Expression, out: Expression[]): void {
	const expr = unwrap(expression);
	if (isAwaitExpression(expr) || isVoidExpression(expr)) return;
	if (isConditionalExpression(expr)) {
		collectDropped(expr.whenTrue, out);
		collectDropped(expr.whenFalse, out);
		return;
	}
	if (isBinaryExpression(expr)) {
		switch (expr.operatorToken.kind) {
			case SyntaxKind.CommaToken:
				collectDropped(expr.left, out);
				collectDropped(expr.right, out);
				break;
			case SyntaxKind.AmpersandAmpersandToken:
			case SyntaxKind.BarBarToken:
			case SyntaxKind.QuestionQuestionToken:
				collectDropped(expr.right, out);
				break;
		}
		return;
	}
	if (isCallExpression(expr) && isPropertyAccessExpression(expr.expression)) {
		const method = expr.expression.name.text;
		if (method === 'catch' && expr.arguments.length >= 1) return;
		if (method === 'then' && expr.arguments.length >= 2) return;
		if (method === 'finally') {
			collectDropped(expr.expression.expression, out);
			return;
		}
	}
	out.push(expr);
}

/** Whether a value of this type is, or may be, a promise or an array of them. */
function holdsPromise(type: Type, checker: Checker): boolean {
	if (type.isUnionType()) return type.getTypes().some((t) => holdsPromise(t, checker));
	if (type.isTypeReference() && checker.isArrayType(type)) {
		return checker.getTypeArguments(type).some((t) => holdsPromise(t, checker));
	}
	return type.getSymbol()?.name === 'Promise';
}

/** Finds the floating promises in the files each project's tsconfig includes. */
export function findFloatingPromises(root: string, tsconfigs: string[]): FloatingPromise[] {
	const found = new Map<string, FloatingPromise>();
	const api = new API({ cwd: root, runExternalCode: true });
	try {
		const configs = tsconfigs.map((path) => resolve(root, path));
		const snapshot = api.createSnapshot({ openProjects: configs });
		for (const config of configs) {
			const project = snapshot.getConfiguredProject(config);
			if (!project) throw new Error(`could not open ${config}`);
			const { program, checker } = project;
			for (const name of program.getSourceFileNames()) {
				if (name.includes('/node_modules/') || name.endsWith('.d.ts')) continue;
				const file = relative(root, name);
				if (file.startsWith('..')) continue;
				const source = program.getSourceFile(name);
				if (!source) continue;

				const dropped: Expression[] = [];
				const visit = (node: Node): void => {
					if (isExpressionStatement(node)) collectDropped(node.expression, dropped);
					node.forEachChild(visit);
				};
				visit(source);
				if (dropped.length === 0) continue;

				for (const [i, type] of checker.getTypeAtLocation(dropped).entries()) {
					const expr = dropped[i];
					if (!expr || !holdsPromise(type, checker)) continue;
					const start = expr.getStart(source);
					const original = source.spanMap?.virtualToOriginalPosition(start).position ?? start;
					const line = source.originalText.slice(0, original).split('\n').length;
					const text = source.text.slice(start, expr.end).split('\n')[0] ?? '';
					found.set(`${file}:${original}`, { file, line, text });
				}
			}
		}
	} finally {
		api.close();
	}
	return [...found.values()];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
	const found = findFloatingPromises(root, [
		'tsconfig.json',
		'tsconfig.node.json',
		'scripts/tsconfig.json',
	]);
	for (const { file, line, text } of found) {
		console.error(`${file}:${line}: promise is not awaited or handled: ${text}`);
	}
	if (found.length > 0) process.exitCode = 1;
}
