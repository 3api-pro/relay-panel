<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { get, post } from '../api/client';
import type { SitesResponse } from '../api/types';
import Button from '../components/ui/Button.vue';

type Run = {
  id: number; source: 'timer' | 'manual' | 'demo'; mode: string;
  started: string; finished: string | null; rows: { slug: string; outcome: string }[];
};
type Status = { interval: number; next: number | null; demo: boolean; skipped: number; current: Run | null; history: Run[] };
const { t } = useI18n();
const state = ref<Status>();
const demoRun = ref<Run>();
const sites = ref<SitesResponse['sites']>([]);
const selected = ref<string[]>([]);
const mode = ref('verify');
const busy = ref(false);
const error = ref('');
const statusError = ref(false);
const active = ref<number>();
let timer: number | undefined, stopped = false, version = 0;
const emit = defineEmits<{ changed: [] }>();
const runs = computed(() => [demoRun.value, state.value?.current, ...(state.value?.history ?? [])].filter((r): r is Run => !!r));
const run = computed(() => runs.value.find(r => r.id === active.value) ?? runs.value[0]);
const failed = computed(() => run.value?.rows.filter(r => !['healthy', 'pending'].includes(r.outcome)).map(r => r.slug) ?? []);
const time = (date: number | string) => new Date(date).toLocaleString();
async function refresh() {
  const id = ++version;
  window.clearTimeout(timer);
  try {
    const result = await get<Status>('/api/ops/patrol', { silent: true });
    if (id !== version) return;
    if (state.value?.current && !result.current) emit('changed');
    state.value = result;
    statusError.value = false;
  } catch { if (id === version) statusError.value = true; }
  finally {
    if (!stopped && id === version) timer = window.setTimeout(refresh, state.value?.current ? 2000 : 15000);
  }
}
async function loadSites() {
  try {
    const res = await get<SitesResponse>('/api/sites', { silent: true });
    sites.value = res.sites.filter(s => s.status !== 'destroyed');
  } catch { error.value = t('alerts.loadFailed'); }
}
async function start(slugs: string[], task: string) {
  if (busy.value || state.value?.current || !state.value) return;
  busy.value = true;
  error.value = '';
  try {
    if (state.value.demo) {
      demoRun.value = await get<Run>('/api/ops/preview', { silent: true, query: { slugs: slugs.join(','), mode: task } });
      active.value = demoRun.value.id;
    } else {
      const result = await post<{ id: number }>('/api/ops/patrol', { slugs, mode: task }, { silent: true });
      active.value = result.id;
    }
  } catch (e) { error.value = e instanceof Error ? e.message : t('alerts.loadFailed'); }
  finally { await refresh(); busy.value = false; }
}
onMounted(() => { void refresh(); void loadSites(); });
onBeforeUnmount(() => { stopped = true; window.clearTimeout(timer); });
</script>

<template>
  <section class="rp-panel min-w-0 space-y-3 p-4 text-xs" data-testid="patrol">
    <header class="flex flex-wrap items-center gap-3">
      <h2 class="mr-auto text-base font-semibold">{{ t('patrol.title') }}</h2>
      <RouterLink class="text-accent" to="/batch">{{ t('patrol.batch') }} ↗</RouterLink>
      <Button variant="outline" size="sm" @click="refresh(); loadSites()">{{ t('common.refresh') }}</Button>
    </header>
    <p v-if="error || statusError" role="alert" class="break-words text-red">{{ error || t('alerts.loadFailed') }}</p>
    <template v-if="state">
      <p class="text-muted">
        {{ state.interval ? t('patrol.schedule', { seconds: state.interval / 1000, next: state.next ? time(state.next) : '—', skipped: state.skipped }) : t('patrol.off') }}
      </p>
      <p>{{ t('patrol.rules') }}</p>
      <div class="grid items-start gap-4 lg:grid-cols-2">
        <div class="space-y-3">
          <div class="flex flex-wrap items-center gap-2">
            <select v-model="mode" class="rounded-lg border border-subtle bg-surface p-2" :aria-label="t('patrol.task')">
              <option v-for="m in ['health', 'channels', 'verify']" :key="m" :value="m">{{ t('patrol.' + m) }}</option>
            </select>
            <button class="text-accent" @click="selected = selected.length ? [] : sites.slice(0, 50).map(s => s.slug)">
              {{ selected.length ? t('patrol.clear') : t('patrol.select') }} · {{ selected.length }}/50
            </button>
          </div>
          <div class="grid max-h-44 grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2">
            <label v-for="s in sites" :key="s.slug" class="flex min-w-0 items-center gap-2 rounded-lg bg-black/5 p-2">
              <input v-model="selected" type="checkbox" :value="s.slug" :disabled="selected.length >= 50 && !selected.includes(s.slug)" />
              <span class="truncate">{{ s.label }} · {{ s.slug }}</span>
            </label>
          </div>
          <Button size="sm" :loading="busy" :disabled="statusError || !selected.length || busy || !!state.current" @click="start(selected, mode)">
            {{ state.demo ? t('patrol.preview') : t('patrol.start') }}
          </Button>
          <p class="text-muted">{{ t('patrol.note') }}</p>
        </div>
        <div class="min-w-0 space-y-2">
          <p v-if="state.current" role="status">{{ t('patrol.running') }} · {{ state.current.rows.filter(r => r.outcome !== 'pending').length }}/{{ state.current.rows.length }}</p>
          <template v-if="run">
            <select :value="run.id" class="w-full rounded-lg border border-subtle bg-surface p-2" :aria-label="t('patrol.history')"
              @change="active = Number(($event.target as HTMLSelectElement).value)">
              <option v-for="item in runs" :key="item.id" :value="item.id">#{{ item.id }} · {{ t('patrol.' + item.source) }} · {{ t('patrol.' + item.mode) }} · {{ time(item.started) }}</option>
            </select>
            <div class="max-h-52 overflow-y-auto" data-testid="patrol-results">
              <div v-for="row in run.rows" :key="row.slug" class="flex justify-between gap-2 border-b border-subtle py-2">
                <RouterLink class="truncate text-accent" :to="'/sites/' + row.slug">{{ row.slug }}</RouterLink>
                <span :class="row.outcome === 'healthy' ? 'text-green' : 'text-amber'">{{ t('patrol.' + row.outcome) }}</span>
              </div>
            </div>
            <p v-if="run.finished" class="text-muted">{{ t('patrol.finished') }} · {{ time(run.finished) }}</p>
            <Button v-if="run.finished && failed.length" size="sm" variant="outline" :disabled="busy || statusError || !!state.current"
              @click="start(failed.slice(0, 50), 'verify')">{{ t('patrol.retry') }} ({{ Math.min(failed.length, 50) }})</Button>
          </template>
          <p v-else class="text-muted">{{ t('patrol.empty') }}</p>
        </div>
      </div>
    </template>
  </section>
</template>
