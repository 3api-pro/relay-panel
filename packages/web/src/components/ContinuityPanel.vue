<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { get, post } from "../api/client";
import { Card, Button } from "./ui";
const { t } = useI18n();
const funnel = ref<{
  registered: number;
  eligible7: number;
  activated7: number;
  signed: number;
  connected: number;
  reused: number;
  dormant: number;
}>();
const traffic = ref<Record<string, number>>({});
const stats = ref<{
  total: number;
  activated: number;
  active: number;
  days: number;
  inactive: number;
  previous: number;
  lost: number;
}>();
const rate = (n: number, d: number) =>
  d ? ((100 * n) / d).toFixed(1) + "%" : "—";
const community = ref<{
  people: number;
  commits: number;
  repeated: number;
  partial: boolean;
}>();
const loadingCommunity = ref(false),
  unavailable = ref(false);
async function contributions() {
  loadingCommunity.value = true;
  try {
    community.value = await get<NonNullable<typeof community.value>>(
      base + "contributions",
    );
  } catch {
    unavailable.value = true;
  } finally {
    loadingCommunity.value = false;
  }
}
const base = "/api/admin/operations/";
type Link = {
  configured: boolean;
  ok: boolean;
  job: string;
  linked: boolean;
  enabled: boolean;
  ready: boolean;
  lagBytes: string | null;
  silenceSeconds: number | null;
  delayed: boolean;
  wal: string;
  tables: { relation: string; state: string }[];
};
const link = ref<Link>(),
  cohorts = ref<{ n: number; eligible: number; returned: number }[]>([]),
  password = ref(""),
  busy = ref(false),
  error = ref(false);
let timer: ReturnType<typeof setInterval>;
async function refresh(change = false) {
  if (busy.value) return;
  busy.value = true;
  error.value = false;
  try {
    const current = link.value;
    if (change && current)
      await post(base + "wal", {
        job: current.job,
        password: password.value,
        action: current.enabled ? "pause" : "resume",
      });
    const next = await get<Link>(base + "wal");
    if (
      next.job !== current?.job ||
      next.enabled !== current?.enabled ||
      change
    )
      password.value = "";
    link.value = next;
  } catch {
    error.value = true;
    link.value = undefined;
    password.value = "";
  } finally {
    busy.value = false;
  }
}
onMounted(() => {
  void refresh();
  void get<Record<string, number>>(base + "acquisition")
    .then((v) => (traffic.value = v))
    .catch(() => {});
  void get<typeof funnel.value>(base + "funnel")
    .then((row) => (funnel.value = row))
    .catch(() => {
      funnel.value = undefined;
    });
  void get<typeof stats.value>(base + "lifecycle")
    .then((data) => (stats.value = data))
    .catch(() => {
      stats.value = undefined;
    });
  void get<typeof cohorts.value>(base + "retention")
    .then((rows) => (cohorts.value = rows))
    .catch(() => {
      cohorts.value = [];
    });
  timer = setInterval(() => {
    if (!document.hidden) void refresh();
  }, 30000);
});
onUnmounted(() => clearInterval(timer));
</script>
<template>
  <Card data-testid="continuity">
    <div class="grid gap-5 p-4 text-sm md:grid-cols-2">
      <section class="min-w-0 space-y-3" aria-live="polite">
        <div class="flex items-center justify-between">
          <strong>PostgreSQL · WAL</strong
          ><Button :disabled="busy" @click="refresh()"
            >↻ {{ t("common.refresh") }}</Button
          >
        </div>
        <p v-if="error || (link?.configured && !link.ok)" class="text-amber">
          {{ t("move.review") }}
        </p>
        <template v-else-if="link?.configured">
          <p
            :class="link.ready && !link.delayed ? 'text-accent' : 'text-amber'"
          >
            {{ link.job }} · {{ link.ready && !link.delayed ? "✓" : "⚠" }}
            {{ link.wal || "—" }} · Δ {{ link.lagBytes ?? "—" }} B ·
            {{ t("dr.heartbeat") }} {{ link.silenceSeconds ?? "—" }} s
          </p>
          <details>
            <summary>{{ t("dr.tables") }} · {{ link.tables.length }}</summary>
            <div v-for="row in link.tables" :key="row.relation">
              {{ row.relation }} · {{ row.state }}
            </div>
          </details>
          <form
            v-if="link.linked"
            class="flex flex-wrap gap-2"
            @submit.prevent="refresh(true)"
          >
            <input
              v-model="password"
              class="rounded border border-border bg-panel p-2"
              type="password"
              autocomplete="current-password"
              :placeholder="t('move.password')"
            />
            <Button
              type="submit"
              :disabled="
                busy ||
                !password ||
                (!link.enabled && !['reserved', 'extended'].includes(link.wal))
              "
              >{{ t(link.enabled ? "dr.pause" : "dr.resume") }}</Button
            >
          </form>
        </template>
        <p v-else-if="link" class="text-muted">{{ t("dr.setup") }}</p>
      </section>
      <section class="space-y-3">
        <div v-if="funnel" class="space-y-2 rounded-xl bg-panel-2 p-4">
          <strong>{{ t("dr.funnel") }}</strong>
          <div class="rp-rate"><span>{{t('dr.firstWeek')}}</span>
            <strong>{{rate(funnel.activated7,funnel.eligible7)}}</strong>
            <small>{{funnel.activated7}} / {{funnel.eligible7}}</small>
          </div>
          <div
            v-for="(n, i) in [
              funnel.registered,
              funnel.signed,
              funnel.connected,
              funnel.reused,
            ]"
            :key="i"
            class="grid grid-cols-[minmax(0,1fr)_1fr_auto] items-center gap-2"
          >
            <span>{{ t("dr.stage" + i) }}</span><progress
              class="w-full"
              :max="funnel.registered || 1"
              :value="n"
            /><b>{{ n }}</b>
          </div>
          <p class="text-amber">{{ t("dr.dormant") }} · {{ funnel.dormant }}</p>
        </div>
        <div
          v-if="Object.keys(traffic).length"
          class="rounded-xl border border-border p-4"
        >
          <strong>{{ t("dr.events") }}</strong>
          <div class="mt-2 grid grid-cols-2 gap-2 text-xs">
            <span
              v-for="k in [
                'welcome',
                'demo_click',
                'install_open',
                'install_copy', 'install_confirmed', 'pr_click', 'issue_click',
                'release_click',
                'community_click',
                'signup_success',
                'site_connected',
              ]"
              :key="k"
              class="flex flex-wrap justify-between gap-1 rounded bg-panel-2 p-2"
              ><code>{{ k }}</code
              ><b>{{ traffic[k] || 0 }}</b></span
            >
          </div>
        </div>
        <div
          v-if="stats"
          class="grid grid-cols-2 gap-3"
          data-testid="growth-rates"
        >
          <div
            class="rp-rate"
            v-for="(pair, i) in [
              [stats.activated, stats.total],
              [stats.lost, stats.previous],
            ]"
            :key="i"
          >
            <span>{{ t(i ? "dr.churn" : "dr.activation") }}</span>
            <strong>{{ rate(pair[0]!, pair[1]!) }}</strong>
            <small>{{ pair[0] }} / {{ pair[1] }}</small>
          </div>
        </div>
        <strong>{{ t("dr.returning") }}</strong>
        <dl v-if="stats" data-testid="lifecycle" class="grid grid-cols-2 gap-2">
          <div
            v-for="(metric, i) in [
              stats.activated + ' / ' + stats.total,
              stats.active,
              stats.active ? (stats.days / stats.active).toFixed(1) : '—',
              stats.inactive,
            ]"
            :key="i"
            class="rounded-lg border border-border p-3"
          >
            <dt class="text-xs text-muted">{{ t("dr.metric" + i) }}</dt>
            <dd class="text-lg font-semibold tabular-nums">{{ metric }}</dd>
          </div>
        </dl>
        <div v-if="cohorts.length" class="flex flex-wrap gap-4">
          <div v-for="c in cohorts" :key="c.n" class="rounded bg-panel-2 p-3">
            <div class="text-muted">
              D{{ c.n }} · {{ c.returned }} / {{ c.eligible }}
            </div>
            <b class="text-xl tabular-nums"
              >{{ ((100 * c.returned) / c.eligible).toFixed(1) }}%</b
            >
          </div>
        </div>
        <p v-else>—</p>
        <div v-if="stats" class="flex flex-wrap items-center gap-3">
          <Button
            v-if="!community"
            :loading="loadingCommunity"
            @click="contributions"
            >{{
              unavailable ? t("common.retry") : t("dr.contributors")
            }}</Button
          >
          <span v-else
            >{{ t("dr.contributors") }} · {{ community.people }}
            {{ community.partial ? "(Top 100)" : "" }} ·
            {{ community.commits }} commits · {{ t("dr.repeat") }}
            {{ community.repeated }}</span
          >
        </div>
        <a
          class="text-accent"
          href="https://github.com/3api-pro/relay-panel/issues/new/choose"
          target="_blank"
          rel="noopener noreferrer"
          >GitHub Issues ↗</a
        >
      </section>
    </div>
  </Card>
</template>
