import { expect, it } from 'vitest';
import { i18n, LOCALE_OPTIONS } from '../src/i18n';
import { phrase } from '../src/phrases';
function flat(o: unknown, prefix = '', out: Record<string, string> = {}) {
  if (typeof o === 'string') out[prefix] = o;
  else if (o && typeof o === 'object') for (const [key, v] of Object.entries(o)) flat(v, prefix + '.' + key, out);
  return out;
}
it('ships each navigation, business and system namespace in each language', () => {
  const base = flat(i18n.global.getLocaleMessage('en'));
  for (const { value } of LOCALE_OPTIONS) {
    const local = flat(i18n.global.getLocaleMessage(value));
    const missing = Object.keys(base).filter((k) => !local[k]);
    expect(missing.slice(0, 10), value).toEqual([]);
    if (!['en', 'zh'].includes(value))
      expect(phrase(value, '', 'Full business data migration')).not.toBe('Full business data migration');
  }
});
