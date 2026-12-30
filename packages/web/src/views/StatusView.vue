<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '../components/ui';

const { locale, t } = useI18n();
const zh = computed(() => locale.value === 'zh');
const ready = ref<boolean | null>(null);
const checked = ref('');
async function check() {
  ready.value = null;
  try {
    const res = await fetch('/readyz', { cache: 'no-store', signal: AbortSignal.timeout(6000) });
    ready.value = res.ok && (await res.json()).ok === true;
  } catch { ready.value = false; }
  checked.value = new Date().toLocaleString(locale.value);
}
onMounted(check);
</script>

<template>
  <main class="mx-auto flex min-h-screen max-w-lg flex-col justify-center gap-5 p-5">
    <RouterLink to="/" class="font-semibold text-accent">3API.PRO</RouterLink>
    <h1 class="text-2xl font-semibold">{{ zh ? '面板服务状态' : 'Panel status' }}</h1>
    <section class="rp-panel space-y-3 p-6" role="status">
      <p v-if="ready === null">{{ zh ? '正在检查…' : 'Checking…' }}</p>
      <template v-else>
        <p v-if="ready" class="font-semibold text-green">{{ zh ? '面板与数据库连接正常' : 'Panel and database responding' }}</p>
        <p v-else class="font-semibold text-red">{{ zh ? '未能确认服务就绪，请稍后重试' : 'Unable to confirm readiness. Try again later.' }}</p>
        <p class="text-xs text-muted">{{ checked }}</p>
      </template>
      <p class="text-sm text-muted">{{ zh ? '仅检查当前面板及数据库连接，不含接入站点和上游服务。' : 'This check covers the panel and its database only. Connected sites and upstreams are excluded.' }}</p>
      <Button variant="outline" :disabled="ready === null" @click="check">{{ t('common.refresh') }}</Button>
    </section>
  </main>
</template>
