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
it('preserves recovery terminology, placeholders and readable labels', () => {
  const base = flat(i18n.global.getLocaleMessage('en'));
  const tokens = (s: string) => s.match(/\{\w+\}|AES-256-GCM|PGlite|SHA256|\b(?:48|80|20)\b/g)?.sort() ?? [];
  const audit: Record<string, string> = {
    ja: '監査証跡',
    fr: 'Piste d’audit',
    de: 'Prüfprotokoll',
    ko: '감사 추적',
    es: 'Registro de auditoría',
    it: 'Registro di controllo',
    id: 'Jejak audit',
    'pt-BR': 'Trilha de auditoria',
  };
  for (const { value } of LOCALE_OPTIONS) {
    const local = flat(i18n.global.getLocaleMessage(value));
    if (audit[value]) expect(local['.operations.audit']).toBe(audit[value]);
    for (const [k, s] of Object.entries(base)) {
      const translated = local[k]!;
      expect(translated, value + k).not.toContain('\uFFFD');
      if(k==='.move.note')expect(translated,value+k).toMatch(/50.*New API/);
      if (k.startsWith('.move.') || k.startsWith('.dr.') || k.startsWith('.operations.')) {
        expect(translated, value + k).not.toMatch(/^\s*[-•]|^\s*$/);
        expect(tokens(translated), value + k).toEqual(tokens(s));
        if (k.startsWith('.dr.') && value !== 'en') expect(translated, value + k).not.toBe(s);
      }
    }
  }
});
