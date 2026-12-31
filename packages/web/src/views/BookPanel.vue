<script setup lang="ts">
import {phrase} from "../phrases";
import { watch, ref, computed, onMounted, onBeforeUnmount, reactive } from 'vue';
import { useI18n } from 'vue-i18n';
import { get, post, getBlob } from '../api/client';
import type { SitesResponse } from '../api/types';
import SettlementPanel, { type Settlement } from './SettlementPanel.vue';
import Button from '../components/ui/Button.vue';

type Line = { user: string; count: number; charge: number | null; cost: number | null; profit: number | null };
type Day = Omit<Line, 'user' | 'count'> & {
  day: string;
  scanned: number;
  issues: string[];
  channels: string[];
  subscriptions: string[];
  revenueGap: number | null;
  costGap: number | null;
  lines: Line[];
};
type Item = {
  model?: string;
  basis?: string;
  reversal?: { ref: string; side: string };
  kind: string;
  ref: string;
  currency: string;
  amount: number;
  rate: number;
  time: number;
  day: string;
  end?: string;
  channel?: string;
  user?: string;
  cost?: number;
};
type Data = {
  settlement: Settlement;
  demo: boolean;
  engine: string;
  today: string;
  days: Day[];
  items: Item[];
  job: { auto: boolean; cursor: string; through: string; last: string; error: string };
  summary: {
    missing: string[];
    customers: Line[];
    charge: number | null;
    cost: number | null;
    profit: number | null;
    matched: number;
    mismatches: number;
  };
};
const { locale } = useI18n(),
  t = (zh: string, en: string) => (phrase(locale.value,zh,en));
const labels = computed<Record<string, string>>(() => ({
  fx: t('汇率', 'FX rate'),
  purchase: t('渠道采购', 'Channel invoice'),
  subscription: t('订阅实收', 'Subscription'),
  income: t('额外收入', 'Additional sale'),
  statement: t('对账单', 'Statement'),
  unchecked: t('未对账', 'Unchecked'),
  subscriptionGap: t('缺订阅凭证', 'Missing subscription'),
  loss: t('客户亏损', 'Customer loss'),
  mismatch: t('金额不符', 'Mismatch'),
  cost: t('缺成本', 'Missing cost'),
  revenue: t('缺收入', 'Missing revenue'),
  unusedPurchase: t('采购无用量', 'Unallocated cost'),
}));
const yesterday = new Date(Date.now() - 16 * 3600000).toISOString().slice(0, 10);
const sites = ref<SitesResponse['sites']>([]),
  slug = ref(''),
  month = ref(yesterday.slice(0, 7)),
  data = ref<Data>(),
  error = ref(''),
  busy = ref(false),
  selected = ref(''),
  query = ref(''),
  page = ref(0);
const form = reactive({ from: month.value + '-01', to: yesterday, auto: false });
const entry = reactive({
  day: yesterday,
  end: yesterday,
  ref: '',
  user: '',
  channel: '',
  currency: 'USD',
  amount: 0,
  cost: 0,
  kind: 'income',
});
const path = () => '/api/customers/books/' + encodeURIComponent(slug.value);
const detail = computed(() => data.value?.days.find((d) => d.day === selected.value));
const filtered = ref<Line[]>([]),
  total = ref(0),
  lineError = ref(''),
  lineBusy = ref(false);
watch(
  [data, selected, query, page],
  (_, __, cleanup) => {
    const controller = new AbortController();
    filtered.value = [];
    total.value = 0;
    lineError.value = '';
    lineBusy.value = false;
    if (!data.value) return;
    if (!/^\d{0,20}$/.test(query.value)) return;
    lineBusy.value = true;
    const id = window.setTimeout(
      async () => {
        try {
          const result = await get<{ total: number; rows: Line[] }>(path() + '/lines', {
            query: {
              month: month.value,
              page: String(page.value),
              search: query.value,
              ...(selected.value ? { day: selected.value } : {}),
            },
            silent: true,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (page.value && page.value * 20 >= result.total) {
            page.value = 0;
            return;
          }
          filtered.value = result.rows;
          total.value = result.total;
        } catch (e) {
          if (!controller.signal.aborted) lineError.value = String(e);
        } finally {
          if (!controller.signal.aborted) lineBusy.value = false;
        }
      },
      query.value ? 220 : 0,
    );
    cleanup(() => {
      controller.abort();
      window.clearTimeout(id);
    });
  },
  { flush: 'post' },
);
const money = (x: number | null) =>
  x === null ? '—' : x.toLocaleString('en-US', { maximumFractionDigits: 8, minimumFractionDigits: 2 });
let timer: number | undefined,
  closed = false;
async function load(reset = false) {
  window.clearTimeout(timer);
  if (!slug.value || !month.value) return;
  error.value = '';
  busy.value = true;
  if (reset) {
    data.value = undefined;
    selected.value = '';
    page.value = 0;
    query.value = '';
  }
  try {
    const res = await get<Data>(path(), { query: { month: month.value, compact: '1' }, silent: true });
    data.value = res;
    if (reset) {
      form.auto = res.job.auto;
      form.from = month.value + '-01';
      const end = new Date(Date.UTC(Number(month.value.slice(0, 4)), Number(month.value.slice(5)), 0))
        .toISOString()
        .slice(0, 10);
      form.to = end < res.today ? end : yesterday;
      entry.day = form.to;
      entry.end = form.to;
    }
    if (!closed && res.job.cursor && !res.job.error) timer = window.setTimeout(() => load(), 4000);
  } catch (e) {
    error.value = String(e);
  } finally {
    busy.value = false;
  }
}
async function write(op: string, payload: unknown) {
  if (
    busy.value ||
    data.value?.demo ||
    !window.confirm(
      t('确认更新本站账簿？不会修改上游余额。', 'Update this ledger? Upstream balances are unchanged.') +
        ' ' +
        slug.value,
    )
  )
    return;
  busy.value = true;
  window.clearTimeout(timer);
  try {
    await post(path() + '/' + op, payload, { silent: true });
    entry.ref = '';
    await load();
  } catch (e) {
    error.value = String(e);
  } finally {
    busy.value = false;
  }
}
function add() {
  const { kind, day, ref, currency, amount, cost, user, end, channel } = entry;
  return write('entries', {
    kind,
    day,
    ref,
    currency: currency.trim().toUpperCase(),
    amount,
    ...(kind === 'purchase'
      ? { channel }
      : kind === 'subscription'
        ? { user, end }
        : kind === 'income'
          ? { user }
          : kind === 'statement'
            ? { cost }
            : {}),
  });
}
async function download() {
  const url = path(),
    name = slug.value + '-' + month.value;
  const blob = await getBlob(url, { query: { month: month.value, csv: '1' } });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'profit-' + name + '.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
onMounted(async () => {
  try {
    sites.value = (await get<SitesResponse>('/api/sites')).sites.filter((s) => s.status !== 'destroyed');
  } catch (e) {
    error.value = String(e);
  }
});
onBeforeUnmount(() => {
  closed = true;
  window.clearTimeout(timer);
});
</script>
<template>
  <section class="rp-panel min-w-0 space-y-4 p-4 text-xs" data-testid="books">
    <header class="flex flex-wrap items-center gap-3">
      <h2 class="mr-auto text-base font-semibold">
        {{ t('财务对账与月度利润', 'Reconciliation and monthly profit') }}
      </h2>
      <select v-model="slug" data-testid="book-site" :disabled="busy" @change="load(true)">
        <option disabled value="">{{ t('选择站点', 'Select site') }}</option>
        <option v-for="s in sites" :key="s.slug" :value="s.slug">{{ s.slug }}</option>
      </select>
      <input
        type="month"
        v-model="month"
        :disabled="busy"
        min="2000-01"
        :max="yesterday.slice(0, 7)"
        :aria-label="t('月份', 'Month')"
        @change="load(true)"
      />
      <Button size="sm" variant="outline" :disabled="!slug || busy" @click="load()">{{
        t('刷新', 'Refresh')
      }}</Button>
    </header>
    <p v-if="error" role="alert" class="text-red">{{ error }}</p>
    <p v-if="busy">{{ t('正在核对…', 'Loading…') }}</p>
    <template v-if="data">
      <div class="flex flex-wrap items-center gap-3">
        <span
          >{{ data.engine }} · USD · UTC+8 · {{ t('已采集', 'Collected') }} {{ data.days.length }} /
          {{ data.days.length + data.summary.missing.length }} {{ t('天', 'days') }}</span
        >
        <strong v-if="data.demo">{{ t('演示凭证 · 只读', 'Sample invoices · read only') }}</strong>
        <button class="ml-auto text-accent" @click="download">
          {{ t('月报与客户日账 CSV', 'Monthly and daily CSV') }} ↓
        </button>
      </div>
      <div class="grid grid-cols-2 gap-2 lg:grid-cols-5" data-testid="book-totals">
        <div
          v-for="(v, k) in [
            money(data.summary.charge),
            money(data.summary.cost),
            money(data.summary.profit),
            data.summary.matched,
            data.summary.mismatches,
          ]"
          :key="k"
          class="rounded-lg bg-panel-2 p-3"
        >
          <span class="text-muted">{{
            [
              t('已采收入', 'Revenue'),
              t('已采成本', 'Cost'),
              t('已采毛利', 'Profit'),
              t('对平天数', 'Matched days'),
              t('差异天数', 'Mismatches'),
            ][k]
          }}</span>
          <strong class="mt-1 block break-all text-base" :class="k === 4 && v ? 'text-red' : ''">{{ v }}</strong>
        </div>
      </div>
      <SettlementPanel
        :key="slug + month"
        :s="data.settlement"
        :month="month"
        :slug="slug"
        :demo="data.demo"
        :busy="busy"
        :today="data.today"
        :rates="data.items.filter((x) => x.kind === 'fx')"
        @submit="write('settlement', $event)"
      />
      <p v-if="data.summary.missing.length" class="text-amber">
        {{ t('以下日期未计入合计', 'Excluded days') }} · {{ data.summary.missing.join(', ') }}
      </p>
      <details class="rounded-lg border border-subtle p-3">
        <summary>
          {{ t('用量增量采集与历史补采', 'Incremental collection and backfill') }} ·
          {{
            data.job.error
              ? t('采集失败', 'Failed')
              : data.job.cursor || (data.job.auto ? t('每日开启', 'Daily on') : t('每日关闭', 'Daily off'))
          }}
        </summary>
        <p>
          {{
            t(
              '只采集已结束的北京时间自然日。重复补采按天替换。开启后从已处理日期之后追至昨天。',
              'Closed Beijing days only. Recollection replaces each complete day. Automatic collection catches up through yesterday.',
            )
          }}
        </p>
        <div class="flex flex-wrap items-center gap-2">
          <input v-model="form.from" type="date" :max="yesterday" /> →
          <input v-model="form.to" type="date" :max="yesterday" />
          <label><input type="checkbox" v-model="form.auto" /> {{ t('每日增量', 'Daily collection') }}</label>
          <Button
            size="sm"
            :disabled="data.demo || busy || !!(data.job.cursor && !data.job.error)"
            @click="write('collect', form)"
            >{{ t('开始采集', 'Collect') }}</Button
          >
          <Button
            v-if="data.job.error"
            size="sm"
            :disabled="busy || data.demo"
            @click="write('collect', { from: data.job.cursor, to: data.job.through, auto: data.job.auto })"
            >{{ t('从失败日重试', 'Retry failed day') }} {{ data.job.error }}</Button
          >
          <Button
            v-if="data.job.auto || data.job.cursor"
            size="sm"
            variant="outline"
            :disabled="data.demo || busy"
            @click="write('stop', {})"
            >{{ t('停止采集', 'Stop') }}</Button
          >
        </div>
      </details>
      <details class="rounded-lg border border-subtle p-3">
        <summary>
          {{ t('汇率、采购、订阅与对账凭证', 'Rates, purchases, subscriptions and statements') }} ·
          {{ data.items.length }}
        </summary>
        <p>
          {{
            t(
              '汇率填写每单位外币折合美元，入账时锁定。采购按渠道当日请求数分摊，订阅按含首尾的服务日均摊。额外收入请勿重复录入用量扣费。对账单只作比较。',
              'Enter USD per unit. Rates lock at posting. Allocate daily purchases by channel request count and subscriptions by service days inclusive. Do not duplicate usage charges. Statements are comparison only.',
            )
          }}
        </p>
        <form class="flex flex-wrap items-end gap-2" @submit.prevent="add">
          <label
            >{{ t('类型', 'Type')
            }}<select v-model="entry.kind">
              <option
                v-for="k in [
                  'fx',
                  'income',
                  'subscription',
                  'statement',
                  ...(data.engine === 'newapi' ? ['purchase'] : []),
                ]"
                :key="k"
                :value="k"
              >
                {{ labels[k] }}
              </option>
            </select></label
          >
          <label
            >{{ t('入账日 / 起始日', 'Date / start')
            }}<input type="date" v-model="entry.day" :max="yesterday" required
          /></label>
          <label v-if="entry.kind === 'subscription'"
            >{{ t('结束日', 'End') }}<input type="date" v-model="entry.end" required
          /></label>
          <label
            >{{ entry.kind === 'subscription' ? t('上游订阅 ID', 'Subscription ID') : t('唯一凭证号', 'Reference')
            }}<input v-model.trim="entry.ref" required maxlength="64"
          /></label>
          <label v-if="['income', 'subscription'].includes(entry.kind)"
            >{{ t('客户 ID', 'User ID') }}<input v-model.trim="entry.user" required
          /></label>
          <label v-if="entry.kind === 'purchase'"
            >{{ t('渠道 ID', 'Channel ID') }}<input v-model.trim="entry.channel" required
          /></label>
          <label>{{ t('币种', 'Currency') }}<input v-model="entry.currency" maxlength="3" required /></label>
          <label
            >{{
              entry.kind === 'fx'
                ? t('美元汇率', 'USD rate')
                : entry.kind === 'statement'
                  ? t('收入', 'Revenue')
                  : t('金额', 'Amount')
            }}<input v-model.number="entry.amount" type="number" step="any" min="0" required
          /></label>
          <label v-if="entry.kind === 'statement'"
            >{{ t('成本', 'Cost') }}<input v-model.number="entry.cost" type="number" step="any" min="0" required
          /></label>
          <Button type="submit" size="sm" :disabled="busy || data.demo">{{ t('记账', 'Post') }}</Button>
        </form>
        <div class="max-h-48 overflow-auto">
          <p v-for="i in [...data.items].reverse()" :key="i.ref" class="break-all">
            {{ i.day }} {{ i.end }} ·
            {{ i.reversal ? t('冲销', 'Reversal') + ' ' + i.reversal.side : labels[i.kind] }} {{ i.model }}
            {{ i.basis }} · {{ i.ref }} · {{ i.user || i.channel }} {{ i.currency }}
            {{ i.reversal ? -i.amount : i.amount }} {{ i.cost }} × {{ i.rate }}
            <button v-if="!data.demo" class="text-red" @click="write('entries', { void: i.ref, time: i.time })">
              {{ t('撤销', 'Void') }}
            </button>
          </p>
        </div>
      </details>
      <p>
        {{
          t(
            '差额 = 日账 − 对账单，绝对值达到 0.01 美元标记差异。点击日期查看客户明细。',
            'Gap = ledger minus statement. Flagged from USD 0.01. Select a day to inspect customers.',
          )
        }}
      </p>
      <div class="max-h-64 overflow-auto">
        <table>
          <thead>
            <tr>
              <th
                v-for="h in [
                  t('日期', 'Day'),
                  t('请求', 'Requests'),
                  t('收入', 'Revenue'),
                  t('成本', 'Cost'),
                  t('毛利', 'Profit'),
                  t('收入差', 'Revenue gap'),
                  t('成本差', 'Cost gap'),
                  t('异常 / 状态', 'Issues / status'),
                ]"
                :key="h"
              >
                {{ h }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in data.days" :key="r.day">
              <td>
                <button
                  class="text-accent"
                  @click="
                    selected = r.day;
                    page = 0;
                  "
                >
                  {{ r.day }}
                </button>
              </td>
              <td>{{ r.scanned }}</td>
              <td>{{ money(r.charge) }}</td>
              <td>{{ money(r.cost) }}</td>
              <td>{{ money(r.profit) }}</td>
              <td>{{ money(r.revenueGap) }}</td>
              <td>{{ money(r.costGap) }}</td>
              <td :class="r.issues.includes('mismatch') ? 'text-red' : ''">
                {{ r.issues.map((k) => labels[k === 'subscription' ? 'subscriptionGap' : k]).join(' · ') || '✓' }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="flex flex-wrap items-center gap-3">
        <strong>{{ selected || t('本月客户', 'Customers this month') }}</strong><button
          v-if="selected"
          class="text-accent"
          @click="
            selected = '';
            page = 0;
          "
        >
          {{ t('返回整月', 'Full month') }}</button
        ><input v-model="query" type="search" :placeholder="t('客户 ID', 'User ID')" @input="page = 0" />
      </div>
      <p v-if="detail" class="break-all">
        {{ t('渠道', 'Channels') }} {{ detail.channels.join(', ') }} ·
        {{ t('客户 / 订阅', 'User / subscription') }} {{ detail.subscriptions.join(', ') }}
      </p>
      <div class="overflow-x-auto">
        <table>
          <thead>
            <tr>
              <th
                v-for="h in [
                  'ID',
                  t('请求', 'Requests'),
                  t('收入', 'Revenue'),
                  t('成本', 'Cost'),
                  t('毛利', 'Profit'),
                ]"
                :key="h"
              >
                {{ h }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in filtered" :key="r.user">
              <td>{{ r.user }}</td>
              <td>{{ r.count }}</td>
              <td>{{ money(r.charge) }}</td>
              <td>{{ money(r.cost) }}</td>
              <td>{{ money(r.profit) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="lineError" role="alert" class="text-red">{{ lineError }}</p>
      <p v-else-if="lineBusy">…</p>
      <p v-else-if="!total">{{ t('没有匹配的客户', 'No matching customers') }}</p>
      <div v-if="total > 20" class="flex justify-end gap-3">
        <button :disabled="!page" @click="page--">←</button>{{ page + 1 }} / {{ Math.ceil(total / 20)
        }}<button :disabled="(page + 1) * 20 >= total" @click="page++">→</button>
      </div>
    </template>
  </section>
</template>
<style scoped>
select,
input:not([type='checkbox']) {
  padding: 6px;
  border: 1px solid #8886;
  border-radius: 6px;
  max-width: 100%;
  background: transparent;
}
form input,
form select {
  display: block;
  width: 9rem;
  margin-top: 4px;
}
summary {
  cursor: pointer;
  font-weight: 600;
}
details p {
  margin: 10px 0;
}
table {
  width: 100%;
  white-space: nowrap;
  text-align: left;
}
td,
th {
  padding: 7px;
  border-bottom: 1px solid #8883;
}
</style>
