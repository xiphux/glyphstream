/**
 * Part of `pnpm check`: fails on two promise mistakes.
 *
 * - One whose result is dropped, so nothing would notice it rejecting. `await`
 *   it, return it, give it a `.catch()`, or write `void` to say that dropping it
 *   is deliberate.
 * - One used as a condition, which is always true, or spread into an object,
 *   which adds nothing: a missing `await`. An async callback given to `filter`,
 *   `some` and the like counts as a condition.
 *
 * TypeScript has no flag for the first and sees only part of the second, and no
 * linter that works with TypeScript 7 sees either in `.svelte` files. This does
 * because it asks the compiler, which reads them through the content mapper
 * named in tsconfig.json.
 */
import process from 'node:process';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API, SignatureKind, type Checker, type Type } from 'typescript/sync';
import { SyntaxKind, type Expression, type Node } from 'typescript/ast';
import {
	isAsExpression,
	isAwaitExpression,
	isBinaryExpression,
	isCallExpression,
	isConditionalExpression,
	isDoStatement,
	isExpressionStatement,
	isForStatement,
	isIfStatement,
	isNonNullExpression,
	isParenthesizedExpression,
	isPrefixUnaryExpression,
	isPropertyAccessExpression,
	isSatisfiesExpression,
	isSpreadAssignment,
	isVoidExpression,
	isWhileStatement,
} from 'typescript/ast/is';

type Problem = 'dropped' | 'condition' | 'predicate' | 'spread';

const MESSAGES: Record<Problem, string> = {
	dropped: 'promise is not awaited or handled',
	condition: 'promise used as a condition is always true',
	predicate: 'async predicate always passes, because it returns a promise',
	spread: 'spreading a promise adds nothing',
};

/** Array methods that test what their callback returns. */
const PREDICATE_METHODS = new Set([
	'every',
	'filter',
	'find',
	'findIndex',
	'findLast',
	'findLastIndex',
	'some',
]);

export interface PromiseMistake {
	problem: Problem;
	file: string;
	/** 1-based, in the file as written, not in the TypeScript a component maps to. */
	line: number;
	text: string;
}

/** An expression that is a mistake if its type turns out to be a promise. */
interface Candidate {
	problem: Problem;
	expr: Expression;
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

/**
 * Collects what a condition tests. The left side of a nested `&&` or `||` is
 * tested wherever it appears, so collectCandidates picks that up.
 */
function collectTested(condition: Expression, out: Candidate[]): void {
	const expr = unwrap(condition);
	if (isBinaryExpression(expr) && isAndOr(expr.operatorToken.kind)) {
		collectTested(expr.right, out);
	} else {
		out.push({ problem: 'condition', expr });
	}
}

function isAndOr(kind: SyntaxKind): boolean {
	return kind === SyntaxKind.AmpersandAmpersandToken || kind === SyntaxKind.BarBarToken;
}

/** Collects the expressions directly under this node that must not be promises. */
function collectCandidates(node: Node, out: Candidate[]): void {
	if (isExpressionStatement(node)) {
		const dropped: Expression[] = [];
		collectDropped(node.expression, dropped);
		for (const expr of dropped) out.push({ problem: 'dropped', expr });
	} else if (isIfStatement(node) || isWhileStatement(node) || isDoStatement(node)) {
		collectTested(node.expression, out);
	} else if (isForStatement(node) || isConditionalExpression(node)) {
		if (node.condition) collectTested(node.condition, out);
	} else if (isPrefixUnaryExpression(node)) {
		if (node.operator === SyntaxKind.ExclamationToken) collectTested(node.operand, out);
	} else if (isBinaryExpression(node)) {
		if (isAndOr(node.operatorToken.kind)) collectTested(node.left, out);
	} else if (isSpreadAssignment(node)) {
		out.push({ problem: 'spread', expr: unwrap(node.expression) });
	} else if (isCallExpression(node) && isPropertyAccessExpression(node.expression)) {
		const [callback] = node.arguments;
		if (callback && PREDICATE_METHODS.has(node.expression.name.text)) {
			out.push({ problem: 'predicate', expr: unwrap(callback) });
		}
	}
}

/** Whether a value of this type is, or may be, a promise or an array of them. */
function holdsPromise(type: Type, checker: Checker): boolean {
	if (type.isUnionType()) return type.getTypes().some((t) => holdsPromise(t, checker));
	if (type.isTypeReference() && checker.isArrayType(type)) {
		return checker.getTypeArguments(type).some((t) => holdsPromise(t, checker));
	}
	return type.getSymbol()?.name === 'Promise';
}

/** Whether a value of this type can only be a promise, so testing it is pointless. */
function isAlwaysPromise(type: Type): boolean {
	if (type.isUnionType()) return type.getTypes().every(isAlwaysPromise);
	return type.getSymbol()?.name === 'Promise';
}

function isMistake(problem: Problem, type: Type, checker: Checker): boolean {
	switch (problem) {
		case 'dropped':
		case 'spread':
			return holdsPromise(type, checker);
		case 'condition':
			return isAlwaysPromise(type);
		case 'predicate':
			return checker.getSignaturesOfType(type, SignatureKind.Call).some((signature) => {
				const returned = checker.getReturnTypeOfSignature(signature);
				return returned !== undefined && isAlwaysPromise(returned);
			});
	}
}

/** Finds the promise mistakes in the files each project's tsconfig includes. */
export function findPromiseMistakes(root: string, tsconfigs: string[]): PromiseMistake[] {
	const found = new Map<string, PromiseMistake>();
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

				const candidates: Candidate[] = [];
				const visit = (node: Node): void => {
					collectCandidates(node, candidates);
					node.forEachChild(visit);
				};
				visit(source);
				if (candidates.length === 0) continue;

				const types = checker.getTypeAtLocation(candidates.map(({ expr }) => expr));
				for (const [i, type] of types.entries()) {
					const candidate = candidates[i];
					if (!candidate || !isMistake(candidate.problem, type, checker)) continue;
					const { problem, expr } = candidate;
					const start = expr.getStart(source);
					const original = source.spanMap?.virtualToOriginalPosition(start).position ?? start;
					const line = source.originalText.slice(0, original).split('\n').length;
					const text = source.text.slice(start, expr.end).split('\n')[0] ?? '';
					found.set(`${file}:${original}`, { problem, file, line, text });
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
	const found = findPromiseMistakes(root, [
		'tsconfig.json',
		'tsconfig.node.json',
		'scripts/tsconfig.json',
	]);
	for (const { problem, file, line, text } of found) {
		console.error(`${file}:${line}: ${MESSAGES[problem]}: ${text}`);
	}
	if (found.length > 0) process.exitCode = 1;
}
