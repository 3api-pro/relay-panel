<script setup lang="ts">
import {phrase} from "../phrases";
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { get, post } from '../api/client';
import type { SitesResponse } from '../api/types';
import Button from '../components/ui/Button.vue';
type Settings = { model: string; budget: number; breaker: boolean; optimize: boolean };
type Values = { enabled: boolean; priority?: number; weight?: number };
type Policy = {
  revision: string;
  author: string;
  status: string;
  settings: Settings;
  message?: string;
  members: {
    id: string;
    before: Values;
    target: Values;
    expected: Values;
    open: boolean;
    fail: number;
    pass: number;
  }[];
  log: { time: number; event: string; actor: string }[];
};
type Result = {
  readonly: boolean;
  revision: string;
  settings: Settings;
  current: Policy | null;
  preview: {
    model: string;
    models: string[];
    engine: string;
    spent: number | null;
    aggregated: boolean;
    blocked: boolean;
    recommended: string | null;
    candidates: {
      id: string;
      name: string;
      models: string[];
      groups: string[];
      current: Values;
      proposed: Values;
      score: number;
      rate: number | null;
      health: number;
      samples: number;
    }[];
  };
};
const { locale } = useI18n();
const tr = (zh: string, en: string) => (phrase(locale.value,zh,en));
const sites = ref<SitesResponse['sites']>([]),
  slug = ref(''),
  busy = ref(false),
  error = ref(''),
  result = ref<Result>();
const form = ref<Settings>({ model: '', budget: 0, breaker: true, optimize: true });
const preview = computed(() => result.value?.preview),
  policy = computed(() => result.value?.current);
function differs(s: Settings) {
  return (Object.keys(form.value) as (keyof Settings)[]).some((k) => form.value[k] !== s[k]);
}
const dirty = computed(() => !result.value || differs(result.value.settings));
const status = (s: string) =>
  ({
    pending: tr('待审批', 'Pending'),
    active: tr('生效中', 'Active'),
    error: tr('异常暂停', 'Paused'),
    stopped: tr('预算停用', 'Budget stop'),
    rejected: tr('已拒绝', 'Rejected'),
    rolledBack: tr('已回滚', 'Rolled back'),
  })[s] ?? s;
function format(v: Values) {
  return !v.enabled
    ? tr('停用', 'Off')
    : preview.value?.engine === 'newapi'
      ? 'W ' + (v.weight ?? '—')
      : 'P ' + (v.priority ?? '—');
}
async function load(reset = false) {
  result.value = undefined;
  error.value = '';
  if (!slug.value) return;
  busy.value = true;
  try {
    const data = await get<Result>('/api/routing/' + encodeURIComponent(slug.value), {
      query: reset ? {} : { ...form.value },
      silent: true,
    });
    form.value = { ...data.settings };
    result.value = data;
  } catch (e) {
    error.value = String(e);
  } finally {
    busy.value = false;
  }
}
async function run(action: string) {
  if (!result.value || busy.value) return;
  const confirm = window.prompt(
    tr('操作会影响整个渠道。输入站点标识确认', 'This affects entire channels. Type the site slug to confirm') +
      ' · ' +
      action +
      ' · ' +
      slug.value,
  );
  if (confirm !== slug.value) return;
  busy.value = true;
  let message = '';
  try {
    await post(
      '/api/routing/' + encodeURIComponent(slug.value),
      {
        action,
        confirm,
        revision: action === 'submit' ? result.value.revision : policy.value?.revision,
        settings: result.value.settings,
      },
      { silent: true },
    );
  } catch (e) {
    message = String(e);
  }
  await load(true);
  if (message) error.value = message;
}
onMounted(async () => {
  try {
    sites.value = (await get<SitesResponse>('/api/sites')).sites.filter((s) => s.status !== 'destroyed');
  } catch (e) {
    error.value = String(e);
  }
});
</script>
<template>
  <section class="rp-panel min-w-0 space-y-4 p-4 text-xs" data-testid="routing">
    <header class="flex flex-wrap items-center gap-3">
      <h2 class="mr-auto text-base font-semibold">{{ tr('智能渠道调度', 'Smart routing') }}</h2>
      <select
        v-model="slug"
        data-testid="routing-site"
        class="max-w-full rounded-lg border border-subtle bg-surface p-2"
        :disabled="busy"
        @change="load(true)"
      >
        <option value="">{{ tr('选择站点进行模拟', 'Select a site to simulate') }}</option>
        <option v-for="s in sites" :key="s.slug" :value="s.slug">{{ s.slug }}</option>
      </select>
    </header>
    <p class="text-muted">
      {{
        tr(
          '每分钟检查已批准的策略。连续失败 3 次且有可用备份时熔断，连续成功 2 次后恢复。探测可能产生费用。',
          'Approved policies run every minute. Three failures with a healthy backup open the circuit. Two successes restore it. Probes may incur charges.',
        )
      }}
    </p>
    <p v-if="error" role="alert" class="break-words text-red">{{ error }}</p>
    <p v-if="busy">{{ tr('正在校验渠道…', 'Checking channels…') }}</p>
    <template v-if="result && preview">
      <div class="flex flex-wrap items-center gap-3">
        <select
          v-model="form.model"
          class="max-w-full rounded border border-subtle bg-surface p-2"
          :aria-label="tr('模型', 'Model')"
        >
          <option v-for="m in preview.models" :key="m">{{ m }}</option>
        </select>
        <label><input v-model="form.breaker" type="checkbox" /> {{ tr('自动熔断', 'Circuit breaker') }}</label>
        <label><input v-model="form.optimize" type="checkbox" /> {{ tr('优化分配', 'Optimize') }}</label>
        <label
          >{{ tr('7 天预算 USD', '7-day budget USD') }}
          <input
            v-model.number="form.budget"
            data-testid="routing-budget"
            class="w-24 rounded border border-subtle bg-surface p-2"
            type="number"
            min="0"
            step="0.01"
          />
        </label>
        <Button size="sm" variant="outline" data-testid="simulate" :disabled="busy" @click="load()">{{
          tr('模拟策略', 'Simulate')
        }}</Button>
      </div>
      <p class="text-muted">
        {{
          tr(
            '预算为 0 时关闭。按候选渠道全部模型近 7 个自然日（含今日，UTC+8）的美元成本合计判断。达到预算将停用这些渠道，可能中断服务，需手动回滚。',
            'Zero disables the budget. Spend covers all models of these channels over seven days including today (UTC+8). Reaching the limit stops these channels until rollback and may interrupt service.',
          )
        }}
      </p>
      <p v-if="dirty">{{ tr('参数已变更，请重新模拟。', 'Settings changed. Run the simulation again.') }}</p>
      <template v-else>
        <div class="flex flex-wrap gap-4 rounded-lg bg-panel-2 p-3 text-sm" data-testid="route-summary">
          <strong>{{ preview.engine }} · {{ preview.model }}</strong>
          <span
            >{{ preview.aggregated ? tr('账号汇总', 'Account totals') : tr('成本', 'Spend') }}
            {{
              preview.spent === null
                ? tr('数据不完整，禁止预算执行', 'Incomplete · budget unavailable')
                : '$' + preview.spent.toFixed(2)
            }}</span
          >
          <strong v-if="preview.blocked" class="text-red">{{ tr('预算触发 · 停用', 'Budget stop') }}</strong>
          <strong v-else class="text-accent"
            >{{ tr('推荐', 'Recommended') }} ·
            {{ preview.candidates.find((c) => c.id === preview?.recommended)?.name ?? '—' }}</strong
          >
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-left">
            <thead class="text-muted">
              <tr>
                <th
                  v-for="h in [
                    tr('渠道 / 影响模型', 'Channel / affected models'),
                    tr('健康 / 样本', 'Health / samples'),
                    tr('成本倍率', 'Cost ratio'),
                    tr('评分', 'Score'),
                    tr('当前 → 模拟', 'Now → simulated'),
                  ]"
                  :key="h"
                  class="whitespace-nowrap p-2"
                >
                  {{ h }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in preview.candidates" :key="c.id" class="border-t border-subtle">
                <td class="p-2">
                  {{ c.name }} #{{ c.id }}
                  <div class="text-muted">{{ c.models.join(' · ') }} / {{ c.groups.join(', ') }}</div>
                </td>
                <td class="p-2">{{ c.health }} / {{ c.samples }}</td>
                <td class="p-2">{{ c.rate?.toFixed(3) ?? '—' }}</td>
                <td class="p-2">{{ c.score }}</td>
                <td class="whitespace-nowrap p-2">{{ format(c.current) }} → {{ format(c.proposed) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="text-muted">
          {{
            tr(
              'W 为同优先级权重，P 为优先级（越小越优先）。只在相同协议和分组内优化，变更影响渠道全部模型。无样本时健康基准为 80。',
              'W is weight within a priority tier. Lower P runs first. Changes apply to entire channels within matching protocols and groups. Health starts at 80 without samples.',
            )
          }}
        </p>
        <p v-if="result.readonly">{{ tr('只读模拟', 'Read-only simulation') }}</p>
        <Button
          v-else-if="!policy || ['rejected', 'rolledBack'].includes(policy.status)"
          size="sm"
          :disabled="busy || !preview.model || (form.budget > 0 && preview.spent === null)"
          @click="run('submit')"
          >{{ tr('提交审批', 'Request approval') }}</Button
        >
      </template>
      <div v-if="policy" class="space-y-2 break-words border-t border-subtle pt-3">
        <strong
          >{{ status(policy.status) }} · {{ policy.author }} · {{ policy.settings.model }} · USD
          {{ policy.settings.budget }}</strong
        >
        <p>
          {{ policy.settings.breaker ? tr('启用熔断', 'Breaker on') : tr('关闭熔断', 'Breaker off') }} ·
          {{ policy.settings.optimize ? tr('启用优化', 'Optimization on') : tr('关闭优化', 'Optimization off') }}
        </p>
        <p v-if="policy.message" class="text-red">{{ policy.message }}</p>
        <p v-for="m in policy.members" :key="m.id">
          #{{ m.id }} · {{ format(m.before) }} → {{ format(m.target) }} · {{ tr('当前', 'Applied') }}
          {{ format(m.expected) }} · {{ m.open ? tr('已熔断', 'Open') : '' }} {{ tr('连败', 'Failures') }}
          {{ m.fail }} / {{ tr('连胜', 'Passes') }} {{ m.pass }}
        </p>
        <div v-if="!result.readonly" class="flex flex-wrap gap-2">
          <template v-if="policy.status === 'pending'">
            <Button size="sm" :disabled="busy || dirty || differs(policy.settings)" @click="run('approve')">{{
              tr('批准并执行', 'Approve and apply')
            }}</Button>
            <Button size="sm" variant="outline" :disabled="busy" @click="run('reject')">{{
              tr('拒绝', 'Reject')
            }}</Button>
          </template>
          <Button
            v-if="['active', 'error', 'stopped'].includes(policy.status)"
            size="sm"
            variant="outline"
            :disabled="busy"
            @click="run('rollback')"
            >{{ tr('回滚并停止策略', 'Roll back and stop') }}</Button
          >
        </div>
        <details>
          <summary>{{ tr('执行记录', 'Activity') }}</summary>
          <p v-for="(entry, i) in policy.log" :key="i">
            {{ new Date(entry.time).toLocaleString() }} · {{ entry.actor }} · {{ entry.event }}
          </p>
        </details>
      </div>
    </template>
  </section>
</template>
