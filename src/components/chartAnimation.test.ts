import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// Sankey has no isAnimationActive prop in the installed Recharts types.
const SERIES = ['Area', 'Bar', 'Line', 'Pie', 'Radar', 'RadialBar', 'Scatter', 'Funnel', 'Treemap'];

function checkAnimation(sources: Iterable<readonly [string, string]>): void {
  const offenders: string[] = [];
  let count = 0;
  for (const [file, text] of sources) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const named = new Map<string, string>();
    const namespaces = new Set<string>();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
        || statement.moduleSpecifier.text !== 'recharts' || statement.importClause?.isTypeOnly) continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const binding of bindings.elements) {
          const imported = (binding.propertyName ?? binding.name).text;
          if (!binding.isTypeOnly && SERIES.includes(imported)) named.set(binding.name.text, imported);
        }
      }
    }
    const visit = (node: ts.Node): void => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName;
        const component = ts.isIdentifier(tag) ? named.get(tag.text)
          : ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression)
            && namespaces.has(tag.expression.text) && SERIES.includes(tag.name.text) ? tag.name.text : undefined;
        if (component) {
          count++;
          let disabled = false;
          for (const attribute of node.attributes.properties) {
            if (ts.isJsxSpreadAttribute(attribute)) disabled = false;
            else if (attribute.name.getText(source) === 'isAnimationActive') {
              const value = attribute.initializer;
              disabled = !!value && ts.isJsxExpression(value)
                && value.expression?.kind === ts.SyntaxKind.FalseKeyword;
            }
          }
          if (!disabled) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
            offenders.push(`${file}:${line + 1} ${component}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  if (count === 0) throw new Error('No recharts series found');
  if (offenders.length) throw new Error(`Series must set isAnimationActive={false}:\n${offenders.join('\n')}`);
}

describe('chart mount animation', () => {
  it('disables animation on every Recharts series in app source', () => {
    const root = process.cwd();
    const sources = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.env')
        && entry.name.endsWith('.tsx') && !/\.(test|spec)\.tsx$/.test(entry.name))
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [relative(root, path), readFileSync(path, 'utf8')] as const;
      });
    checkAnimation(sources);
  });

  it.each(SERIES)('recognizes %s through named aliases and namespace imports', (component) => {
    const imports = `import { ${component} as Renamed } from 'recharts';\nimport * as Charts from 'recharts';\n`;
    expect(() => checkAnimation([['fixture.tsx', `${imports}<><Renamed /><Charts.${component}></Charts.${component}></>`]]))
      .toThrow(`fixture.tsx:3 ${component}\nfixture.tsx:3 ${component}`);
    expect(() => checkAnimation([['fixture.tsx', `${imports}<><Renamed isAnimationActive={false} /><Charts.${component} isAnimationActive={false}></Charts.${component}></>`]]))
      .not.toThrow();
  });

  it.each([
    ['', false],
    ['isAnimationActive={true}', false],
    ['isAnimationActive', false],
    ['isAnimationActive={!true}', false],
    ['isAnimationActive={false && enabled}', false],
    ['isAnimationActive="false"', false],
    ['isAnimationActive={(false)}', false],
    ['isAnimationActive={false} {...props}', false],
    ['{...props} isAnimationActive={false}', true],
    ['isAnimationActive={false}', true],
  ])('checks literal false and spread ordering: %s', (attributes, passes) => {
    const check = () => checkAnimation([['fixture.tsx', `import { Bar } from 'recharts';\n<Bar ${attributes} />`]]);
    if (passes) expect(check).not.toThrow();
    else expect(check).toThrow('fixture.tsx:2 Bar');
  });

  it('fails closed when no series are found', () => {
    expect(() => checkAnimation([])).toThrow('No recharts series found');
    expect(() => checkAnimation([['fixture.tsx', `import { Bar } from 'elsewhere'; <Bar />`]]))
      .toThrow('No recharts series found');
  });
});
