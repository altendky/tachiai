const refused = () => Error('ABEMA response refused.');
export function abemaAppJson(text: string, maximum = 512 * 1024, limit = 32000): unknown {
  if (typeof text !== 'string' || new TextEncoder().encode(text).length > maximum) throw refused();
  let cursor = 0, nodes = 0;
  const space = () => { while (cursor < text.length && /[\x20\t\r\n]/.test(text[cursor])) cursor++; };
  const string = (): string => {
    const start = cursor++;
    while (cursor < text.length) {
      const character = text[cursor++];
      if (character === '\\') cursor++;
      else if (character === '"') {
        const value: string = JSON.parse(text.slice(start, cursor));
        for (let index = 0; index < value.length; index++) {
          const code = value.charCodeAt(index);
          if (code >= 0xd800 && code <= 0xdbff) { const next = value.charCodeAt(++index); if (!(next >= 0xdc00 && next <= 0xdfff)) throw refused(); }
          else if (code >= 0xdc00 && code <= 0xdfff) throw refused();
        }
        return value;
      }
    }
    throw refused();
  };
  const visit = (depth: number): void => {
    space(); if (++nodes > limit || depth > 36) throw refused();
    if (text[cursor] === '"') { string(); return; }
    if (text[cursor] === '{' || text[cursor] === '[') {
      const object = text[cursor++] === '{', end = object ? '}' : ']', keys = new Set<string>(); let count = 0;
      space(); if (text[cursor] === end) { cursor++; return; }
      for (;;) {
        if (++count > 1000) throw refused(); space();
        if (object) {
          if (text[cursor] !== '"') throw refused();
          const key = string(); if (keys.has(key)) throw refused(); keys.add(key);
          space(); if (text[cursor++] !== ':') throw refused();
        }
        visit(depth + 1); space();
        if (text[cursor] === end) { cursor++; return; }
        if (text[cursor++] !== ',') throw refused();
      }
    }
    const scalar = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(cursor));
    if (!scalar || !Number.isFinite(Number(scalar[0])) && !['true', 'false', 'null'].includes(scalar[0])) throw refused();
    cursor += scalar[0].length;
  };
  visit(0); space(); if (cursor !== text.length) throw refused();
  return JSON.parse(text);
}

export const abemaAppExact = (value: unknown, names: string[]): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
  Reflect.ownKeys(value).every(name => typeof name === 'string') &&
  Reflect.ownKeys(value).sort().join(',') === [...names].sort().join(',') &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);

export const abemaAppToken = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{1,8192}$/.test(value);
