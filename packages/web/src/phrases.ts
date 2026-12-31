const messages = import.meta.glob<Record<string, string>>('./phrases/*.json', { eager: true, import: 'default' });
export function phrase(locale: string, zh: string, en: string): string {
  if (locale === 'zh') return zh;
  const dict = messages['./phrases/' + locale + '.json'];
  return dict && Object.hasOwn(dict, en) ? dict[en]! : en;
}
