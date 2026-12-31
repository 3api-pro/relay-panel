<script setup lang="ts">
import {phrase} from "../phrases";
import { ref, computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { get, post } from '../api/client';

const skipped = ref<number>();
async function inventory() {
  const data = await get<{ items: Pick<Item, 'label' | 'engine' | 'baseUrl'>[]; skipped: number }>(
    '/api/migration/inventory',
  );
  skipped.value = data.skipped;
  return data.items;
}
const emit = defineEmits(['refresh']);
const { locale } = useI18n(),
  l = (a: string, b: string) => (phrase(locale.value,a,b));
const raw = ref(''),
  running = ref(false),
  error = ref(false);
type Item = {
  label: string;
  engine: string;
  baseUrl: string;
  key: string;
  state: 'pending' | 'duplicate' | 'ok' | 'failed';
};
const rows = ref<Item[]>([]);
const pending = computed(() => rows.value.filter((r) => ['pending', 'failed'].includes(r.state)));
function address(value: string) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw Error();
  return u.href.replace(/\/+$/, '');
}
async function preview() {
  error.value = false;
  rows.value = [];
  try {
    const seen = new Set((await inventory()).map((s) => s.baseUrl.replace(/\/+$/, '')));
    const items = JSON.parse(raw.value);
    if (!Array.isArray(items) || !items.length || items.length > 100) throw Error();
    rows.value = items.map((item) => {
      const { engine, label, baseUrl } = item;
      if (
        !['sub2api', 'newapi'].includes(engine) ||
        typeof label !== 'string' ||
        !label.trim() ||
        label.length > 64
      )
        throw Error();
      const url = address(baseUrl),
        duplicate = seen.has(url);
      seen.add(url);
      return { engine, label, baseUrl: url, key: '', state: duplicate ? 'duplicate' : 'pending' };
    });
    raw.value = '';
  } catch {
    error.value = true;
  }
}
async function download() {
  const list = await inventory();
  if (!list.length) return;
  for (let offset = 0; offset < list.length; offset += 100) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(
      new Blob([JSON.stringify(list.slice(offset, offset + 100), null, 2)], { type: 'application/json' }),
    );
    a.download = 'relay-sites-' + (1 + offset / 100) + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
}
async function connect() {
  if (
    running.value ||
    !confirm(
      l(
        '确认只读接入这些站点？请核对每个目标域名。',
        'Confirm read-only connections after checking each destination.',
      ),
    )
  )
    return;
  running.value = true;
  for (const row of pending.value) {
    const { label, engine, baseUrl } = row;
    try {
      await post(
        '/api/sites/adopt',
        { engine, label, baseUrl, readonly: true, adminApiKey: row.key.trim() },
        { silent: true },
      );
      row.state = 'ok';
    } catch {
      row.state = 'failed';
    } finally {
      row.key = '';
    }
  }
  running.value = false;
  emit('refresh');
}
</script>
<template>
  <details class="rp-panel space-y-3 p-4 text-sm" data-testid="transfer">
    <summary class="cursor-pointer font-semibold">
      {{ l('批量接入与迁移', 'Bulk connect & migrate') }} · New API / Sub2API
    </summary>
    <p>
      {{
        l(
          '只迁移 HTTPS 站点连接，每批最多 100 个。导出不含凭据，导入默认为只读。不会复制上游用户、账单或数据库。',
          'Move HTTPS connections only, up to 100 per batch. No credentials in exports. Imports are read-only. Users, billing and databases stay upstream.',
        )
      }}
    </p>
    <button class="text-accent" @click="download">{{ l('导出站点清单', 'Export inventory') }}</button>
    <p v-if="skipped !== undefined">
      {{
        l(
          '仅导出本人已接入的活跃 HTTPS 根地址，跳过非标准地址',
          'Active, personally owned HTTPS origins only. Skipped non-standard addresses',
        )
      }}
      · {{ skipped }}
    </p>
    <input
      type="file"
      accept=".json"
      class="ml-2 max-w-full"
      :disabled="running"
      @change="
        async (e) => {
          const f = (e.target as HTMLInputElement).files?.[0];
          if (f) {
            raw = f.size <= 200000 ? await f.text() : '';
            preview();
          }
        }
      "
    />
    <textarea
      v-model="raw"
      :disabled="running"
      class="w-full rounded border border-border bg-panel p-3"
      placeholder='[{"engine":"newapi","label":"North","baseUrl":"https://relay.example.org"}]'
      @input="rows = []"
    />
    <button :disabled="running" class="text-accent" @click="preview">
      {{ l('校验并预览', 'Validate & preview') }}
    </button>
    <p v-if="error" role="alert">
      {{ l('清单无效，请核对格式、数量和 HTTPS 地址', 'Check JSON, batch size and HTTPS addresses') }}
    </p>
    <div v-for="(row, i) in rows" :key="i" class="flex flex-wrap items-center gap-2 break-all">
      {{ row.engine }} · {{ row.label }} · {{ row.baseUrl }}
      <span>{{
        {
          ok: l('成功', 'Connected'),
          failed: l('失败，请核对后重试', 'Failed, verify before retry'),
          duplicate: l('重复，已跳过', 'Duplicate, skipped'),
          pending: l('待接入', 'Pending'),
        }[row.state]
      }}</span>
      <input
        v-if="pending.includes(row)"
        v-model="row.key"
        :disabled="running"
        type="password"
        autocomplete="off"
        placeholder="Admin API key"
        class="rounded border border-border bg-panel p-2"
      />
    </div>
    <button
      v-if="pending.length"
      class="rounded bg-accent p-2 text-white disabled:opacity-40"
      :disabled="running || pending.some((r) => !r.key.trim())"
      @click="connect"
    >
      {{ l('只读接入', 'Connect read-only') }} · {{ pending.length }}
    </button>
    <button v-if="rows.length" class="ml-3" :disabled="running" @click="rows = []">
      {{ l('清空', 'Clear') }}
    </button>
  </details>
</template>
