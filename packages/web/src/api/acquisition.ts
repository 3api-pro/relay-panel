import { loginRedirect } from './login-redirect';

export type Plan = 'free' | 'pro' | 'scale';
export function validPlan(value: unknown): Plan | undefined {
  return value === 'free' || value === 'pro' || value === 'scale' ? value : undefined;
}

// Only remember the product, never invitation codes, emails or verification links.
const key = '3api.plan';
export function rememberPlan(plan?: Plan): void {
  try {
    if (plan && plan !== 'free') localStorage.setItem(key, JSON.stringify({ plan, until: Date.now() + 86400000 }));
    else localStorage.removeItem(key);
  } catch { /* Storage may be disabled. */ }
}

export function savedPlan(): Plan | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    if (saved?.until > Date.now()) return validPlan(saved.plan);
  } catch { /* Ignore expired or malformed values. */ }
}

export function afterLogin(role: string, redirect?: unknown, selected?: Plan): string {
  const plan = selected ?? savedPlan();
  rememberPlan();
  if (redirect) return loginRedirect(redirect);
  return role === 'operator' && plan && plan !== 'free' ? '/billing?plan=' + plan : '/';
}

type EventName = 'welcome' | 'demo_click' | 'invite_click' | 'signup_view' | 'billing_view'
  | 'guide_existing' | 'guide_local' | 'guide_step' | 'community_click' | 'release_click' | 'install_open' | 'install_copy' | 'install_confirmed' | 'pr_click' | 'issue_click' | 'choose_free' | 'choose_pro' | 'choose_scale';

export function track(event: EventName): void {
  if (navigator.doNotTrack === '1') return;
  void fetch('/api/public/events', {
    method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event }),
  }).catch(() => {});
}
