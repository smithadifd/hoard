const NAMED_ENTITIES = new Map<string, string>([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"],
  ['nbsp', '\u00a0'], ['copy', '©'], ['reg', '®'], ['trade', '™'],
  ['hellip', '…'], ['mdash', '—'], ['ndash', '–'], ['lsquo', '‘'],
  ['rsquo', '’'], ['ldquo', '“'], ['rdquo', '”'],
]);

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#(?:[0-9]+|[xX][0-9a-fA-F]+)|[a-zA-Z]+);/g, (entity: string, name: string): string => {
    if (name[0] !== '#') return NAMED_ENTITIES.get(name) ?? entity;

    const hexadecimal = name[1] === 'x' || name[1] === 'X';
    const codePoint = hexadecimal ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    const allowed = codePoint === 9 || codePoint === 10 || codePoint === 13
      || (codePoint >= 32 && codePoint <= 126)
      || (codePoint >= 160 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff));
    return allowed ? String.fromCodePoint(codePoint) : entity;
  });
}
