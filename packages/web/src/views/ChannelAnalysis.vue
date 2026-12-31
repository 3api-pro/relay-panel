<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue';
import { useI18n } from 'vue-i18n';
import { get } from '../api/client';
import type { UpstreamBalancesResponse } from '../api/types';
import { analyze, type History } from './channel-analysis';
const props = defineProps<{ balances: UpstreamBalancesResponse }>();
const { t } = useI18n();
const sites = computed(() => [...new Map(props.balances.rows.filter(c => c.siteOk)
  .map(c => [c.siteSlug, c.siteLabel])).entries()].sort(([a], [b]) => a.localeCompare(b)));
const selected = ref('');
const slug = computed(() => sites.value.find(([id]) => id === selected.value)?.[0] ?? sites.value[0]?.[0]);
const days = ref(7);
const filter = ref('');
const empty: History = { points: [], dates: [], failed: [], truncated: [], skipped: 0, engine: '' };
const history = ref<History>(empty);
const busy = ref(false);
const failed = ref(false);
let active: AbortController | undefined;
async function load() {
  active?.abort();
  history.value = empty;
  filter.value = '';
  failed.value = busy.value = false;
  if (!slug.value) return;
  const request = active = new AbortController();
  const deadline = window.setTimeout(() => request.abort(), 60000);
  busy.value = true;
  try {
    const result = await get<History>('/api/upstream/analysis/' + encodeURIComponent(slug.value),
      { query: { days: days.value }, signal: request.signal, silent: true });
    if (active === request) history.value = result;
  } catch {
    if (active === request) failed.value = true;
  } finally {
    window.clearTimeout(deadline);
    if (active === request) busy.value = false;
  }
}
watch([slug, days, () => props.balances], load, { immediate: true });
onBeforeUnmount(() => active?.abort());
const report = computed(() => analyze(props.balances.rows.filter(c => c.siteOk && c.siteSlug === slug.value), history.value));
const visible = computed(() => report.value.rows.filter(r => !filter.value || r.model === filter.value));
const models = computed(() => [...new Set(report.value.rows.map(r => r.model))]);
const incomplete = computed(() => failed.value || history.value.failed.length === days.value);
const changes = computed(() => report.value.rows.reduce((n, r) => n + r.changes.length, 0));
const fmt = (v?: number | null) => v == null ? '—' : Number(v.toFixed(5)).toString();
</script>

<template>
  <section v-if="slug" class="rp-panel min-w-0 space-y-3 p-4 text-xs" data-testid="channel-analysis">
    <header class="flex flex-wrap items-center gap-2">
      <h2 class="mr-auto text-base font-semibold">{{ t('analysis.title') }}</h2>
      <select :value="slug" @change="selected = ($event.target as HTMLSelectElement).value" class="max-w-full rounded-lg border border-subtle bg-surface p-2" :aria-label="t('upstream.colSite')">
        <option v-for="[id, label] in sites" :key="id" :value="id">{{ label }}</option>
      </select>
      <button v-for="n in [7, 30]" :key="n" class="rounded-lg px-3 py-2" :class="days === n && 'bg-accent text-white'"
        :aria-pressed="days === n" @click="days = n">{{ t('upstream.days' + n) }}</button>
    </header>
    <p v-if="busy" role="status">{{ t('common.loading') }}</p>
    <p v-else-if="failed || history.failed.length === days" role="alert" class="text-amber">
      {{ t('upstream.loadFailed') }} <button class="text-accent" @click="load">{{ t('common.retry') }}</button>
    </p>
    <p v-else class="text-muted">{{ history.dates[0] }} – {{ history.dates.at(-1) }} · UTC+8 · {{ t('analysis.sample',
      { cut: history.truncated.length, failed: history.failed.length, skipped: history.skipped }) }}</p>
    <div class="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <div v-for="[label, count] in [[t('upstream.colChannel'), report.health.length],
        [t('analysis.urgent'), report.health.filter(h => h.urgent).length],
        [t('analysis.changes'), changes], [t('analysis.saving'), report.suggestions.length]]"
        :key="label" class="rounded-lg bg-black/5 p-3">
        <p class="text-muted">{{ label }}</p><strong class="tnum text-xl">{{ busy || (incomplete && label !== t('upstream.colChannel') && label !== t('analysis.urgent')) ? '—' : count }}</strong>
      </div>
    </div>
    <div v-if="report.suggestions.length" class="space-y-2 rounded-lg border border-green/30 p-3" data-testid="savings">
      <p class="font-semibold">{{ t('analysis.saving') }}</p>
      <p v-for="{ source, target, estimate } in report.suggestions" :key="source.model + ':' + source.c.id" class="break-words">
        {{ source.model }} · {{ source.c.name }} → {{ target.c.name }}
        <strong class="text-green">≈ {{ fmt(estimate) }} USD</strong>
        · {{ fmt(source.cost) }} × (1 − {{ fmt(target.factor) }} / {{ fmt(source.factor) }})
      </p>
      <p class="text-muted">{{ t('analysis.caution') }}</p>
    </div>
    <p v-else-if="!busy" class="text-muted">{{ t('analysis.noAdvice') }}</p>
    <div class="grid items-start gap-4 xl:grid-cols-2">
      <div class="min-w-0">
        <h3 class="mb-2 font-semibold">{{ t('analysis.health') }} · {{ t('upstream.colDaysLeft') }}</h3>
        <div v-for="h in report.health" :key="h.c.id" class="flex items-center gap-3 border-b border-subtle py-2">
          <strong class="tnum w-10 rounded-lg py-2 text-center" :class="h.score < 80 ? 'bg-red/10 text-red' : 'bg-green/10 text-green'">{{ busy && !h.offline && !h.exhausted ? '—' : h.score }}</strong>
          <div class="min-w-0 flex-1">
            <p class="truncate font-semibold">{{ h.c.name }}</p>
            <p class="text-muted">{{ t('analysis.logs', { n: incomplete ? '—' : h.samples, e: !incomplete && history.engine === 'newapi' ? h.errors : '—' }) }}
              · {{ t('upstream.colRate') }} {{ fmt(h.c.rateMultiplier) }}</p>
          </div>
          <div class="text-right" :class="h.urgent && 'text-red'">
            <div>{{ h.c.remaining == null ? '—' : fmt(h.c.remaining) + ' USD' }}</div>
            <span v-if="h.urgent">{{ t('upstream.lowBadge') }} · </span>
            {{ h.exhausted ? 0 : h.c.daysLeft == null ? '—' : h.c.daysLeft.toFixed(1) }} d
          </div>
        </div>
        <p class="mt-2 leading-relaxed text-muted">{{ t('analysis.rules', { days: balances.days }) }}</p>
      </div>
      <div class="min-w-0">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="font-semibold">{{ t('analysis.compare') }}</h3>
          <select v-model="filter" :aria-label="t('finance.colModel')" class="max-w-full rounded-lg border border-subtle bg-surface p-2">
            <option value="">{{ t('finance.colModel') }} · {{ models.length }}</option>
            <option v-for="model in models" :key="model">{{ model }}</option>
          </select>
        </div>
        <p class="my-2 leading-relaxed text-muted">{{ t('analysis.factor') }}</p>
        <div class="max-h-96 overflow-y-auto">
          <details v-for="r in visible" :key="r.model + ':' + r.c.id" class="border-b border-subtle py-2">
            <summary class="cursor-pointer break-words">
              <strong>{{ r.model }}</strong> · {{ r.c.name }}
              <span class="tnum"> · {{ t('upstream.colRate') }} {{ fmt(r.c.rateMultiplier) }}×</span>
              <span class="tnum"> · {{ r.priced ? fmt(r.cost) : '—' }} USD · {{ fmt(r.factor) }}×</span>
              <span v-if="r.changes.length" class="ml-1 text-amber">{{ t('analysis.changes') }} × {{ r.changes.length }}</span>
            </summary>
            <p class="my-2">{{ t('analysis.history') }} · {{ r.priced }} {{ t('finance.colRequests') }}</p>
            <p v-if="!r.series.length" class="text-muted">—</p>
            <div v-for="p in r.series" :key="p.day" class="tnum grid grid-cols-3 py-0.5" :class="p.alert && 'text-amber'">
              <span>{{ p.day }}</span><span>{{ fmt(p.value) }}×</span>
              <span>{{ p.delta == null ? '—' : p.delta.toFixed(2) + '%' }}</span>
            </div>
          </details>
        </div>
      </div>
    </div>
  </section>
</template>
