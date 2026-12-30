<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { get } from '../api/client';
import type { AlertView, FinanceSummaryResponse as Report, SiteView } from '../api/types';
import FinanceTrendChart from '../components/finance/FinanceTrendChart.vue';
import { compareSites, issues, periods } from './operations';

const props = defineProps<{ sites: SiteView[]; alerts: AlertView[]; revision: number }>();
const { t, locale } = useI18n();
const days = ref<7 | 30>(7);
const report = ref<Report>();
const previous = ref<Report>();
const busy = ref(false);
const error = ref('');
const expanded = ref(false);
let current: AbortController | undefined;

async function load() {
  current?.abort();
  const controller = current = new AbortController();
  const [range, prior] = periods(days.value);
  const fetchRange = (query: typeof range) => get<Report>('/api/finance/summary', {
    silent: true, query, signal: controller.signal,
  });
  const timer = window.setTimeout(() => controller.abort(), 60000);
  busy.value = true;
  report.value = previous.value = undefined;
  error.value = '';
  expanded.value = false;
  try {
    const result = await fetchRange(range);
    if (controller !== current) return;
    report.value = result;
    const old = await fetchRange(prior);
    if (controller === current) previous.value = old;
  } catch (e) {
    if (controller === current) error.value = e instanceof Error ? e.message : t('finance.loadFailed');
  } finally {
    window.clearTimeout(timer);
    if (controller === current) busy.value = false;
  }
}
watch([days, () => props.revision], load, { immediate: true });
onBeforeUnmount(() => current?.abort());
const comparison = computed(() => report.value && compareSites(report.value, previous.value));
const problems = computed(() => issues(props.sites, props.alerts, report.value));
const stats = computed(() => {
  const v = report.value?.totals;
  if (!v) return [];
  return [
    [t('finance.statRevenue'), money(v.coverage.availableSites ? v.revenue : null)],
    [t('finance.colCost'), money(v.coverage.costedSites ? v.cost : null)],
    [t('finance.colProfit'), money(v.coverage.costedSites ? v.profit : null)],
    [t('finance.colMarginPct'), v.costedRevenue > 0 ? (100 * v.profit / v.costedRevenue).toFixed(1) + '%' : '—'],
  ];
});
function money(n: number | null, signed = false) {
  return n == null ? '—' : n.toLocaleString(locale.value, { minimumFractionDigits: 2,
    maximumFractionDigits: 4, signDisplay: signed ? 'exceptZero' : 'auto' });
}
</script>

<template>
  <section class="rp-panel min-w-0 space-y-4 p-4" data-testid="operations">
    <header class="flex flex-wrap items-center justify-between gap-2">
      <RouterLink to="/finance" class="font-semibold hover:text-accent">{{ t('overview.dashboard') }} ↗</RouterLink>
      <div class="flex gap-1 rounded-lg bg-black/5 p-1">
        <button v-for="n in ([7, 30] as const)" :key="n" :aria-pressed="days === n"
          class="rounded-md px-3 py-1 text-xs font-medium" :class="days === n && 'bg-accent text-white'"
          @click="days = n">{{ t('finance.range' + n + 'd') }}</button>
      </div>
    </header>
    <div v-if="error" role="alert" class="break-words text-sm text-amber">
      {{ report ? t('overview.change') : t('finance.loadFailed') }} · {{ error }}
      <button class="text-accent" @click="load">{{ t('common.retry') }}</button>
    </div>
    <p v-if="busy && !report" role="status" class="text-sm text-muted">{{ t('common.loading') }}</p>
    <template v-if="report && comparison">
      <p class="text-xs text-muted">{{ report.from }} – {{ report.to }} · UTC+8 · {{ report.costUnit }} · {{ t('finance.coverage', { ...report.totals.coverage }) }}</p>
      <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div v-for="[title, value] in stats" :key="title" class="rounded-xl bg-black/5 p-3">
          <p class="text-xs text-muted">{{ title }}</p>
          <p class="tnum mt-1 break-words text-xl font-semibold">{{ value }}</p>
        </div>
      </div>
      <div class="grid items-start gap-5 xl:grid-cols-2">
        <div class="min-w-0">
          <h3 class="mb-2 text-sm font-semibold">{{ t('finance.trendTitle') }}</h3>
          <FinanceTrendChart :points="report.trend" :cost-unit="report.costUnit" />
          <div class="mt-3 rounded-xl border border-[var(--glass-border)] p-3">
            <h3 class="text-sm font-medium">{{ t('overview.change') }}</h3>
            <p v-if="busy" class="text-xs text-muted">{{ t('common.loading') }}</p>
            <template v-else-if="previous">
              <p class="my-1 text-xs text-muted">{{ previous.from }} – {{ previous.to }} · {{ t('overview.comparable', { n: comparison.count }) }}</p>
              <p v-if="comparison.count" class="tnum text-sm">
                {{ money(comparison.base) }} → {{ money(comparison.total) }}
                <strong :class="comparison.delta! > 0 ? 'text-amber' : 'text-green'">
                  {{ money(comparison.delta, true) }}
                  <span v-if="comparison.percent != null">({{ money(comparison.percent, true) }}%)</span>
                </strong>
              </p>
              <p v-else>—</p>
            </template>
          </div>
        </div>
        <div class="min-w-0">
          <h3 class="mb-2 text-sm font-semibold">{{ t('overview.ranking') }} · {{ report.costUnit }}</h3>
          <div class="overflow-x-auto">
            <table class="tnum w-full whitespace-nowrap text-right text-xs" data-testid="ranking">
              <thead class="text-muted"><tr>
                <th class="text-left">{{ t('finance.colSite') }}</th><th>{{ t('finance.colProfit') }}</th>
                <th>{{ t('finance.colCost') }}</th><th>Δ {{ t('finance.colCost') }}</th>
              </tr></thead>
              <tbody>
                <tr v-for="(row, i) in comparison.rows.slice(0, expanded ? undefined : 5)" :key="row.slug" class="border-b border-[var(--glass-border)]">
                  <td class="py-2 pr-2 text-left">
                    <RouterLink class="block max-w-40 truncate hover:text-accent" :to="'/sites/' + row.slug">{{ i + 1 }}. {{ row.label }}</RouterLink>
                    <span class="text-muted">{{ row.costSource === 'ratio' ? t('finance.sourceRatio', { ratio: money((row.costRatio ?? 0) * 100) }) : t('finance.sourceEngine') }}</span>
                  </td>
                  <td :class="row.profit! < 0 ? 'text-red' : 'text-green'">{{ money(row.profit) }}</td>
                  <td class="pl-3">{{ money(row.cost) }}</td><td class="pl-3">{{ money(row.delta, true) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="!comparison.rows.length" class="py-3 text-xs text-muted">{{ t('finance.pricingHint') }}</p>
          <button v-if="comparison.rows.length > 5" class="mt-2 text-xs text-accent" :aria-expanded="expanded" @click="expanded = !expanded">
            {{ t('finance.detailTitle') }} ({{ comparison.rows.length }}) {{ expanded ? '↑' : '↓' }}
          </button>
          <p class="mt-3 text-xs text-muted">{{ t('finance.revenueSource') }}</p>
        </div>
      </div>
    </template>
    <div v-if="problems.length" class="border-t border-[var(--glass-border)] pt-3" data-testid="issues">
      <h3 class="mb-2 text-sm font-semibold">{{ t('overview.attention') }} · {{ problems.length }}</h3>
      <RouterLink v-for="p in problems" :key="p.site.slug" :to="'/sites/' + p.site.slug"
        class="flex flex-wrap gap-2 py-1 text-xs hover:text-accent">
        <strong>{{ p.site.label }}</strong>
        <span v-if="p.down" class="text-red">{{ t('finance.siteError') }}</span>
        <span v-if="p.open" class="text-amber">{{ t('overview.openAlerts', { n: p.open }) }}</span>
        <span v-if="p.loss" class="text-red">{{ t('overview.loss') }}</span>
        <span v-if="p.missing" class="text-muted">{{ t('overview.missing') }}</span>
      </RouterLink>
    </div>
  </section>
</template>
