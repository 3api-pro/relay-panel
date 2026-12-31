<script setup lang="ts">
import {phrase} from "../phrases";
import { ref, reactive, computed, onMounted } from 'vue';
import { useI18n } from 'vue-i18n';
import { get, post } from '../api/client';
import Button from '../components/ui/Button.vue';
const props = defineProps<{ procurement?: boolean }>();
type V = number | null;
type Account = {
  id: string;
  provider: string;
  scope: string;
  name: string;
  site: string;
  channel: string;
  enabled: boolean;
  balance: number;
  target: number;
  budget: number;
  avg: V;
  remaining: number;
  committed: number;
  days: V;
  risk: string;
  suggested: number;
  need: V;
  invoices: { day: string; amount: number; disputed?: number; local?: string }[];
  orders: { id: string; amount: number; month: string; by: number; status: string; reviewer?: number }[];
};
type Report = {
  today: string;
  demo: boolean;
  failed: string[];
  from: string;
  to: string;
  accounts: Account[];
  totals: { profit: V; scenario: V; cost: V; net: V; revenue: V; ar: V; ap: V; overdue: V };
  sites: { slug: string; days: number; revenue: V; cost: V; profit: V; net: number; ar: number; ap: number }[];
  rank: { model: string; tokens: V; revenue: V; cost: V; profit: V; scenario: V }[];
  prices: { name: string; before: V; after: V; delta: V }[];
  forecast: { days: number; incoming: number; outgoing: number; net: number; cost: V }[];
};
const { locale } = useI18n(),
  t = (a: string, b: string) => (phrase(locale.value,a,b));
const fmt = (n: V) => (n === null ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: 5 }));
const path = '/api/customers/supply',
  report = ref<Report>(),
  busy = ref(false),
  error = ref(''),
  change = ref(10),
  selected = ref(''),
  basis = ref('tokens'),
  from = ref(''),
  to = ref(''),
  amount = ref(0);
const a = computed(() => report.value?.accounts.find((x) => x.id === selected.value));
const form = reactive({
  name: '',
  balance: 0,
  budget: 0,
  target: 14,
  secret: '',
  enabled: true,
  provider: 'openai',
  site: '',
  channel: '',
  scope: '',
});
const risk = computed<Record<string, string>>(() => ({
  ok: t('正常', 'OK'),
  budget: t('预算用尽', 'No budget'),
  shortfall: t('预算不足', 'Shortfall'),
  pending: t('待复核', 'Pending'),
  disabled: t('停用', 'Disabled'),
  coverage: t('不足 7 天', 'Less than 7 days'),
  stale: t('余额或账单过期', 'Stale data'),
  dispute: t('账单变化待核对', 'Disputed'),
}));
function edit() {
  const x = a.value;
  Object.assign(form, {
    name: x?.name ?? '',
    balance: x?.balance ?? 0,
    budget: x?.budget ?? 0,
    target: x?.target ?? 14,
    enabled: x?.enabled ?? true,
    secret: '',
    provider: x?.provider ?? 'openai',
    site: x?.site ?? '',
    channel: x?.channel ?? '',
    scope: x?.scope ?? '',
  });
  amount.value = x?.suggested ?? 0;
}
async function load(payload?: object) {
  if (busy.value) return;
  if (
    payload &&
    (report.value?.demo ||
      !window.confirm(
        t('确认更新采购记录？不执行转账。', 'Update procurement records? No transfer will be made.'),
      ))
  )
    return;
  busy.value = true;
  error.value = '';
  try {
    if (payload) await post(path, payload, { silent: true });
    const r = await get<Report>(path, {
      query: { view: props.procurement ? 'procurement' : 'analytics', change: String(change.value) },
      silent: true,
    });
    if (!report.value || !selected.value) selected.value = r.accounts[0]?.id ?? '';
    report.value = r;
    if (!to.value) {
      to.value = new Date(Date.parse(r.today) - 172800000).toISOString().slice(0, 10);
      from.value = r.from;
    }
    edit();
  } catch (e) {
    error.value = String(e);
  } finally {
    form.secret = '';
    busy.value = false;
  }
}
function save() {
  const { name, balance, budget, target, secret, enabled, provider, site, channel, scope } = form;
  return load({
    name,
    balance,
    budget,
    target,
    ...(secret ? { secret } : {}),
    ...(a.value ? { op: 'edit', id: a.value.id, enabled } : { op: 'create', site, provider, scope, channel }),
  });
}
function book(day: string, cost: number) {
  const local = window.prompt(
    t('供应商账期为 UTC。核对时区后输入北京入账日', 'UTC invoice. Confirm the Beijing posting date'),
    day,
  );
  if (local) void load({ op: 'post', id: a.value?.id, day, local, amount: cost, basis: basis.value });
}
onMounted(() => load());
</script>
<template>
  <section class="rp-panel min-w-0 space-y-3 p-4 text-xs" data-testid="supply">
    <div class="flex flex-wrap items-center gap-2">
      <h2 class="mr-auto text-base font-semibold">
        {{ procurement ? t('采购中心', 'Procurement') : t('经营分析中心', 'Business analytics') }}
      </h2>
      <span>{{ report?.from }} — {{ report?.to }} · USD</span>
      <label v-if="!procurement"
        >{{ t('采购成本变动', 'Cost shock') }} %
        <input type="number" step="1" min="-100" max="500" v-model.number="change"
      /></label>
      <Button size="sm" :disabled="busy" @click="load()">{{
        procurement ? t('刷新', 'Refresh') : t('刷新并模拟', 'Refresh & simulate')
      }}</Button>
    </div>
    <p v-if="error" class="text-red">{{ error }}</p>
    <template v-if="report">
      <p v-if="report.demo">{{ t('演示数据 · 只读', 'Demo · read only') }}</p>
      <template v-if="!procurement">
        <p v-if="report.failed.length || report.sites.some((s) => s.days < 30)" class="text-amber">
          {{ t('部分数据，合计仅含已采集日。读取失败站点', 'Partial coverage. Failed sites') }}
          {{ report.failed.join(', ') || '—' }}
        </p>
        <div data-testid="portfolio" class="grid grid-cols-2 gap-2 lg:grid-cols-4">
          <div
            v-for="(v, i) in [
              report.totals.revenue,
              report.totals.cost,
              report.totals.profit,
              report.totals.scenario,
              report.totals.net,
              report.totals.ar,
              report.totals.ap,
              report.totals.overdue,
            ]"
            :key="i"
            class="rounded-md border border-subtle p-3"
          >
            {{
              [
                t('收入', 'Revenue'),
                t('成本', 'Cost'),
                t('毛利', 'Gross profit'),
                t('模拟毛利', 'Scenario'),
                t('净现金流', 'Net cash'),
                t('应收', 'AR'),
                t('应付', 'AP'),
                t('逾期应收', 'Overdue'),
              ][i]
            }}
            <strong class="block break-all text-base" :class="(v ?? 0) < 0 ? 'text-red' : ''">{{ fmt(v) }}</strong>
          </div>
        </div>
        <details open>
          <summary>{{ t('站点合并明细与未来 7 / 30 天预测', 'Sites & 7 / 30 day forecast') }}</summary>
          <div class="scroll">
            <table>
              <thead>
                <tr>
                  <th
                    v-for="h in [
                      t('站点', 'Site'),
                      t('天数', 'Days'),
                      t('收入', 'Revenue'),
                      t('成本', 'Cost'),
                      t('毛利', 'Profit'),
                      t('净现金流', 'Net flow'),
                      'AR',
                      'AP',
                    ]"
                    :key="h"
                  >
                    {{ h }}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="s in report.sites" :key="s.slug">
                  <td>{{ s.slug }}</td>
                  <td>{{ s.days }}</td>
                  <td v-for="(v, i) in [s.revenue, s.cost, s.profit, s.net, s.ar, s.ap]" :key="i">{{ fmt(v) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p>
            {{
              t(
                '成本按近 30 天采集日均值外推，每站至少 7 天。现金流仅按未来到期账款推算，不含逾期款和新增交易。',
                'Cost uses a 30-day mean with at least 7 days per site. Cash uses scheduled balances only, excluding overdue and new sales.',
              )
            }}
          </p>
          <div class="grid gap-2 sm:grid-cols-2">
            <p v-for="f in report.forecast" :key="f.days" class="rounded border border-subtle p-2">
              <strong>{{ f.days }} {{ t('天', 'days') }}</strong> · {{ t('成本', 'Cost') }} {{ fmt(f.cost) }} ·
              {{ t('收', 'In') }} {{ fmt(f.incoming) }} · {{ t('付', 'Out') }} {{ fmt(f.outgoing) }} ·
              {{ t('净额', 'Net') }} {{ fmt(f.net) }}
            </p>
          </div>
        </details>
        <details open>
          <summary>{{ t('模型毛利排行与采购单价变化', 'Model margins & price changes') }}</summary>
          <p>
            {{
              t(
                '按已采集用量核算，无法归属的订阅收入与缺失成本标为 —。模拟保持销量及收入不变。',
                'Collected usage only. Missing cost or unattributed subscription revenue shows —. Simulations hold volume and revenue constant.',
              )
            }}
          </p>
          <div class="scroll">
            <table>
              <thead>
                <tr>
                  <th
                    v-for="h in [
                      t('模型', 'Model'),
                      'Token',
                      t('收入', 'Revenue'),
                      t('成本', 'Cost'),
                      t('毛利', 'Profit'),
                      t('模拟', 'Scenario'),
                    ]"
                    :key="h"
                  >
                    {{ h }}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="m in report.rank" :key="m.model">
                  <td>{{ m.model }}</td>
                  <td v-for="(v, i) in [m.tokens, m.revenue, m.cost, m.profit, m.scenario]" :key="i">
                    {{ fmt(v) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="scroll">
            <table>
              <thead>
                <tr>
                  <th>{{ t('站点 / 渠道 / 模型 · 每百万 Token', 'Site / channel / model · per 1M tokens') }}</th>
                  <th>{{ t('前 7 天', 'Previous 7d') }}</th>
                  <th>{{ t('近 7 天', 'Last 7d') }}</th>
                  <th>Δ %</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="p in report.prices" :key="p.name">
                  <td>{{ p.name }}</td>
                  <td>{{ fmt(p.before) }}</td>
                  <td>{{ fmt(p.after) }}</td>
                  <td>{{ fmt(p.delta) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </details>
      </template>
      <details v-else open data-testid="procurement">
        <summary>
          {{ t('供应商账户、采购账单与补款审批', 'Suppliers, invoices & approvals') }} ·
          {{ report.accounts.length }}
        </summary>
        <select v-model="selected" @change="edit" :disabled="busy">
          <option value="">{{ t('新增绑定', 'New account') }}</option>
          <option v-for="x in report.accounts" :key="x.id" :value="x.id">
            {{ x.name }} · {{ x.provider }} · {{ x.site }} / {{ x.channel }}
          </option>
        </select>
        <p>
          {{
            t(
              '每个项目或工作区绑定一个站点渠道。余额手动确认，月预算仅管控补款授权。',
              'Bind each project or workspace to one channel. Confirm balances manually. Monthly budget covers top-up authorizations only.',
            )
          }}
        </p>
        <fieldset :disabled="busy || report.demo">
          <form @submit.prevent="save">
            <select v-model="form.provider" :disabled="!!a">
              <option value="openai">OpenAI</option>
              <option value="anthropic">Anthropic</option>
            </select>
            <input v-model="form.scope" required :disabled="!!a" placeholder="proj_ / wrkspc_" />
            <select v-model="form.site" required :disabled="!!a">
              <option disabled value="">{{ t('站点', 'Site') }}</option>
              <option v-for="s in report.sites" :key="s.slug">{{ s.slug }}</option>
            </select>
            <input v-model="form.channel" required :disabled="!!a" :placeholder="t('渠道 ID', 'Channel ID')" />
            <input v-model="form.name" required :placeholder="t('账户名称', 'Name')" />
            <input
              type="password"
              v-model="form.secret"
              :required="!a"
              autocomplete="new-password"
              :placeholder="a ? t('留空保留原密钥', 'Keep existing key') : 'Admin API key'"
            />
            <label
              >{{ t('余额', 'Balance') }}
              <input required type="number" min="0" step="any" v-model.number="form.balance"
            /></label>
            <label
              >{{ t('月预算', 'Budget') }}
              <input required type="number" min="0" step="any" v-model.number="form.budget"
            /></label>
            <label
              >{{ t('备付天数', 'Target days') }}
              <input required type="number" min="1" max="90" v-model.number="form.target"
            /></label>
            <label v-if="a"><input type="checkbox" v-model="form.enabled" />{{ t('启用', 'Enabled') }}</label>
            <Button type="submit" size="sm">{{ t('保存并确认余额', 'Save & confirm balance') }}</Button>
          </form>
        </fieldset>
        <template v-if="a">
          <p>
            {{ risk[a.risk] }} · {{ t('日均采购', 'Daily cost') }} {{ fmt(a.avg) }} ·
            {{ t('可用天数', 'Days left') }} {{ fmt(a.days) }} · {{ t('已占预算', 'Reserved') }}
            {{ fmt(a.committed) }} · {{ t('剩余预算', 'Available') }} {{ fmt(a.remaining) }} ·
            {{ t('建议补款', 'Suggested') }} {{ fmt(a.suggested) }}
          </p>
          <fieldset :disabled="busy || report.demo">
            <form @submit.prevent="load({ op: 'request', id: a.id, amount })">
              <input
                v-model.number="amount"
                type="number"
                min="0.00000001"
                step="any"
                :max="a.suggested"
                required
              /><Button type="submit" size="sm" :disabled="!a.suggested">{{
                t('申请补款', 'Request top-up')
              }}</Button>
            </form>
            <div class="scroll">
              <p v-for="o in a.orders" :key="o.id">
                {{ o.month }} · #{{ o.by }} · {{ o.amount }} USD · {{ o.status }} {{ o.reviewer }}
                <template v-if="o.status === 'pending'"
                  ><Button size="sm" @click="load({ op: 'review', id: a.id, order: o.id, approve: true })">{{
                    t('批准', 'Approve')
                  }}</Button
                  ><Button size="sm" @click="load({ op: 'review', id: a.id, order: o.id, approve: false })">{{
                    t('拒绝', 'Reject')
                  }}</Button></template
                >
              </p>
            </div>
            <form @submit.prevent="load({ op: 'sync', id: a.id, from, to })">
              UTC <input type="date" v-model="from" required /> —
              <input type="date" v-model="to" required /><Button type="submit" size="sm">{{
                t('同步账单', 'Sync invoices')
              }}</Button>
              <select v-model="basis">
                <option value="tokens">Token</option>
                <option value="requests">{{ t('请求数', 'Requests') }}</option>
                <option value="usage">{{ t('扣费', 'Charge') }}</option>
              </select>
            </form>
            <div class="scroll">
              <p v-for="b in [...a.invoices].sort((x, y) => y.day.localeCompare(x.day))" :key="b.day">
                {{ b.day }} UTC · {{ fmt(b.amount) }} USD
                <span v-if="b.disputed !== undefined" class="text-red"
                  >{{ t('差异待核', 'Disputed') }} {{ fmt(b.disputed) }}</span
                >
                <span v-else-if="b.local">{{ t('北京入账日', 'Posted') }} {{ b.local }}</span>
                <Button v-else-if="b.amount > 0" size="sm" @click="book(b.day, b.amount)">{{
                  t('确认入账', 'Post')
                }}</Button>
              </p>
            </div>
          </fieldset>
        </template>
      </details>
    </template>
  </section>
</template>
<style scoped>
summary {
  font-weight: 600;
  cursor: pointer;
  padding: 0.5rem 0;
}
fieldset {
  min-width: 0;
}
p {
  margin: 0.55rem 0;
  overflow-wrap: anywhere;
}
form {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  flex-wrap: wrap;
  margin: 0.6rem 0;
}
input,
select {
  max-width: 100%;
  min-width: 0;
  padding: 0.4rem;
  border-radius: 6px;
  border: 1px solid #8886;
  background: transparent;
}
input[type='number'] {
  width: 6.5rem;
}
.scroll {
  overflow: auto;
  max-height: 17rem;
}
table {
  width: 100%;
  white-space: nowrap;
}
td,
th {
  text-align: right;
  padding: 0.4rem;
}
td:first-child,
th:first-child {
  text-align: left;
}
tbody tr {
  border-top: 1px solid #8883;
}
</style>
