<script setup lang="ts">
import {phrase} from "../phrases";
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { get } from '../api/client';
import { session } from '../api/session';
import { CheckCircle2, ArrowUpRight } from 'lucide-vue-next';
const { locale } = useI18n(),
  l = (a: string, b: string) => (phrase(locale.value,a,b));
const props = defineProps<{ count: number }>();
const state = ref<{ connectedSites: number; emailVerified: boolean; mfaEnabled: boolean; mode: string }>();
const count = computed(() => Math.max(props.count, state.value?.connectedSites ?? 0));
const local = ref(false);
const steps = computed(() => [
  {
    done: !!state.value?.mfaEnabled,
    to: '/settings',
    name: l('保护管理员账号', 'Secure your account'),
    detail: l('在安全设置中开启双重验证。', 'Enable two-factor authentication in settings.'),
  },
  {
    done: !!count.value,
    to: local.value ? '/self-deploy' : '/sites?adopt=1',
    name: local.value ? l('检查安装环境', 'Check environment') : l('连接已有站点', 'Connect a site'),
    detail: local.value
      ? l(
          '检查 Docker、存储和端口，选择引擎及版本。',
          'Check Docker, storage and ports, then select an engine and version.',
        )
      : l(
          '准备管理地址和凭据，首次接入可选只读。',
          'Have the admin URL and credentials ready. Start with read-only access.',
        ),
  },
  {
    done: false,
    to: count.value ? '/sites' : '/notifications',
    name: count.value ? l('核验站点状态', 'Verify site health') : l('设置告警接收方式', 'Set up alerts'),
    detail: count.value
      ? l('打开详情检查连通性与用量。', 'Inspect connectivity and usage on the site page.')
      : l('选择需要接收的通知类别。', 'Select the notifications you need.'),
  },
]);
onMounted(async () => {
  try {
    state.value = await get('/api/onboarding', { silent: true });
  } catch {
    /* Inventory still provides connection status. */
  }
});
</script>
<template>
  <details v-if="session.canWrite.value && state" class="rp-panel p-4" :open="!count" data-testid="guide">
    <summary class="cursor-pointer text-sm font-semibold">
      {{ l('首次安装与接入', 'Getting started') }} · {{ count }} {{ l('个已接入站点', 'sites connected') }}
    </summary>
    <p class="my-3 text-xs text-muted">
      {{ l('开源版可在解压后的项目目录运行', 'From an unpacked release run') }}
      <code class="rounded bg-panel-2 px-1.5 py-1 text-accent">npm run setup</code> · Node.js 22.12+ ·
      127.0.0.1:7100 · Docker Compose <code class="text-accent">npm run docker:up</code>
    </p>
    <div class="flex flex-wrap gap-2 text-sm">
      <button
        v-for="(text, i) in [l('已有站点', 'Existing site'), l('新装引擎', 'New engine')]"
        :key="i"
        :aria-pressed="local === !!i"
        :class="local === !!i ? 'bg-accent/15 text-accent' : 'text-muted'"
        class="rounded-lg px-3 py-2"
        @click="local = !!i"
      >
        {{ text }}
      </button>
    </div>
    <div class="mt-3 grid gap-3 md:grid-cols-3">
      <RouterLink
        v-for="(step, i) in steps"
        :key="i"
        :to="step.to"
        class="rounded-xl border border-border p-4 text-sm hover:border-accent"
      >
        <span class="flex items-center gap-2 font-medium"
          ><CheckCircle2 v-if="step.done" :size="16" class="text-accent" /><span v-else class="text-accent"
            >0{{ i + 1 }}</span
          >{{ step.name }}<ArrowUpRight :size="15" class="ml-auto"
        /></span>
        <p class="mt-2 text-xs leading-5 text-muted">{{ step.detail }}</p></RouterLink
      >
    </div>
  </details>
</template>
