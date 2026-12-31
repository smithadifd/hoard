import { expect, it } from 'vitest';
import { decodeHtmlEntities } from './htmlEntities';

it.each([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"],
  ['nbsp', '\u00a0'], ['copy', '©'], ['reg', '®'], ['trade', '™'],
  ['hellip', '…'], ['mdash', '—'], ['ndash', '–'], ['lsquo', '‘'],
  ['rsquo', '’'], ['ldquo', '“'], ['rdquo', '”'],
])('decodes the exact named entity %s', (name, decoded) => {
  expect(decodeHtmlEntities(`Orbit &${name}; trail`)).toBe(`Orbit ${decoded} trail`);
});

it('decodes entities only once, including escaped named and numeric forms', () => {
  expect(decodeHtmlEntities('&amp;quot; &amp;#34; &#38;lt; &quot;'))
    .toBe('&quot; &#34; &lt; "');
});

it.each([9, 10, 13, 32, 65, 126, 160, 169, 0xd7ff, 0xe000, 0x1f680, 0x10ffff])(
  'decodes allowed code point %s in decimal and both hexadecimal forms', (codePoint) => {
    const decoded = String.fromCodePoint(codePoint);
    expect(decodeHtmlEntities(`&#${codePoint};`)).toBe(decoded);
    expect(decodeHtmlEntities(`&#x${codePoint.toString(16)};`)).toBe(decoded);
    expect(decodeHtmlEntities(`&#X${codePoint.toString(16).toUpperCase()};`)).toBe(decoded);
  },
);

it.each([0, 8, 11, 12, 14, 31, 127, 159, 0xd800, 0xdbff, 0xdfff, 0x110000])(
  'preserves disallowed code point %s without throwing', (codePoint) => {
    const text = `&#${codePoint}; &#x${codePoint.toString(16)};`;
    expect(decodeHtmlEntities(text)).toBe(text);
  },
);

it.each([
  '', 'Orbit & trail', '&unknown;', '&constructor;', '&toString;', '&AMP;', '&Quot;',
  '&quot', '&#65', '&#x41', '&#;', '&#x;', '&#X;', '&#-1;', '&#+65;',
  '&#1.5;', '&# 65;', '&#xGG;', '&#12z;', '& amp;',
  '&#999999999999999999999999999999999999999999999999999999999999999999999;',
  `&#${'9'.repeat(400)};`, `&#x${'F'.repeat(400)};`,
])('preserves unrecognised or malformed text %j', (text) => {
  expect(decodeHtmlEntities(text)).toBe(text);
});

it('decodes adjacent entities and leading zeroes without changing surrounding text', () => {
  expect(decodeHtmlEntities('Orbit:&lt;&gt;&#00065;&#x00042;:trail')).toBe('Orbit:<>AB:trail');
});
