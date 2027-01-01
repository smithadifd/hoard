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

it('allows only the approved coarse-pointer font declaration in the global stylesheet', () => {
  const media = touchMedia[0];
  const rule = media?.type === 'atrule'
    ? media.nodes?.find((node) => node.type === 'rule')
    : undefined;
  const approved = rule?.type === 'rule'
    ? rule.nodes.find((node) => node.type === 'decl'
      && node.prop === 'font-size' && node.value === '16px' && node.important)
    : undefined;

  // Misses sizes from @apply, escaped property names, other stylesheets, and component code.
  root.walkDecls((declaration) => {
    if (['font-size', 'font', 'all'].includes(declaration.prop.toLowerCase())) {
      expect(declaration, 'Only the approved coarse-pointer font declaration is allowed')
        .toBe(approved);
    }
  });
});
