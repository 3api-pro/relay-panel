<script setup lang="ts">
import { session } from '../api/session';
import { watch } from 'vue';
import OperationsPanel from './OperationsPanel.vue';
import OnboardingCard from '../components/OnboardingCard.vue';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { Activity, ArrowRight, CircleDollarSign, HeartPulse, Server } from 'lucide-vue-next';
import { get } from '../api/client';
import type { AlertsResponse, AlertView, SitesResponse, SiteView } from '../api/types';
import { summarizeUsage } from './overview-usage';
import Button from '../components/ui/Button.vue';
import Badge from '../components/ui/Badge.vue';
import EmptyState from '../components/ui/EmptyState.vue';
import Skeleton from '../components/ui/Skeleton.vue';
import StatCard from '../components/ui/StatCard.vue';
import StatusDot from '../components/ui/StatusDot.vue';

const router = useRouter();
const { t, locale } = useI18n();
const l = (zh: string, en: string) => (locale.value === 'zh' ? zh : en);
const layoutKey = 'rp:dashboard:1:' + JSON.stringify([session.state.user?.email, session.state.workspaceName]);
const defaults = { stats: true, operations: true, alerts: true, grid: true, pin: '', interval: 30 };
const layout = ref({ ...defaults });
try {
  const saved = JSON.parse(localStorage.getItem(layoutKey) ?? '{}');
  for (const k of ['stats', 'operations', 'alerts', 'grid'] as const)
    if (typeof saved[k] === 'boolean') layout.value[k] = saved[k];
  if (typeof saved.pin === 'string') layout.value.pin = saved.pin;
  if ([0, 30, 60, 300].includes(saved.interval)) layout.value.interval = saved.interval;
} catch {}
watch(
  layout,
  (v) => {
    try {
      localStorage.setItem(layoutKey, JSON.stringify(v));
    } catch {}
  },
  { deep: true },
);
const limit = ref(24),
  customizing = ref(false);
const ordered = computed(() =>
  [...visibleSites.value]
    .sort((a, b) => Number(b.slug === layout.value.pin) - Number(a.slug === layout.value.pin))
    .slice(0, limit.value),
);
function schedule() {
  if (timer !== null) window.clearInterval(timer);
  timer = layout.value.interval
    ? window.setInterval(() => {
        if (!document.hidden) void refresh();
      }, layout.value.interval * 1000)
    : null;
}
watch(() => layout.value.interval, schedule);

const sites = ref<SiteView[]>([]);
const alerts = ref<AlertView[]>([]);
const loading = ref(true);
const loadError = ref('');

let timer: number | null = null;

let pending: AbortController | undefined;
const revision = ref(0);
const refreshing = ref(false);
const alertsUnavailable = ref(false);
const lastUpdate = ref('');

async function refresh(): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  pending = new AbortController();
  const { signal } = pending;
  const deadline = window.setTimeout(() => pending?.abort(), 20_000);
  const [inventory, incidents] = await Promise.allSettled([
    get<SitesResponse>('/api/sites', { signal, silent: true }),
    get<AlertsResponse>('/api/alerts', { signal, silent: true, query: { status: 'open' } }),
  ]);
  window.clearTimeout(deadline);
  pending = undefined;
  if (inventory.status === 'fulfilled' && Array.isArray(inventory.value?.sites)) {
    sites.value = inventory.value.sites;
    loadError.value = '';
    lastUpdate.value = new Date().toLocaleTimeString();
  } else {
    loadError.value = t('overview.loadFailed');
  }
  if (incidents.status === 'fulfilled' && Array.isArray(incidents.value?.alerts)) {
    alerts.value = incidents.value.alerts;
    alertsUnavailable.value = false;
  } else {
    alertsUnavailable.value = true;
  }
  loading.value = false;
  refreshing.value = false;
}

onMounted(() => {
  void refresh();
  schedule();
});
onBeforeUnmount(() => {
  pending?.abort();
  if (timer !== null) window.clearInterval(timer);
});

// ---- 统计聚合 ----
const visibleSites = computed(() => sites.value.filter((s) => s.status !== 'destroyed'));

const healthStat = computed(() => {
  const probed = visibleSites.value.filter((s) => typeof s.ok === 'boolean');
  if (probed.length === 0) return { value: '—', hint: t('overview.healthyNoData'), tone: 'default' as const };
  const up = probed.filter((s) => s.ok === true).length;
  if (up === probed.length && up < visibleSites.value.length) {
    return { value: `${up}/${visibleSites.value.length}`, hint: coverage(probed.length), tone: 'amber' as const };
  }
  return {
    value: `${up}/${visibleSites.value.length}`,
    hint: up === probed.length ? t('overview.healthyAll') : t('overview.healthyDown', { n: probed.length - up }),
    tone: up === probed.length ? ('green' as const) : ('red' as const),
  };
});

function coverage(n: number): string {
  return t('overview.coverage', { n, total: visibleSites.value.length });
}
const usageStat = computed(() => summarizeUsage(visibleSites.value));
const totals = computed(() => usageStat.value.costs.map(([unit, cost]) => fmtCost(cost, unit)));

function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}
function fmtCost(n: number, unit: string): string {
  const v = n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  return unit ? `${v} ${unit}` : v;
}

// ---- 告警展示 ----
function severityTone(sev: string): 'red' | 'amber' | 'accent' {
  if (sev === 'critical') return 'red';
  if (sev === 'warning') return 'amber';
  return 'accent';
}
function severityText(sev: string): string {
  if (sev === 'critical') return t('overview.severity.critical');
  if (sev === 'warning') return t('overview.severity.warning');
  return t('overview.severity.info');
}
function relTime(iso: string): string {
  const time = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`).getTime();
  if (Number.isNaN(time)) return iso;
  const diff = Date.now() - time;
  const min = Math.floor(diff / 60_000);
  if (min < 1) return t('overview.relTime.justNow');
  if (min < 60) return t('overview.relTime.minAgo', { n: min });
  const h = Math.floor(min / 60);
  if (h < 24) return t('overview.relTime.hourAgo', { n: h });
  return t('overview.relTime.dayAgo', { n: Math.floor(h / 24) });
}

// ---- 站点卡 ----
function siteStatus(s: SiteView): string {
  if (s.status === 'active' && s.ok === false) return 'down';
  return s.status;
}
function openSite(s: SiteView): void {
  void router.push(`/sites/${s.slug}`);
}
function jobKindText(kind: string): string {
  const known = ['provision', 'upgrade', 'start', 'stop', 'destroy'];
  return known.includes(kind) ? t(`overview.jobKind.${kind}`) : kind;
}
</script>

<template>
  <div class="space-y-5">
    <div class="flex flex-wrap items-center justify-end gap-3 text-xs text-muted" aria-live="polite">
      <span v-if="loadError" class="text-red">{{ loadError }}</span>
      <span v-if="alertsUnavailable" class="text-amber">{{ t('overview.alertsUnavailable') }}</span>
      <span v-if="lastUpdate" class="tnum">{{ t('overview.sitesSection') }} · {{ lastUpdate }}</span>
      <Button
        size="sm"
        variant="outline"
        :loading="refreshing"
        :disabled="refreshing"
        @click="
          revision++;
          refresh();
        "
      >
        {{ t('common.refresh') }}
      </Button>
    </div>
    <details
      class="rp-panel px-4 py-3 text-sm"
      data-testid="customize"
      @toggle="customizing = ($event.target as HTMLDetailsElement).open"
    >
      <summary class="cursor-pointer font-semibold">{{ l('自定义驾驶舱', 'Customize dashboard') }}</summary>
      <div v-if="customizing" class="mt-3 flex flex-wrap items-center gap-4">
        <label v-for="(k, i) in ['stats', 'operations', 'alerts', 'grid'] as const" :key="k"
          ><input type="checkbox" v-model="layout[k]" />
          {{ [l('指标', 'Metrics'), l('经营趋势', 'Trends'), l('告警', 'Alerts'), l('站点', 'Sites')][i] }}</label
        >
        <label class="min-w-0"
          >{{ l('置顶站点', 'Pin site') }}
          <select class="max-w-full rounded border border-border bg-panel p-2" v-model="layout.pin">
            <option value="">—</option>
            <option v-for="s in visibleSites" :key="s.slug" :value="s.slug">{{ s.label }}</option>
          </select></label
        >
        <label
          >{{ l('刷新', 'Refresh') }}
          <select v-model="layout.interval" class="rounded border border-border bg-panel p-2">
            <option :value="0">{{ l('手动', 'Manual') }}</option>
            <option v-for="n in [30, 60, 300]" :key="n" :value="n">{{ n }} s</option>
          </select></label
        >
        <button class="text-accent" @click="layout = { ...defaults }">{{ l('恢复默认', 'Reset') }}</button>
      </div>
    </details>
    <OnboardingCard :count="visibleSites.length" />
    <!-- 统计卡 -->
    <div v-if="layout.stats" data-testid="metrics" class="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <StatCard
        :label="t('overview.statSites')"
        :value="loading ? '' : lastUpdate ? visibleSites.length : '—'"
        :loading="loading"
        :icon="Server"
        :hint="t('overview.statSitesHint')"
      />
      <StatCard
        :label="t('overview.statHealthy')"
        :value="loading ? '' : healthStat.value"
        :loading="loading"
        :tone="healthStat.tone"
        :icon="HeartPulse"
        :hint="healthStat.hint"
      />
      <StatCard
        :label="t('overview.stat24hReq')"
        :value="loading ? '' : usageStat.reporting ? fmtInt(usageStat.requests) : '—'"
        :loading="loading"
        :icon="Activity"
        :hint="coverage(usageStat.reporting)"
      />
      <StatCard
        :label="t('overview.stat24hCost')"
        :value="loading ? '' : (totals[0] ?? '—')"
        :loading="loading"
        :icon="CircleDollarSign"
        :hint="coverage(usageStat.priced)"
        class="break-words"
      >
        <p v-for="amount in totals.slice(1)" :key="amount" class="tnum mt-1 text-lg font-semibold">
          {{ amount }}
        </p>
      </StatCard>
    </div>

    <OperationsPanel
      v-if="layout.operations && visibleSites.length"
      :sites="visibleSites"
      :alerts="alertsUnavailable ? [] : alerts"
      :revision="revision"
    />

    <!-- open 告警条 -->
    <section v-if="layout.alerts && alerts.length > 0" class="rp-panel overflow-hidden">
      <header class="flex items-center justify-between border-b border-[var(--glass-border)] px-4 py-2.5">
        <p class="rp-microlabel">{{ t('overview.openAlerts', { n: alerts.length }) }}</p>
        <RouterLink
          to="/alerts"
          class="flex items-center gap-1 text-xs text-accent transition-opacity hover:opacity-80"
        >
          {{ t('overview.allAlerts') }} <ArrowRight :size="12" />
        </RouterLink>
      </header>
      <ul>
        <li
          v-for="a in alerts.slice(0, 5)"
          :key="a.id"
          class="flex items-center gap-3 border-b border-[var(--glass-border)]/60 px-4 py-2.5 last:border-0"
        >
          <Badge :tone="severityTone(a.severity)" size="sm">{{ severityText(a.severity) }}</Badge>
          <p class="min-w-0 flex-1 truncate text-[13px]">
            {{ a.title }}
            <span v-if="a.detail" class="text-muted"> · {{ a.detail }}</span>
          </p>
          <span v-if="a.siteSlug" class="shrink-0 font-mono text-xs text-muted">{{ a.siteSlug }}</span>
          <span class="tnum shrink-0 text-xs text-muted/70">{{ relTime(a.lastSeenAt) }}</span>
        </li>
      </ul>
    </section>

    <!-- 站点卡网格 -->
    <section v-if="layout.grid">
      <div class="mb-3 flex items-center justify-between">
        <p class="rp-microlabel">{{ t('overview.sitesSection') }}</p>
        <RouterLink
          to="/sites"
          class="flex items-center gap-1 text-xs text-accent transition-opacity hover:opacity-80"
        >
          {{ t('overview.siteManage') }} <ArrowRight :size="12" />
        </RouterLink>
      </div>

      <div v-if="loading" class="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        <div v-for="i in 3" :key="i" class="rp-panel p-4">
          <Skeleton :lines="3" />
        </div>
      </div>

      <div v-else-if="loadError && !lastUpdate" class="rp-panel p-8">
        <EmptyState :title="t('overview.loadFailed')" />
      </div>

      <div v-else-if="visibleSites.length === 0" class="rp-panel p-8">
        <EmptyState :title="t('overview.noSites')" :description="t('overview.noSitesDesc')" />
      </div>

      <div v-else class="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        <article
          v-for="s in ordered"
          :key="s.slug"
          class="rp-panel rp-panel-hover cursor-pointer p-4"
          @click="openSite(s)"
        >
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <StatusDot :status="siteStatus(s)" />
                <h3 class="truncate text-[14px] font-semibold">{{ s.label }}</h3>
              </div>
              <p class="mt-0.5 truncate font-mono text-xs text-muted">{{ s.slug }}</p>
            </div>
            <div class="flex shrink-0 flex-col items-end gap-1">
              <Badge tone="muted" size="sm" mono>{{ s.engine }} · {{ s.version }}</Badge>
              <Badge v-if="s.managed === 'external'" tone="amber" size="sm">{{
                t('overview.externalManaged')
              }}</Badge>
            </div>
          </div>

          <div class="mt-3 grid grid-cols-3 gap-2 border-t border-[var(--glass-border)]/70 pt-3">
            <div>
              <p class="text-[10.5px] text-muted/80">{{ t('overview.latency') }}</p>
              <p class="tnum text-[13px] font-medium">
                {{ s.latencyMs !== undefined ? `${s.latencyMs}ms` : '—' }}
              </p>
            </div>
            <div>
              <p class="text-[10.5px] text-muted/80">{{ t('overview.req24h') }}</p>
              <p class="tnum text-[13px] font-medium">
                {{ s.usage24h?.requests !== undefined ? fmtInt(s.usage24h.requests) : '—' }}
              </p>
            </div>
            <div>
              <p class="text-[10.5px] text-muted/80">{{ t('overview.cost24h') }}</p>
              <p class="tnum text-[13px] font-medium">
                {{ s.usage24h?.cost !== undefined ? fmtCost(s.usage24h.cost, s.usage24h.costUnit ?? '') : '—' }}
              </p>
            </div>
          </div>

          <div
            v-if="s.activeJob || s.error"
            class="mt-2.5 flex items-center gap-2 border-t border-[var(--glass-border)]/70 pt-2.5"
          >
            <Badge v-if="s.activeJob" tone="accent" size="sm">
              {{
                s.activeJob.status === 'running'
                  ? t('overview.jobRunning', { kind: jobKindText(s.activeJob.kind) })
                  : t('overview.jobQueued', { kind: jobKindText(s.activeJob.kind) })
              }}
            </Badge>
            <p v-if="s.error" class="min-w-0 flex-1 truncate text-xs text-red/90">{{ s.error }}</p>
          </div>
        </article>
      </div>
      <Button v-if="limit < visibleSites.length" class="mt-3" size="sm" @click="limit += 24"
        >{{ l('加载更多', 'Load more') }} · {{ limit }} / {{ visibleSites.length }}</Button
      >
    </section>
  </div>
</template>
