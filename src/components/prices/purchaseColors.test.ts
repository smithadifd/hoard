// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';
import config from '../../../tailwind.config';

const css = readFileSync('src/app/globals.css', 'utf8');
const tokens = new Map([...css.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2]]));
const paints = 'interest-heart price-tag price-tag-foreground price-low price-low-foreground price-return price-return-foreground chart-price chart-muted chart-card chart-grid chart-hairline'.split(' ');
const allowed = new Set([...paints, 'foreground', 'background', 'card', 'accent', 'primary', 'primary-foreground', 'muted', 'muted-foreground', 'secondary', 'secondary-foreground', 'ring', 'border', 'input', 'destructive']);
const probe = document.createElement('span').style;

function luminance(name: string) {
  const value = tokens.get(name)!;
  probe.color = value.startsWith('#') ? value : `hsl(${value})`;
  const [r, g, b] = probe.color.match(/[\d.]+/g)!.map(n => Number(n) / 255)
    .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  return .2126 * r + .7152 * g + .0722 * b;
}

it('resolves the purchase palette in the theme and keeps text and graphics legible', () => {
  for (const name of allowed) expect(tokens.has(name), name).toBe(true);
  for (const name of paints) expect(config.theme?.extend?.colors).toHaveProperty(name, `var(--${name})`);
  for (const [ink, paper] of [
    ...['interest-heart', 'price-tag', 'price-low', 'muted-foreground', 'primary', 'foreground'].flatMap(ink =>
      ['card', 'background'].map(paper => [ink, paper])),
    ['price-tag-foreground', 'price-tag'], ['price-low-foreground', 'price-low'], ['price-return-foreground', 'price-return'],
    ['chart-price', 'chart-card'], ['chart-muted', 'chart-card'], ['price-low', 'chart-card'],
  ]) {
    const a = luminance(ink), b = luminance(paper);
    expect((Math.max(a, b) + .05) / (Math.min(a, b) + .05), `${ink} on ${paper}`).toBeGreaterThanOrEqual(4.5);
  }
});

const utility = /^(?:bg|text|border(?:-[xytrbl])?|ring(?:-offset)?|outline|shadow|fill|stroke|from|via|to|divide|decoration|accent|caret|placeholder)-(.+)$/;
const nonPaint = /^(?:xs|sm|base|lg|\d*xl|left|right|center|start|end|wrap|nowrap|balance|pretty|solid|dashed|dotted|double|collapse|inset|none|current|full|[xytrbl]|\d+|\[[\d.]+(?:px|rem|em|%)\])$/;

function forbidden(value: string): boolean {
  if (/(?:^|[^\w])#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color(?:-mix)?)\(/i.test(value)) return true;
  for (const [, name] of value.matchAll(/var\(\s*--([\w-]+)/g)) if (!allowed.has(name)) return true;
  if (/^[a-z]+$/i.test(value) && !/^(currentColor|none)$/i.test(value)) {
    probe.color = '';
    probe.color = value;
    if (probe.color) return true;
  }
  return value.split(/\s+/).some(word => {
    const key = word.replace(/^.*:(?![^[]*\])/, '').replace(/^!/, '').split('/')[0];
    const match = utility.exec(key);
    return !!match && !allowed.has(match[1]) && !nonPaint.test(match[1]) && key !== 'shadow-md';
  });
}

it.each(['prices/PriceHistoryChart.tsx', 'prices/purchaseDisplay.ts', 'prices/PurchaseOffer.tsx',
  'games/WishlistCard.tsx', 'games/PurchaseMarks.tsx', 'games/PurchaseDetail.tsx', 'games/PurchaseHours.tsx'])('%s uses theme paint only', file => {
  const source = ts.createSourceFile(file, readFileSync(`src/components/${file}`, 'utf8'), ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  function visit(node: ts.Node) {
    if ((ts.isJsxAttribute(node) && node.name.getText(source) === 'style') ||
        ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && forbidden(node.text))) {
      violations.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${node.getText(source)}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(violations, file).toEqual([]);
});
