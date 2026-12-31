<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { get, put, getBlob } from '../api/client';
import type { SitesResponse } from '../api/types';
import Button from '../components/ui/Button.vue';
import { comparePlans } from './customer-pricing';

type Row = {
  id: number;
  customer: string;
  tier: string;
  stage: string;
  highRisk: boolean;
  reasons: string[];
  inactiveDays: number | null;
  subscription: boolean;
  requests: number | null;
  charge: number | null;
  cost: number | null;
  profit: number | null;
  margin: number | null;
  floor: number | null;
  uplift: number | null;
};
type Report = {
  limited: boolean;
  from: string;
  to: string;
  slug: string;
  days: number;
  target: number;
  rows: Row[];
  complete: boolean;
  scanned: number;
  demo: boolean;
  daily: boolean;
  risk: boolean;
  totals: {
    customers: number;
    highRisk: number;
    loss: number;
    matched: number;
    charge: number | null;
    cost: number | null;
    profit: number | null;
  };
};
const { locale } = useI18n();
const t = (a: string, b: string) => (locale.value.startsWith('zh') ? a : b);
const labels = computed<Record<string, string>>(() => ({
  new: t('新客', 'New'),
  active: t('活跃', 'Active'),
  disabled: t('停用', 'Disabled'),
  risk: t('流失风险', 'At risk'),
  dormant: t('沉睡', 'Dormant'),
  unknown: t('待补数据', 'Unknown'),
  big: t('高价值', 'High'),
  mid: t('中价值', 'Mid'),
  small: t('基础', 'Base'),
  inactive: t('近期未活跃', 'Inactive'),
  spend_drop: t('消费骤降', 'Spend drop'),
}));
const sites = ref<SitesResponse['sites']>([]),
  slug = ref(''),
  days = ref(7),
  target = ref(20),
  data = ref<Report>(),
  busy = ref(false),
  error = ref(''),
  saved = ref(false);
const search = ref(''),
  filter = ref('all'),
  page = ref(0),
  price = ref(10),
  retention = ref(100),
  volume = ref(100);
const usd = (x: number | null) =>
  x == null ? '—' : x.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 5 });
const pct = (x: number | null) => (x == null ? '—' : (100 * x).toFixed(1) + '%');
const filtered = computed(
  () =>
    data.value?.rows.filter(
      (r) =>
        (filter.value === 'all' ||
          (filter.value === 'loss' && r.profit != null && r.profit < 0) ||
          (filter.value === 'vip' && r.highRisk) ||
          filter.value === r.stage ||
          filter.value === r.tier) &&
        (r.customer + ' ' + r.id).toLowerCase().includes(search.value.trim().toLowerCase()),
    ) ?? [],
);
const scenario = computed(() =>
  comparePlans(filtered.value, {
    price: price.value,
    retention: retention.value,
    volume: volume.value,
    target: target.value,
  }),
);
watch([filter, search], () => {
  page.value = 0;
});
async function load() {
  if (!slug.value || busy.value) return;
  data.value = undefined;
  busy.value = true;
  error.value = '';
  saved.value = false;
  page.value = 0;
  filter.value = 'all';
  search.value = '';
  try {
    const res = await get<Report>('/api/customers/report', {
      query: { slug: slug.value, days: days.value, target: target.value },
      silent: true,
    });
    data.value = res;
    price.value = res.totals.matched ? Number((res.totals.charge! / res.totals.matched).toFixed(4)) : 10;
  } catch (e) {
    error.value = String(e);
  } finally {
    busy.value = false;
  }
}
onMounted(async () => {
  try {
    sites.value = (await get<SitesResponse>('/api/sites')).sites
      .filter((s) => s.status !== 'destroyed')
      .sort((a, b) => a.slug.localeCompare(b.slug));
  } catch (e) {
    error.value = String(e);
  }
});
async function download() {
  const d = data.value;
  if (!d) return;
  const blob = await getBlob('/api/customers/report', {
    query: { slug: d.slug, days: d.days, target: Math.round(d.target * 100), format: 'csv' },
  });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'customers-' + d.slug + '-' + d.to + '.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
async function save() {
  const d = data.value;
  if (!d) return;
  busy.value = true;
  try {
    await put('/api/customers/report/' + d.slug, { daily: d.daily, risk: d.risk });
    saved.value = true;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="rp-panel min-w-0 space-y-4 p-4 text-xs" data-testid="customer-economics">
    <header class="flex flex-wrap items-center gap-3">
      <h2 class="mr-auto text-base font-semibold">{{ t('客户经营与套餐利润', 'Customer economics') }}</h2>
      <select data-testid="customer-site" class="max-w-full" v-model="slug" :disabled="busy" @change="load">
        <option disabled value="">{{ t('选择站点', 'Select a site') }}</option>
        <option v-for="s in sites" :key="s.slug" :value="s.slug">{{ s.slug }}</option>
      </select>
      <select v-model.number="days" :disabled="busy" @change="load" :aria-label="t('周期', 'Period')">
        <option v-for="d in [7, 30]" :value="d" :key="d">{{ d }} {{ t('天', 'days') }}</option>
      </select>
      <label
        >{{ t('目标毛利率 %', 'Target margin %') }}
        <input v-model.number="target" min="0" max="95" type="number" :disabled="busy" @change="load"
      /></label>
      <Button size="sm" :loading="busy" :disabled="!slug" variant="outline" @click="load">{{
        t('刷新报表', 'Refresh')
      }}</Button>
    </header>
    <p v-if="error" role="alert" class="text-red">{{ error }}</p>
    <p class="text-muted">
      {{
        t(
          '按站点和客户 ID 核算。用量收入取客户扣费，不含充值到账。含订阅的客户不推算收入。成本缺失时不判断盈亏。',
          'Usage charges exclude deposits. Subscription revenue is not inferred. Missing costs exclude a customer from profit calculations.',
        )
      }}
    </p>
    <template v-if="data">
      <div class="flex flex-wrap items-center gap-3">
        <span>{{ data.from }} — {{ data.to }} · UTC+8 · USD</span>
        <span>{{ t('可核算', 'Matched') }} {{ data.totals.matched }} / {{ data.totals.customers }}</span>
        <button class="ml-auto text-accent" data-testid="export-economics" @click="download">
          {{ t('导出本站全量 CSV', 'Export site CSV') }} ↓
        </button>
      </div>
      <p v-if="data.limited" class="text-amber">
        {{
          t(
            '本期超过 10,000 条明细，已暂停盈亏判断。可缩短报表周期。',
            'Over 10,000 records. Profit analysis withheld. Try a shorter period.',
          )
        }}
      </p>
      <p v-else-if="!data.complete" class="text-amber">
        {{
          t(
            '用量缺失、分页不完整或存在未归属记录。已暂停本期盈亏判断。',
            'Incomplete or unattributed billing records. Profit analysis withheld.',
          )
        }}
        {{ data.scanned }}
      </p>
      <div class="grid grid-cols-2 gap-2 lg:grid-cols-5" data-testid="customer-summary">
        <div
          v-for="item in [
            [t('高价值流失预警', 'High-value risks'), data.totals.highRisk],
            [t('亏损客户', 'Loss-making'), data.totals.matched ? data.totals.loss : '—'],
            [t('可核算收入', 'Matched charges'), usd(data.totals.charge)],
            [t('上游成本', 'Upstream cost'), usd(data.totals.cost)],
            [t('毛利', 'Gross profit'), usd(data.totals.profit)],
          ]"
          :key="item[0]"
          class="rounded-lg bg-panel-2 p-3"
        >
          <span class="text-muted">{{ item[0] }}</span><strong class="mt-1 block break-all text-base">{{
            item[1]
          }}</strong>
        </div>
      </div>
      <p class="text-muted">
        {{
          t(
            '价值层级沿用 CRM 阈值，取累计充值与本期扣费较高项。新客为注册不足 7 天，沉睡为未活跃达到流失阈值的两倍。',
            'Value uses the larger of deposits and period charges against CRM thresholds. New means under 7 days old. Dormancy begins at twice the inactivity threshold.',
          )
        }}
      </p>
      <div class="flex flex-wrap items-center gap-2">
        <input
          v-model="search"
          type="search"
          class="!w-44"
          :placeholder="t('查找客户或 ID', 'Search customer or ID')"
        />
        <select v-model="filter" data-testid="customer-filter" :aria-label="t('筛选客户', 'Filter customers')">
          <option value="all">{{ t('全部客户', 'All customers') }}</option>
          <option value="vip">{{ t('高价值流失预警', 'High-value risks') }}</option>
          <option value="loss">{{ t('亏损客户', 'Loss-making') }}</option>
          <option
            v-for="key in ['big', 'mid', 'small', 'new', 'active', 'risk', 'dormant', 'disabled', 'unknown']"
            :key="key"
            :value="key"
          >
            {{ labels[key] }}
          </option></select
        ><span>{{ filtered.length }} {{ t('位客户', 'customers') }}</span>
      </div>
      <details class="space-y-3 rounded-lg border border-subtle p-3" data-testid="pricing">
        <summary class="cursor-pointer font-semibold">
          {{ t('套餐利润模拟与调价影响', 'Plan pricing and impact') }}
        </summary>
        <p>
          {{
            t(
              '对筛选范围内可核算客户模拟统一周期包价。按比例留存，成本随人均用量线性变化。模拟不会修改线上价格。',
              'Simulate a flat price per period for matched customers in this filter. Retention is proportional and cost scales with usage. No live price changes.',
            )
          }}
        </p>
        <div class="flex flex-wrap gap-3">
          <label
            >{{ t('每人包价 USD', 'Price per customer USD') }}
            <input type="number" data-testid="plan-price" min="0" step="0.01" v-model.number="price"
          /></label>
          <label
            >{{ t('预计留存 %', 'Retention %') }}
            <input type="number" min="0" max="100" v-model.number="retention"
          /></label>
          <label
            >{{ t('人均用量 %', 'Usage per customer %') }}
            <input type="number" min="0" max="1000" v-model.number="volume"
          /></label>
        </div>
        <div
          v-if="scenario"
          class="grid grid-cols-2 gap-3 rounded bg-panel-2 p-3 sm:grid-cols-3"
          data-testid="plan-result"
        >
          <span>{{ t('原毛利', 'Original profit') }} {{ usd(scenario.original) }}</span
          ><span>{{ t('预计收入', 'Revenue') }} {{ usd(scenario.revenue) }}</span
          ><span>{{ t('预计成本', 'Cost') }} {{ usd(scenario.expense) }}</span>
          <strong>{{ t('预计毛利', 'Profit') }} {{ usd(scenario.profit) }} · {{ pct(scenario.margin) }}</strong
          ><strong :class="scenario.delta < 0 ? 'text-red' : 'text-accent'"
            >{{ t('毛利变化', 'Profit change') }} {{ usd(scenario.delta) }}</strong
          >
          <span>{{ t('目标毛利所需包价', 'Target price') }} {{ usd(scenario.minimum) }}</span>
          <span>{{ t('涨价人数', 'Price increases') }} {{ scenario.higher }} / {{ scenario.count }}</span
          ><span>{{ t('新价下仍亏损', 'Loss at new price') }} {{ scenario.loss }}</span
          ><span>{{ t('预计留存人数', 'Expected retained') }} {{ scenario.kept.toFixed(1) }}</span>
        </div>
        <p v-else>{{ t('缺少可核算客户或输入超出范围', 'No matched customers or invalid scenario') }}</p>
      </details>
      <div class="overflow-x-auto">
        <table class="w-full whitespace-nowrap text-left">
          <thead class="text-muted">
            <tr>
              <th
                v-for="h in [
                  t('客户', 'Customer'),
                  t('阶段 / 价值', 'Stage / value'),
                  t('风险原因', 'Risk'),
                  t('请求', 'Requests'),
                  t('用量收入', 'Charge'),
                  t('成本', 'Cost'),
                  t('毛利 / 毛利率', 'Profit / margin'),
                  t('亏损调价建议', 'Loss repricing'),
                ]"
                :key="h"
              >
                {{ h }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in filtered.slice(page * 20, page * 20 + 20)" :key="r.id">
              <td>
                {{ r.customer }} #{{ r.id }}<span v-if="r.subscription"> · {{ t('含订阅', 'Subscription') }}</span>
              </td>
              <td>{{ labels[r.stage] }} / {{ labels[r.tier] }}</td>
              <td :class="r.highRisk ? 'text-red' : ''">
                {{ r.reasons.map((k) => labels[k]).join(' · ') || '—' }}
                {{ r.inactiveDays == null ? '' : r.inactiveDays + 'd' }}
              </td>
              <td>{{ r.requests ?? '—' }}</td>
              <td>{{ usd(r.charge) }}</td>
              <td>{{ usd(r.cost) }}</td>
              <td :class="(r.profit ?? 0) < 0 ? 'text-red' : ''">{{ usd(r.profit) }} / {{ pct(r.margin) }}</td>
              <td>
                {{ (r.profit ?? 0) < 0 ? usd(r.floor) + (r.uplift == null ? '' : ' · +' + pct(r.uplift)) : '—' }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="filtered.length > 20" class="flex items-center justify-end gap-3">
        <button :disabled="!page" @click="page--">←</button>{{ page + 1 }} / {{ Math.ceil(filtered.length / 20)
        }}<button :disabled="(page + 1) * 20 >= filtered.length" @click="page++">→</button>
      </div>
      <div class="flex flex-wrap items-center gap-3 border-t border-subtle pt-3">
        <label
          ><input type="checkbox" v-model="data.daily" :disabled="data.demo || busy" @change="saved = false" />
          {{ t('经营日报', 'Daily digest') }}</label
        >
        <label
          ><input type="checkbox" v-model="data.risk" :disabled="data.demo || busy" @change="saved = false" />
          {{ t('高价值流失提醒', 'High-value risk alerts') }}</label
        >
        <Button size="sm" :disabled="data.demo || busy" variant="outline" @click="save">{{
          saved ? t('已保存', 'Saved') : t('保存订阅', 'Save preferences')
        }}</Button>
        <p class="text-muted">
          {{
            t(
              '北京时间 09:00 起推送近 7 天摘要至本人通知中心，邮件按告警偏好投递。',
              'Seven-day digest after 09:00 UTC+8 in your inbox. Email follows alert preferences.',
            )
          }}
        </p>
      </div>
    </template>
  </section>
</template>
<style scoped>
select,
input:not([type='checkbox']) {
  border: 1px solid var(--border-subtle, currentColor);
  border-radius: 6px;
  padding: 6px;
  background: transparent;
  max-width: 100%;
}
input[type='number'] {
  width: 6rem;
}
th,
td {
  padding: 9px 10px;
}
tbody tr {
  border-top: 1px solid var(--border-subtle, #8883);
}
</style>
