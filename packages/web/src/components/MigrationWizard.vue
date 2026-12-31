<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { get, post } from '../api/client';
import type { SiteView } from '../api/types';
import { Button } from './ui';
const props = defineProps<{ sites: SiteView[] }>();
const { t } = useI18n();
type Item = { id: number; username: string; balance?: number; status: string };
type Plan = { counts: Record<string, number>; batch: number[]; rows: Item[]; digest: string; writable: boolean };
const source = ref(''),
  target = ref(''),
  password = ref(''),
  confirmation = ref(''),
  busy = ref(false),
  error = ref('');
const plan = ref<Plan>(),
  results = ref<{ id: number; status: string; targetId?: number }[]>();
const targets = computed(() =>
  props.sites.filter((s) => s.engine !== props.sites.find((x) => x.slug === source.value)?.engine),
);
watch(source, () => (target.value = ''));
watch([source, target], () => {
  plan.value = undefined;
  results.value = undefined;
  password.value = '';
  confirmation.value = '';
  error.value = '';
});
async function run(apply = false) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  results.value = undefined;
  const input = { source: source.value, target: target.value };
  try {
    if (apply && plan.value) {
      const response = await post<{ results: NonNullable<typeof results.value> }>('/api/admin/migration/apply', {
        ...input,
        password: password.value,
        confirmation: confirmation.value,
        digest: plan.value.digest,
      });
      results.value = response.results;
      await refreshHistory();
      plan.value = undefined;
    } else plan.value = await get('/api/admin/migration/preview?' + new URLSearchParams(input));
  } catch (e) {
    plan.value = undefined;
    error.value = String(e);
  } finally {
    password.value = '';
    confirmation.value = '';
    busy.value = false;
  }
}
type Route = { id: string; name: string; baseUrl: string; models: string[]; protocol: string };
const channels = ref<Route[]>([]),
  channel = ref<Route>(),
  secret = ref(''),
  models = ref(''),
  address = ref(''),
  routeResult = ref('');
watch([source, target], () => {
  channels.value = [];
  channel.value = undefined;
  routeResult.value = '';
  secret.value = '';
});
watch(channel, (c) => {
  secret.value = '';
  address.value = '';
  models.value = c?.models?.join(',') || '';
  routeResult.value = '';
});
const readChannels = async (slug: string) =>
  (await get<{ channels: Route[] }>('/api/sites/' + slug + '/channels')).channels;
async function transferChannel(create = false) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  routeResult.value = '';
  try {
    const [incoming, existing] = await Promise.all([readChannels(source.value), readChannels(target.value)]);
    channels.value = incoming.filter((r) => !existing.some((o) => o.name === r.name));
    if (!create) return;
    const c = channel.value;
    const current = channels.value.find((x) => x.id === c?.id);
    if (
      !c ||
      !current ||
      current.name !== c.name ||
      c.protocol !== current.protocol ||
      c.baseUrl !== current.baseUrl ||
      address.value !== current.baseUrl ||
      new URL(address.value).protocol !== 'https:'
    )
      throw Error(t('move.conflict'));
    const written = await post<{ verified: boolean; targetId: string }>('/api/admin/migration/channel', {
      source: source.value,
      target: target.value,
      sourceId: c.id,
      name: c.name,
      baseUrl: address.value,
      apiKey: secret.value,
      models: models.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      password: channelPassword.value,
      confirmation: channelConfirm.value,
    });
    routeResult.value = written.verified ? t('move.verified') + ' #' + written.targetId : t('move.review');
    await refreshHistory();
    channels.value = [];
    secret.value = '';
  } catch (e) {
    error.value = String(e);
  } finally {
    busy.value = false;
    secret.value = '';
    channelPassword.value = '';
    channelConfirm.value = '';
  }
}
const groupName = ref(''),
  groupRatio = ref(1),
  groupPass = ref(''),
  groupConfirm = ref('');
watch([source, target], () => {
  groupName.value = groupPass.value = groupConfirm.value = '';
  groupRatio.value = 1;
});
const sourcePlan = ref<number>(),
  targetGroup = ref<number>(),
  draftPass = ref(''),
  draftConfirm = ref('');
watch([source, target], () => {
  sourcePlan.value = targetGroup.value = undefined;
  draftPass.value = draftConfirm.value = '';
});
async function draft() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const response = await post<{ verified: boolean }>('/api/admin/migration/plan', {
      source: source.value,
      target: target.value,
      sourceId: sourcePlan.value,
      group: targetGroup.value,
      password: draftPass.value,
      confirmation: draftConfirm.value,
    });
    if (!response.verified) error.value = t('move.review');
    await refreshHistory();
  } catch (e) {
    error.value = String(e);
  } finally {
    draftPass.value = draftConfirm.value = '';
    busy.value = false;
  }
}
async function importGroup() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const result = await post<{ verified: boolean }>('/api/admin/migration/group', {
      source: source.value,
      target: target.value,
      name: groupName.value,
      ratio: groupRatio.value,
      password: groupPass.value,
      confirmation: groupConfirm.value,
    });
    if (!result.verified) error.value = t('move.review');
    await refreshHistory();
  } catch (e) {
    error.value = String(e);
  } finally {
    busy.value = false;
    groupConfirm.value = groupPass.value = '';
  }
}
const repairing = ref(false);
const totals=ref<{currency:string;status:string;count:number;amount:string}[]>([]);
const report = ref<{ kind: string; count: number; sha256: string }[]>([]);
async function verifyReceipt(receipt: string) {
  busy.value = true;
  error.value = '';
  report.value = []; totals.value=[];
  const params = query().toString();
  try {
    const data = await get<{ report: typeof report.value; totals:typeof totals.value }>(
      '/api/admin/migration/archive?verify=1&' + params + '&receipt=' + receipt,
    );
    if (params === query().toString()) { report.value = data.report; totals.value=data.totals; }
  } catch (e) {
    error.value = String(e);
  } finally {
    busy.value = false;
  }
}
type Receipt = {
  repairable?: boolean;
  receipt: string;
  kind: string;
  state: string;
  sourceId?: string;
  targetId?: string;
  updatedAt: string;
};
const entries = ref<Receipt[]>([]),
  selected = ref(''),
  archive = ref<File>(),
  channelPassword = ref(''),
  channelConfirm = ref('');
const historyOpen = ref(false);
function query() {
  return new URLSearchParams({ source: source.value, target: target.value });
}
watch([source, target], () => {
  report.value = []; totals.value=[];
  entries.value = [];
  selected.value = '';
  archive.value = undefined;
  historyOpen.value = false;
  channelPassword.value = '';
  channelConfirm.value = '';
});
async function refreshHistory() {
  const q = query().toString();
  const response = await get<{ entries: Receipt[] }>('/api/admin/migration/history?' + q);
  if (q === query().toString()) {
    entries.value = response.entries;
    historyOpen.value = true;
  }
}
async function manage(action: 'archive' | 'repair' | 'rollback' | 'history') {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    if (action !== 'history') {
      const data = action === 'archive' ? JSON.parse(await archive.value!.text()) : undefined;
      await post('/api/admin/migration/' + action, {
        source: source.value,
        target: target.value,
        password: password.value,
        confirmation: confirmation.value,
        ...(action === 'archive' ? { data } : { receipt: selected.value }),
      });
      selected.value = '';
      plan.value = undefined;
      results.value = undefined;
      archive.value = undefined;
    }
    await refreshHistory();
  } catch (e) {
    error.value = String(e);
  } finally {
    busy.value = false;
    password.value = '';
    confirmation.value = '';
  }
}
</script>
<template>
  <details class="rp-panel space-y-4 p-4 text-sm" data-testid="migration-wizard">
    <summary class="cursor-pointer font-semibold">{{ t('move.title') }} · New API ⇄ Sub2API</summary>
    <div class="flex flex-wrap items-end gap-3">
      <label class="min-w-0 flex-1"
        >1 · {{ t('move.source') }}
        <select
          v-model="source"
          :disabled="busy"
          class="mt-1 block w-full rounded border border-border bg-panel p-2"
        >
          <option value="">—</option>
          <option v-for="s in sites" :key="s.id" :value="s.slug">{{ s.slug }} · {{ s.engine }}</option>
        </select></label
      >
      <label class="min-w-0 flex-1"
        >2 · {{ t('move.target') }}
        <select
          v-model="target"
          :disabled="busy || !source"
          class="mt-1 block w-full rounded border border-border bg-panel p-2"
        >
          <option value="">—</option>
          <option v-for="s in targets" :key="s.id" :value="s.slug">{{ s.slug }} · {{ s.engine }}</option>
        </select></label
      >
      <Button :disabled="busy || !source || !target" @click="run()">{{ t('move.check') }}</Button>
    </div>
    <p v-if="!sites.length" class="text-muted">{{ t('move.empty') }}</p>
    <p v-if="error" class="text-red" role="alert">{{ error }}</p>
    <template v-if="plan">
      <div class="flex flex-wrap gap-3">
        <span v-for="(n, k) in plan.counts" :key="k" class="rounded bg-panel-2 px-3 py-2"
          >{{ t('move.' + k) }} · {{ n }}</span
        >
      </div>
      <p class="text-muted">{{ t('move.note') }}</p>
      <div class="max-h-60 overflow-auto">
        <table class="w-full text-left">
          <tbody>
            <tr v-for="row in plan.rows" :key="row.id" class="border-b border-border">
              <td class="py-2">#{{ row.id }}</td>
              <td>{{ row.username }}</td>
              <td>{{ row.balance ?? '—' }} USD</td>
              <td :class="row.status === 'ready' ? 'text-accent' : 'text-amber'">{{ t('move.' + row.status) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="plan.writable && plan.batch.length && !selected" class="flex flex-wrap items-center gap-2">
        <label
          >3 · <code>IMPORT {{ target }}</code
          ><input v-model="confirmation" class="ml-2 rounded border border-border bg-panel p-2" autocomplete="off"
        /></label>
        <input
          v-model="password"
          type="password"
          autocomplete="current-password"
          :placeholder="t('move.password')"
          class="rounded border border-border bg-panel p-2"
        />
        <Button :disabled="busy || !password || confirmation !== 'IMPORT ' + target" @click="run(true)"
          >{{ t('move.apply') }} · {{ plan.batch.length }}</Button
        >
      </div>
    </template>
    <div v-if="results" role="status">
      <p v-for="r in results" :key="r.id">#{{ r.id }} → {{ r.targetId ?? '—' }} · {{ t('move.' + r.status) }}</p>
    </div>
    <section v-if="source && target" class="space-y-3 border-t border-border pt-3">
      <div class="flex flex-wrap gap-2">
        <Button :disabled="busy" @click="manage('history')">{{ t('move.history') }}</Button>
        <Button
          v-if="plan?.writable"
          :disabled="busy"
          @click="
            selected = 'archive';
            password = '';
            confirmation = '';
          "
          >{{ t('move.archive') }}</Button
        >
      </div>
      <div v-if="historyOpen" class="max-h-60 space-y-2 overflow-auto">
        <p v-if="!entries.length">—</p>
        <div
          v-for="r in entries"
          :key="r.receipt"
          class="flex flex-wrap items-center gap-2 rounded bg-panel-2 p-2"
        >
          <code>{{ r.kind }} · {{ r.receipt.slice(0, 8) }}</code>
          <span v-if="r.sourceId">#{{ r.sourceId }} → #{{ r.targetId || '—' }}</span>
          <span>{{ t('move.' + (r.state === 'pending' || r.state === 'reverting' ? 'review' : r.state)) }}</span>
          <button
            v-if="r.kind === 'archive' && r.state === 'verified'"
            :disabled="busy"
            class="text-accent"
            @click="verifyReceipt(r.receipt)"
          >
            SHA-256 ✓
          </button>
          <a
            v-if="r.kind === 'archive' && r.state === 'verified'"
            :href="'/api/admin/migration/archive?' + query() + '&receipt=' + r.receipt"
            class="text-accent"
            >JSON ↓</a
          >
          <button
            v-if="r.repairable && r.state === 'verified'"
            class="text-accent"
            :disabled="busy"
            @click="
              repairing = true;
              selected = r.receipt;
              password = '';
              confirmation = '';
            "
          >
            {{ t('dr.repair') }}
          </button>
          <button
            v-if="!['group', 'plan'].includes(r.kind) && r.state === 'verified'"
            class="ml-auto text-amber"
            :disabled="busy"
            @click="
              repairing = false;
              selected = r.receipt;
              password = '';
              confirmation = '';
            "
          >
            {{ t('move.rollback') }}
          </button>
        </div>
      </div>
      <div v-if="report.length" role="status" class="rounded-lg bg-panel-2 p-3 text-xs">
        <div v-for="(group,i) in totals" :key="i" class="flex flex-wrap justify-between gap-2 py-2 font-semibold tabular-nums">
          <span>{{group.status}} × {{group.count}}</span><span>{{group.currency}} {{group.amount}}</span>
        </div>
        <div v-for="line in report" :key="line.kind" class="break-all">
          <b>{{ line.kind }} × {{ line.count }}</b> · <code>{{ line.sha256 }}</code>
        </div>
      </div>
      <div v-if="selected" class="space-y-2 rounded border border-border p-3">
        <template v-if="selected === 'archive'">
          <p>{{ t('move.archiveNote') }}</p>
          <code class="block break-all"
            >python3 deploy/convert.py {{ sites.find((s) => s.slug === source)?.engine }} export.json
            review.json</code
          >
          <input
            type="file"
            accept=".json"
            class="w-full"
            @change="archive = ($event.target as HTMLInputElement).files?.[0]"
          />
        </template>
        <p v-else class="text-amber">
          {{ t(repairing ? 'dr.repair' : 'move.undoNote') }} · {{ selected.slice(0, 8) }}
        </p>
        <label class="block"
          ><code>{{ selected === 'archive' ? 'ARCHIVE' : repairing ? 'REPAIR' : 'ROLLBACK' }} {{ target }}</code
          ><input autocomplete="off" class="ml-2 rounded border border-border bg-panel p-2" v-model="confirmation"
        /></label>
        <input
          v-model="password"
          type="password"
          autocomplete="current-password"
          :placeholder="t('move.password')"
          class="rounded border border-border bg-panel p-2"
        />
        <Button
          :disabled="
            busy ||
            !password ||
            confirmation !==
              (selected === 'archive' ? 'ARCHIVE ' : repairing ? 'REPAIR ' : 'ROLLBACK ') + target ||
            (selected === 'archive' && (!archive || archive.size > 8000000))
          "
          @click="manage(selected === 'archive' ? 'archive' : repairing ? 'repair' : 'rollback')"
          >{{ t(selected === 'archive' ? 'move.archive' : repairing ? 'dr.repair' : 'move.rollback') }}</Button
        >
        <button
          class="ml-2"
          @click="
            selected = '';
            password = '';
            confirmation = '';
          "
        >
          {{ t('common.cancel') }}
        </button>
      </div>
    </section>
    <details
      v-if="plan?.writable && props.sites.find((s) => s.slug === target)?.engine === 'sub2api'"
      class="rounded-xl border border-border p-3"
    >
      <summary>{{ t('dr.draft') }}</summary>
      <form class="mt-3 flex flex-wrap items-center gap-2" @submit.prevent="draft">
        <label
          >New API · {{ t('dr.plan') }} ID
          <input type="number" v-model.number="sourcePlan" required min="1" class="w-24 rounded bg-panel-2 p-2"
        /></label>
        <label
          >Sub2API · {{ t('dr.group') }} ID
          <input type="number" v-model.number="targetGroup" required min="1" class="w-24 rounded bg-panel-2 p-2"
        /></label>
        <label>DRAFT {{ target }} <input v-model="draftConfirm" required class="rounded bg-panel-2 p-2" /></label>
        <input
          v-model="draftPass"
          type="password"
          required
          autocomplete="current-password"
          :placeholder="t('move.password')"
          class="rounded bg-panel-2 p-2"
        />
        <Button type="submit" :disabled="busy || draftConfirm !== 'DRAFT ' + target">{{
          t('common.create')
        }}</Button>
      </form>
    </details>
    <details v-if="plan?.writable" class="rounded-xl border border-border p-3">
      <summary>{{ t('dr.group') }}</summary>
      <form class="mt-3 flex flex-wrap items-center gap-2" @submit.prevent="importGroup">
        <label
          >{{ t('dr.group') }}
          <input v-model.trim="groupName" required maxlength="64" class="rounded bg-panel-2 p-2"
        /></label>
        <label
          >×
          <input
            v-model.number="groupRatio"
            type="number"
            min="0.000001"
            step="any"
            required
            class="w-24 rounded bg-panel-2 p-2"
        /></label>
        <label>IMPORT {{ target }} <input v-model="groupConfirm" required class="rounded bg-panel-2 p-2" /></label>
        <input
          v-model="groupPass"
          type="password"
          required
          autocomplete="current-password"
          :placeholder="t('move.password')"
          class="rounded bg-panel-2 p-2"
        />
        <Button type="submit" :disabled="busy || groupConfirm !== 'IMPORT ' + target">{{
          t('common.create')
        }}</Button>
      </form>
    </details>
    <details v-if="source && target && plan" class="space-y-2">
      <summary class="cursor-pointer">{{ t('move.channel') }}</summary>
      <Button :disabled="busy" @click="transferChannel()">{{ t('move.check') }}</Button>
      <select v-if="channels.length" v-model="channel" :disabled="busy" class="max-w-full rounded bg-panel-2 p-2">
        <option v-for="c in channels" :key="c.id" :value="c">{{ c.name }} · {{ c.protocol }}</option>
      </select>
      <div v-if="channel && channels.length && plan?.writable" class="space-y-2">
        <p class="break-all">{{ channel.baseUrl }} → {{ target }}</p>
        <input
          class="w-full rounded bg-panel-2 p-2"
          v-model="address"
          :placeholder="channel.baseUrl || 'HTTPS URL'"
          :disabled="busy"
        />
        <input
          class="w-full rounded bg-panel-2 p-2"
          v-model="models"
          placeholder="model-a, model-b"
          :disabled="busy"
        />
        <input
          class="w-full rounded bg-panel-2 p-2"
          v-model="secret"
          type="password"
          autocomplete="new-password"
          placeholder="API Key"
          :disabled="busy"
        />
        <label
          >IMPORT {{ target }} <input v-model="channelConfirm" autocomplete="off" class="rounded bg-panel-2 p-2"
        /></label>
        <input
          v-model="channelPassword"
          type="password"
          autocomplete="current-password"
          :placeholder="t('move.password')"
          class="rounded bg-panel-2 p-2"
        />
        <Button
          :disabled="
            busy ||
            !channelPassword ||
            channelConfirm !== 'IMPORT ' + target ||
            !plan?.writable ||
            !models ||
            !secret ||
            !address ||
            address !== channel.baseUrl
          "
          @click="transferChannel(true)"
          >{{ t('common.create') }} · {{ target }}</Button
        >
      </div>
      <p v-if="routeResult" role="status">{{ routeResult }}</p>
    </details>
  </details>
</template>
