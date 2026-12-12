import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Compare the two literal tables without running either revision's tests.
// A new walk adds coverage. Removing a walk drops its entire merge test.
function exclusions(path: string) {
	const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
	const rules = new Set<string>();
	const walks = new Set<string>();
	const tables = new Set<string>();
	for (const statement of file.statements) {
		if (!ts.isVariableStatement(statement)) continue;
		for (const { name, initializer } of statement.declarationList.declarations) {
			if (!ts.isIdentifier(name) || !['KNOWN', 'WALKS'].includes(name.text)) continue;
			if (!initializer || !ts.isObjectLiteralExpression(initializer)) throw Error(name.text);
			tables.add(name.text);
			for (const row of initializer.properties) {
				if (
					!ts.isPropertyAssignment(row) ||
					!(ts.isIdentifier(row.name) || ts.isStringLiteral(row.name)) ||
					!ts.isArrayLiteralExpression(row.initializer)
				)
					throw Error('Expected a scene and its list of exceptions');
				for (const rule of row.initializer.elements) {
					if (!ts.isStringLiteral(rule)) throw Error('Expected a literal jitter exception');
					rules.add(JSON.stringify([name.text, row.name.text, rule.text]));
				}
				if (name.text === 'WALKS') walks.add(row.name.text);
			}
		}
	}
	if (tables.size !== 2) throw Error('Missing jitter exception table');
	return { rules, walks };
}

const base = exclusions(process.argv[2]);
const current = exclusions('unit/jitter.ts');
for (const rule of current.rules)
	if (!base.rules.has(rule)) throw Error(`New jitter exception ${rule}`);
for (const walk of base.walks)
	if (!current.walks.has(walk)) throw Error(`Missing jitter walk ${walk}`);
