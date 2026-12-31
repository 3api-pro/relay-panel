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
    const { channel: written } = await post<{ channel: Route }>('/api/sites/' + target.value + '/channels', {
      name: c.name,
      protocol: c.protocol,
      baseUrl: address.value,
      apiKey: secret.value,
      models: models.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    });
    const verified = (await readChannels(target.value)).some(
      (x) => x.id === written.id && x.name === c.name && x.baseUrl === address.value,
    );
    routeResult.value = verified ? t('move.verified') + ' #' + written.id : t('move.review');
    channels.value = [];
    secret.value = '';
  } catch (e) {
    error.value = String(e);
  } finally {
    busy.value = false;
    secret.value = '';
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
      <div v-if="plan.writable && plan.batch.length" class="flex flex-wrap items-center gap-2">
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
        <Button
          :disabled="busy || !plan?.writable || !models || !secret || !address || address !== channel.baseUrl"
          @click="transferChannel(true)"
          >{{ t('common.create') }} · {{ target }}</Button
        >
      </div>
      <p v-if="routeResult" role="status">{{ routeResult }}</p>
    </details>
  </details>
</template>
