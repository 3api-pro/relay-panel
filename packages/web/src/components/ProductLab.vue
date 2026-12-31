<script setup lang="ts">
import {phrase} from '../phrases'
import {currentLocale} from '../i18n'
import { computed, ref } from 'vue';
const props = defineProps<{ zh: boolean }>();
const l = (a: string, b: string) => (phrase(currentLocale(),a,b));
const period = ref(7),
  change = ref(0),
  engine = ref('All');
const days = computed(() =>
  Array.from({ length: period.value }, (_, i) => {
    const revenue =
      (engine.value === 'All' ? 850 : engine.value === 'Sub2API' ? 500 : 350) *
      (1 + 0.15 * Math.sin(i * 1.3) + i / 110);
    const cost =
      revenue *
      (engine.value === 'All' ? 0.7 : engine.value === 'Sub2API' ? 0.63 : 0.8) *
      (1 + change.value / 100);
    return { revenue, cost, profit: revenue - cost };
  }),
);
function total(key: 'revenue' | 'cost' | 'profit') {
  return new Intl.NumberFormat(props.zh ? 'zh-CN' : currentLocale(), {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  }).format(days.value.reduce((sum, d) => sum + d[key], 0));
}
</script>
<template>
  <section class="lab" data-testid="product-lab">
    <small>RELAY LAB · {{ l('模拟数据', 'Sample data') }}</small>
    <h2>{{ l('采购价变了，毛利会变多少？', 'What if upstream prices change?') }}</h2>
    <div class="controls">
      <button v-for="e in ['All', 'New API', 'Sub2API']" :key="e" :aria-pressed="engine === e" @click="engine = e">
        {{ e === 'All' ? l('全部', 'All') : e }}
      </button>
      <button v-for="n in [7, 30]" :key="n" :aria-pressed="period === n" @click="period = n">
        {{ n }}{{ l('天', 'd') }}
      </button>
    </div>
    <div class="numbers">
      <div v-for="k in ['revenue', 'cost', 'profit'] as const" :key="k">
        {{ { revenue: l('收入', 'Revenue'), cost: l('采购成本', 'Cost'), profit: l('毛利', 'Gross profit') }[k]
        }}<strong>{{ total(k) }}</strong>
      </div>
    </div>
    <div class="bars">
      <div v-for="(d, i) in days" :key="i" :style="{ height: d.revenue / 13 + '%' }">
        <i
          :style="{
            height: Math.min(100, (d.cost / d.revenue) * 100) + '%',
            background: d.profit < 0 ? '#f86e78' : '#416688',
          }"
        />
      </div>
    </div>
    <label
      >{{ l('采购价格变化', 'Price change') }} {{ change }}%
      <input v-model.number="change" type="range" min="-30" max="50"
    /></label>
  </section>
</template>
<style scoped>
.lab {
  scroll-margin-top: 88px;
  width: min(1080px, 90%);
  margin: 0 auto 64px;
  padding: clamp(16px, 4vw, 48px);
  background: linear-gradient(130deg, #102536, #091321);
  border: 1px solid #25415a;
  border-radius: 22px;
  color: #d9ebff;
}
.lab small,
.lab strong {
  color: #62e7c0;
}
.lab h2 {
  font-size: clamp(23px, 3vw, 40px);
  margin: 16px 0;
}
.controls,
.numbers,
.bars {
  display: flex;
  gap: 8px;
  margin: 24px 0;
}
.controls,
.numbers {
  flex-wrap: wrap;
}
.lab button {
  padding: 6px 12px;
  border: 1px solid #416688;
  border-radius: 20px;
}
.lab button[aria-pressed='true'] {
  background: #62e7c0;
  color: #05202c;
}
.numbers div {
  flex: 1;
}
.numbers strong {
  display: block;
  font-size: clamp(17px, 3vw, 34px);
}
.bars {
  height: 140px;
  align-items: flex-end;
  gap: 1%;
}
.bars div {
  flex: 1;
  background: #62e7c0;
  display: flex;
  align-items: flex-end;
  border-radius: 4px;
}
.bars i {
  width: 100%;
}
.lab input {
  width: min(100%, 460px);
  accent-color: #62e7c0;
  vertical-align: middle;
}
</style>
