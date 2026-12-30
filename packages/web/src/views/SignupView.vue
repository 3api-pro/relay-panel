<script setup lang="ts">
import { onMounted, ref, computed } from 'vue';
import { setLocale } from '../i18n';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { get, post, ApiError } from '../api/client';
import { afterLogin, rememberPlan, savedPlan, track, validPlan } from '../api/acquisition';
import { session } from '../api/session';
import type { Me } from '../api/types';
import Button from '../components/ui/Button.vue';
import Field from '../components/ui/Field.vue';
import Input from '../components/ui/Input.vue';
import ThemeToggle from '../components/ThemeToggle.vue';
import LanguageSwitcher from '../components/LanguageSwitcher.vue';

const route = useRoute();
const router = useRouter();
if (route.query.lang === 'zh' || route.query.lang === 'en') setLocale(route.query.lang);
const { t, locale } = useI18n();
const zh = computed(() => locale.value === 'zh');
const plan = computed(() => validPlan(route.query.plan) ?? savedPlan());
const planName = computed(() => ({ free: 'Free', pro: 'Pro', scale: 'Scale' }[plan.value ?? 'free']));
const official = location.hostname === 'panel.3api.pro';
const failed = ref(false);
const requestLink = computed(() => {
  const action = closed.value ? 'Waitlist' : 'Invitation';
  return 'mailto:support@3api.pro?subject=' + encodeURIComponent('3API.PRO ' + action + ' / ' + planName.value);
});

type SignupMode = 'open' | 'invite' | 'closed';
const mode = ref<SignupMode>('closed');
const modeLoaded = ref(false);

const email = ref('');
const password = ref('');
const displayName = ref('');
const inviteToken = ref('');
const loading = ref(false);
const error = ref('');

const inviteRequired = computed(() => mode.value === 'invite');
const closed = computed(() => mode.value === 'closed');

onMounted(() => {
  if (plan.value) rememberPlan(plan.value);
  track('signup_view');
  void loadMode();
});
async function loadMode() {
  failed.value = false;
  modeLoaded.value = false;
  try {
    const cfg = await get<{ signupMode: SignupMode }>('/api/auth/config', { silent: true, skipAuthRedirect: true });
    if (!['open', 'invite', 'closed'].includes(cfg?.signupMode)) throw new Error();
    mode.value = cfg.signupMode;
    // 邀请码可从链接预填：/signup?invite=xxxx
    const q = route.query.invite;
    if (typeof q === 'string') inviteToken.value = q;
  } catch {
    failed.value = true;
  } finally {
    modeLoaded.value = true;
  }
}

async function submit(): Promise<void> {
  if (loading.value || !modeLoaded.value || failed.value || closed.value) return;
  error.value = '';
  if (!email.value || !password.value) {
    error.value = t('signup.errorEmpty');
    return;
  }
  if (password.value.length < 8) {
    error.value = t('signup.errorPasswordShort');
    return;
  }
  if (inviteRequired.value && !inviteToken.value.trim()) {
    error.value = t('signup.errorInviteRequired');
    return;
  }
  loading.value = true;
  try {
    const body: Record<string, string> = { email: email.value, password: password.value };
    if (displayName.value.trim()) body.displayName = displayName.value.trim();
    if (inviteToken.value.trim()) body.inviteToken = inviteToken.value.trim();
    const created = await post<{ verificationRequired?: boolean }>('/api/auth/signup', body, { silent: true, skipAuthRedirect: true });
    rememberPlan(plan.value);
    if (created.verificationRequired) { await router.push('/account-recovery?sent=1'); return; }
    // 注册成功后直接登录，进入面板
    const me = await post<Me>('/api/auth/login', { email: email.value, password: password.value }, { silent: true, skipAuthRedirect: true });
    session.setUser(me);
    await router.push(afterLogin(me.role, undefined, plan.value));
  } catch (err) {
    error.value = err instanceof ApiError ? err.message : t('signup.errorFail');
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="relative flex min-h-screen items-center justify-center p-4">
    <div class="absolute right-4 top-4 flex items-center gap-2">
      <LanguageSwitcher />
      <ThemeToggle />
    </div>

    <div class="rp-page w-full max-w-[360px] py-14">
      <div class="mb-7 text-center">
        <div
          class="mx-auto mb-4 flex size-12 items-center justify-center rounded-2xl border border-[var(--glass-border)] bg-[var(--glass-bg)] text-[19px] font-bold text-accent shadow-[inset_0_1px_0_var(--glass-highlight),var(--glass-shadow)] backdrop-blur-xl"
        >
          3<span class="text-violet">A</span>
        </div>
        <p class="text-[22px] font-semibold tracking-tight">
          3API<span class="text-accent">.PRO</span>
        </p>
        <p class="mt-1 text-xs text-muted">{{ t('signup.tagline') }}</p>
      </div>

      <p v-if="plan" class="mb-4 text-center text-sm text-accent">
        {{ zh ? '已选套餐' : 'Selected plan' }} · {{ planName }}
      </p>
      <div v-if="failed" role="alert" class="rp-glass space-y-3 p-6 text-center">
        <p>{{ zh ? '暂时无法获取注册方式' : 'Registration settings unavailable' }}</p>
        <Button block @click="loadMode">{{ t('common.retry') }}</Button>
      </div>
      <p v-else-if="!modeLoaded" role="status" class="text-center">{{ zh ? '正在检查注册方式…' : 'Checking registration…' }}</p>
      <div v-else-if="closed" class="rp-glass space-y-3 p-6 text-center">
        <p class="text-[13px] text-muted">{{ t('signup.closed') }}</p>
        <p v-if="official"><a class="text-accent underline" :href="requestLink" @click="track('invite_click')">{{ zh ? '发送邮件加入候补' : 'Join waitlist by email' }}</a></p>
        <Button variant="ghost" block @click="router.push('/login')">{{ t('signup.toLogin') }}</Button>
      </div>

      <form v-else class="rp-glass space-y-4 p-6" @submit.prevent="submit">
        <div v-if="inviteRequired" class="rounded-lg bg-accent/10 p-3 text-sm">
          <p>{{ zh ? '目前仅限邀请注册。已有邀请码可直接填写。' : 'Invitation only. Enter your code below if you have one.' }}</p>
          <a v-if="official" :href="requestLink" class="mt-2 inline-block text-accent underline" @click="track('invite_click')">
            {{ zh ? '邮件申请邀请码' : 'Request an invitation by email' }} · support@3api.pro
          </a>
          <p v-else>{{ zh ? '请联系实例管理员获取邀请码。' : 'Contact your administrator for an invite.' }}</p>
        </div>
        <Field :label="t('signup.email')">
          <Input v-model="email" type="email" placeholder="you@example.com" autocomplete="username" autofocus />
        </Field>
        <Field :label="t('signup.displayName')">
          <Input v-model="displayName" type="text" :placeholder="t('signup.displayNamePlaceholder')" autocomplete="nickname" />
        </Field>
        <Field :label="t('signup.password')" :error="inviteRequired ? '' : error">
          <Input v-model="password" type="password" placeholder="········" autocomplete="new-password" />
        </Field>
        <Field v-if="inviteRequired" :label="t('signup.invite')" :error="error">
          <Input v-model="inviteToken" type="text" :placeholder="t('signup.invitePlaceholder')" />
        </Field>
        <Button variant="primary" type="submit" block :loading="loading">{{ t('signup.submit') }}</Button>
      </form>

      <p class="mt-4 text-center text-[11px] text-muted/80">
        {{ t('signup.haveAccount') }}
        <RouterLink :to="plan ? { path: '/login', query: { plan } } : '/login'" class="text-accent hover:underline">{{ t('signup.toLogin') }}</RouterLink>
      </p>
    </div>
  </div>
</template>
