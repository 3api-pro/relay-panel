<script setup lang="ts">
import {phrase} from "../phrases";
import { ref, onMounted, computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { get } from '../api/client';
const { locale } = useI18n(),
  l = (a: string, b: string) => (phrase(locale.value,a,b));
interface Health {
  requests: number;
  errors: number;
  slow: number;
  uptime: number;
  rss: number;
  database: string;
  latency: number;
  checks: Record<string, boolean>;
  queries?: {
    count: number;
    slow: number;
    errors: number;
    recent: { operation: string; id: string; ms: number; at: string; failed: boolean }[];
  };
}
const health = ref<Health>(),
  failed = ref(false),
  loading = ref(false);
const labels = computed<Record<string, string>>(() => ({
  database: l('数据库', 'Database'),
  secret: l('加密密钥', 'Encryption key'),
  monitor: l('监控', 'Monitoring'),
  backup: l('自动备份', 'Scheduled backups'),
}));
async function inspect() {
  loading.value = true;
  try {
    health.value = await get<Health>('/api/admin/diagnostics');
    failed.value = false;
  } catch {
    failed.value = true;
  } finally {
    loading.value = false;
  }
}
onMounted(inspect);
</script>
<template>
  <section class="rp-panel space-y-3 p-4 text-sm" data-testid="diagnostics">
    <button class="float-right text-accent" :disabled="loading" @click="inspect">
      {{ l('重新诊断', 'Run checks') }}
    </button>
    <h2 class="font-semibold">{{ l('系统自诊断', 'System diagnostics') }}</h2>
    <p v-if="failed" role="alert">{{ l('检测失败，请检查连接', 'Checks failed. Check connectivity.') }}</p>
    <template v-else-if="health">
      <div class="flex flex-wrap gap-3">
        <span v-for="(ok, k) in health.checks" :key="k" :class="ok ? 'text-emerald-500' : 'text-amber'"
          >{{ labels[k] }} · {{ ok ? l('正常', 'OK') : l('未启用或异常', 'Off or unavailable') }}</span
        >
      </div>
      <p>
        {{ health.database }} · {{ health.latency }} ms · RSS {{ health.rss }} MiB · {{ l('运行时间', 'Uptime') }}
        {{ health.uptime }} s
      </p>
      <p>API {{ health.requests }} · 5xx {{ health.errors }} · ≥1s {{ health.slow }}</p>
      <details v-if="health.queries">
        <summary class="cursor-pointer">
          {{ l('慢查询', 'Slow queries') }} ≥250 ms · {{ health.queries.slow }} / {{ health.queries.count }} ·
          {{ l('失败', 'Errors') }} {{ health.queries.errors }}
        </summary>
        <p class="my-2 text-muted">
          {{
            l(
              '当前进程最近 100 条慢查询和错误，按耗时排序，仅显示指纹。',
              'Last 100 slow or failed queries in this process, longest first. Fingerprints only.',
            )
          }}
        </p>
        <p
          v-for="(q, i) in [...health.queries.recent].sort((a, b) => b.ms - a.ms)"
          :key="i"
          class="font-mono text-xs"
        >
          {{ new Date(q.at).toLocaleString(locale) }} · {{ q.operation }} {{ q.id }} · {{ q.ms }} ms
          {{ q.failed ? '✕' : '' }}
        </p>
      </details></template
    >
  </section>
</template>
