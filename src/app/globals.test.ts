// @vitest-environment node
import { readFileSync } from 'node:fs';
import { parse } from 'postcss';
import { expect, it } from 'vitest';

const root = parse(readFileSync(new URL('./globals.css', import.meta.url), 'utf8'));
const controls = ['input', 'select', 'textarea'];
const touchMedia = root.nodes.filter(
  (node) => node.type === 'atrule' && node.name === 'media' && node.params === '(pointer: coarse)',
);

it('enforces 16px important for every text control only in a top-level coarse-pointer media rule', () => {
  expect(touchMedia).toHaveLength(1);
  const media = touchMedia[0];
  if (media.type !== 'atrule') throw new Error('Expected a media rule');
  const rules = media.nodes?.filter((node) => node.type === 'rule') ?? [];
  expect(rules).toHaveLength(1);
  expect(rules[0].selectors).toEqual(controls);
  const sizes = rules[0].nodes.filter((node) => node.type === 'decl' && node.prop === 'font-size');
  expect(sizes).toHaveLength(1);
  expect(sizes[0]).toMatchObject({ value: '16px', important: true });
});

it('leaves mouse-device text control font sizes unchanged', () => {
  root.walkRules((rule) => {
    if (rule.selectors.some((selector) => controls.includes(selector))) {
      rule.walkDecls('font-size', () => {
        expect(rule.parent, 'Text control font sizes must stay inside the coarse-pointer media rule')
          .toBe(touchMedia[0]);
      });
    }
  });
});
