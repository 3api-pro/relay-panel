<script setup lang="ts">
import {phrase} from "../phrases";
import { reactive, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from '../components/ui/Button.vue';
export type Settlement = {
  allocation: { channel: string; model: string; tokens: number | null; charge: number | null; requests: number }[];
  config: { inbox: boolean; fx: boolean; brief: boolean; margin: number };
  inboxReady: boolean;
  inboxPath: string;
  fxDay?: string;
  last?: string;
  error?: string;
  locked: boolean;
  alerts: string[];
  ar: number;
  ap: number;
  net: number;
  incoming: number;
  outgoing: number;
  overdue: number;
  recovery: number | null;
  balances: {
    ref: string;
    party: string;
    side: string;
    amount: number;
    due: string;
    left: number;
    late: boolean;
  }[];
  payments: { ref: string; invoice: string; day: string; amount: number }[];
  closed: { month: string; profit: number; actor: string }[];
  reversed: { ref: string; day: string; reason: string }[];
};
const props = defineProps<{
  s: Settlement;
  month: string;
  slug: string;
  demo: boolean;
  busy: boolean;
  today: string;
  rates: { ref: string; currency: string; amount: number; day: string }[];
}>();
const emit = defineEmits<{ submit: [payload: unknown] }>();
const { locale } = useI18n(),
  t = (zh: string, en: string) => (phrase(locale.value,zh,en));
const settings = reactive({ ...props.s.config });
const yesterday = new Date(Date.parse(props.today) - 86400000).toISOString().slice(0, 10);
const day = props.month === yesterday.slice(0, 7) ? yesterday : props.month + '-01';
const debt = reactive({ day, ref: '', party: '', amount: 0, due: day, side: 'ar' });
const cash = reactive({ day, ref: '', amount: 0, invoice: '' });
const rev = reactive({ day: yesterday, ref: '', reason: '' });
const confirm = ref(''),
  json = ref(''),
  error = ref('');
const example = JSON.stringify([
  { ref: 'INV-1', day, channel: '1', model: 'model-name', basis: 'tokens', currency: 'USD', amount: 25, due: day },
]);
function upload() {
  try {
    error.value = '';
    const rows = JSON.parse(json.value);
    if (!Array.isArray(rows)) throw Error();
    emit('submit', { op: 'import', rows });
  } catch {
    error.value = t('请输入 JSON 数组', 'Expected a JSON array');
  }
}
async function file(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  if (f.size > 1048576) {
    error.value = 'Max 1 MB';
    return;
  }
  json.value = await f.text();
}
const fmt = (n: number | null) => (n === null ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: 4 }));
</script>
<template>
  <section class="space-y-3 rounded-lg border border-subtle p-3" data-testid="settlement">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <strong class="text-sm">{{ t('资金与月结', 'Cash & closing') }} · USD</strong>
      <span
        >{{ s.locked ? t('已锁账', 'Locked') : t('开放期间', 'Open period') }} ·
        {{ t('利润预警', 'Margin alerts') }} {{ s.alerts.length }}</span
      >
    </div>
    <div class="grid grid-cols-2 gap-2 md:grid-cols-4">
      <div
        v-for="(v, i) in [s.ar, s.ap, s.overdue, s.recovery, s.incoming, s.outgoing, s.net]"
        :key="i"
        class="min-w-0 rounded-md bg-muted p-2"
      >
        {{
          [
            t('应收余额', 'Receivable'),
            t('应付余额', 'Payable'),
            t('逾期应收', 'Past due'),
            t('累计回款率', 'Collection %'),
            t('本月收款', 'Receipts'),
            t('本月付款', 'Payments'),
            t('净现金流', 'Net flow'),
          ][i]
        }}
        <strong class="block break-all text-base" :class="(i === 2 && v) || (v ?? 0) < 0 ? 'text-red' : ''"
          >{{ fmt(v) }}{{ i === 3 && v !== null ? '%' : '' }}</strong
        >
      </div>
    </div>
    <p v-if="s.alerts.length" class="text-amber">
      {{ t('亏损或毛利率低于阈值', 'Negative profit or margin below target') }} · {{ s.alerts.join(', ') }}
    </p>
    <p v-if="s.error" class="text-red">{{ t('自动同步失败', 'Sync failed') }} · {{ s.error }}</p>
    <details>
      <summary>{{ t('采购账单导入与模型分摊', 'Supplier import & model allocation') }}</summary>
      <p>
        {{
          t(
            '按日期、渠道、可选模型匹配已采集用量。撤销后同单号停止自动导入。每批最多 500 行，重复导入跳过相同凭证。旧数据缺少模型或 Token 时请先补采。',
            'Match collected usage by date, channel and optional model. Voided IDs skip auto-import. Up to 500 rows. Backfill legacy records first.',
          )
        }}
      </p>
      <p>
        tokens · Token / usage · {{ t('实际扣费', 'Actual charge') }} / requests · {{ t('请求数', 'Requests') }}
      </p>
      <div class="my-2 max-h-40 overflow-auto">
        <table class="w-full text-left">
          <thead>
            <tr>
              <th>{{ t('渠道', 'Channel') }}</th>
              <th>{{ t('月度模型', 'Model') }}</th>
              <th>Token</th>
              <th>USD</th>
              <th>{{ t('请求', 'Calls') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(a, i) in s.allocation" :key="i">
              <td>{{ a.channel || '—' }}</td>
              <td class="break-all">{{ a.model || '—' }}</td>
              <td>{{ fmt(a.tokens) }}</td>
              <td>{{ fmt(a.charge) }}</td>
              <td>{{ a.requests }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <code class="block break-all">{{ example }}</code>
      <fieldset :disabled="demo || busy">
        <input type="file" accept=".json" @change="file" /><textarea
          v-model="json"
          rows="3"
          class="w-full"
          :placeholder="example"
        ></textarea>
        <Button size="sm" @click="upload">{{ t('匹配并登记应付', 'Match & post payable') }}</Button> {{ error }}
      </fieldset>
    </details>
    <details>
      <summary>{{ t('往来账款与收付款记录', 'Invoices & cash journal') }}</summary>
      <p>
        {{
          t(
            '余额截至所选月末或今天。以下登记仅用于资金跟踪，不重复计入利润。',
            'Balances through month end or today. Cash tracking does not change profit.',
          )
        }}
      </p>
      <div class="max-h-48 overflow-auto">
        <p v-for="b in s.balances" :key="b.ref" :class="b.late ? 'text-amber' : ''">
          {{ b.side.toUpperCase() }} · {{ b.ref }} · {{ b.party }} · {{ b.due }} · {{ fmt(b.left) }} /
          {{ fmt(b.amount) }}
        </p>
        <p v-for="p in s.payments.filter((x) => x.day.startsWith(month))" :key="p.ref">
          {{ p.day }} · {{ p.ref }} → {{ p.invoice }} · {{ fmt(p.amount) }}
        </p>
      </div>
      <fieldset :disabled="demo || busy">
        <form @submit.prevent="emit('submit', { op: 'debt', row: debt })">
          <select v-model="debt.side">
            <option value="ar">{{ t('应收', 'Receivable') }}</option>
            <option value="ap">{{ t('应付', 'Payable') }}</option>
          </select>
          <input required v-model="debt.ref" :placeholder="t('单号', 'Invoice ID')" /><input
            required
            v-model="debt.party"
            :placeholder="t('往来方', 'Customer / supplier')"
          />
          <label
            >{{ t('发生日', 'Issued') }} <input required type="date" v-model="debt.day" :max="yesterday" /></label
          ><label>{{ t('到期', 'Due') }} <input required type="date" v-model="debt.due" /></label>
          <label
            >USD <input required type="number" min="0.00000001" step="any" v-model.number="debt.amount"
          /></label>
          <Button type="submit" size="sm">{{ t('登记账款', 'Record invoice') }}</Button>
        </form>
        <form @submit.prevent="emit('submit', { op: 'cash', row: cash })">
          <select required v-model="cash.invoice">
            <option value="" disabled>{{ t('待核销账款', 'Open invoice') }}</option>
            <option v-for="b in s.balances.filter((b) => b.left > 0)" :key="b.ref" :value="b.ref">
              {{ b.side }} · {{ b.ref }} · {{ b.left }}
            </option>
          </select>
          <input required v-model="cash.ref" :placeholder="t('流水号', 'Payment ID')" /><input
            type="date"
            required
            v-model="cash.day"
            :max="yesterday"
          /><label
            >USD <input type="number" required min="0.00000001" step="any" v-model.number="cash.amount"
          /></label>
          <Button type="submit" size="sm">{{ t('登记收付款', 'Record payment') }}</Button>
        </form>
      </fieldset>
    </details>
    <details>
      <summary>{{ t('自动化、汇率历史与经营简报', 'Automation, FX history & briefings') }}</summary>
      <p>
        {{ t('每 5 分钟检查一次。自动导入需在服务器配置目录', 'Every 5 minutes. Configure server folder') }}
        {{ s.inboxPath }}/{{ slug }}.json · {{ s.inboxReady ? '✓' : '—' }}
      </p>
      <fieldset :disabled="demo || busy">
        <form @submit.prevent="emit('submit', { op: 'settings', config: settings })">
          <label
            ><input type="checkbox" v-model="settings.inbox" :disabled="!s.inboxReady && !settings.inbox" />
            JSON</label
          >
          <label><input type="checkbox" v-model="settings.fx" /> ECB → USD {{ s.fxDay }}</label>
          <label
            ><input type="checkbox" v-model="settings.brief" />
            {{ t('昨日结算简报与预警', 'Daily brief & alerts') }} {{ s.last }}</label
          >
          <label
            >{{ t('毛利率阈值', 'Margin threshold') }} %
            <input type="number" required min="-100" max="100" step="any" v-model.number="settings.margin"
          /></label>
          <Button size="sm" type="submit">{{ t('保存', 'Save') }}</Button>
        </form>
      </fieldset>
      <div class="max-h-36 overflow-auto">
        <p v-for="r in [...rates].sort((a, b) => b.day.localeCompare(a.day))" :key="r.ref">
          {{ r.day }} · 1 {{ r.currency }} = {{ r.amount }} USD · {{ r.ref }}
        </p>
      </div>
    </details>
    <details>
      <summary>{{ t('月结锁账与跨期冲销', 'Close month & reverse entries') }}</summary>
      <p>
        {{
          t(
            '仅可锁定完整且对账通过的历史月份。锁账不可撤回。原凭证整笔冲销到已采集的开放日。',
            'Only fully reconciled past months can close. Closing is permanent. Reverse a closed entry in full on an open collected day.',
          )
        }}
      </p>
      <p v-for="c in s.closed" :key="c.month">{{ c.month }} · {{ c.profit }} USD · {{ c.actor }}</p>
      <p v-for="r in s.reversed" :key="r.ref">{{ r.day }} · {{ r.ref }} · {{ r.reason }}</p>
      <fieldset :disabled="demo || busy">
        <form v-if="!s.locked" @submit.prevent="emit('submit', { op: 'close', month, confirm })">
          <input required v-model="confirm" :placeholder="t('输入月份', 'Type month') + ' ' + month" /><Button
            type="submit"
            size="sm"
            :disabled="confirm !== month"
            >{{ t('确认锁账', 'Close permanently') }}</Button
          >
        </form>
        <form @submit.prevent="emit('submit', { op: 'reverse', ...rev })">
          <input required v-model="rev.ref" :placeholder="t('原凭证号', 'Original reference')" /><input
            type="date"
            required
            v-model="rev.day"
            :max="yesterday"
          /><input required v-model="rev.reason" :placeholder="t('冲销原因', 'Reason')" /><Button
            size="sm"
            type="submit"
            >{{ t('整笔冲销', 'Reverse in full') }}</Button
          >
        </form>
      </fieldset>
    </details>
  </section>
</template>
<style scoped>
summary {
  cursor: pointer;
  font-weight: 600;
  padding: 0.4rem 0;
}
p,
code {
  margin: 0.5rem 0;
  overflow-wrap: anywhere;
}
fieldset {
  min-width: 0;
}
form {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
  align-items: center;
  margin: 0.75rem 0;
}
input,
select,
textarea {
  background: transparent;
  border: 1px solid #8886;
  border-radius: 6px;
  padding: 0.4rem;
  max-width: 100%;
  min-width: 0;
}
input[type='number'] {
  width: 7rem;
}
label {
  min-width: 0;
}
</style>
