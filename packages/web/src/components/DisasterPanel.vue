<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { get, post } from '../api/client';
import { Card, Button } from './ui';
const { t, locale } = useI18n();
const restores = ref<{slot:number;state:string;attempt:number;consecutive:number;lastSuccess:string}[]>([]);
const vault = ref<{
  configured: boolean;
  backupId: number;
  tables: number;
  ms: number;
  completedAt: string;
  excluded: number;
  current: boolean;
}>();
const data = ref<{
  risk: string;
  ageHours: number | null;
  destinations: { provider: string; bucket: string; region: string }[];
  score: number;
  automatic: boolean;
  running: boolean;
  targets: string[];
  database?: { phase: string; current: string; backupId: number };
  last?: {
    at: number;
    id: number;
    ms: number;
    tables: number;
    changed: number;
    restored: boolean;
    copies: { provider: string; name?: string; verified: boolean; restored?: boolean; tables?: number }[];
  };
}>();
const busy = ref(false),
  error = ref('');
async function load(run = false) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const url = '/api/admin/operations/disaster';
    if (run) await post(url, { confirmation: 'DRILL' });
    data.value = await get(url);
    restores.value = await get<typeof restores.value>('/api/admin/operations/restores',{silent:true}).catch(()=>[]);
    vault.value = await get<NonNullable<typeof vault.value>>('/api/admin/operations/vault', {
      silent: true,
    }).catch(() => undefined);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}
const provider = ref('s3'),
  bucket = ref(''),
  region = ref(''),
  password = ref('');
let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  void load();
  timer = setInterval(() => {
    if (!document.hidden && !error.value) void load();
  }, 60000);
});
onUnmounted(() => clearInterval(timer));
async function save() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await post('/api/admin/operations/cloud', {
      target: { provider: provider.value, bucket: bucket.value, region: region.value },
      password: password.value,
    });
  } catch (e) {
    error.value = String(e);
    return;
  } finally {
    password.value = '';
    busy.value = false;
  }
  await load();
}
</script>
<template>
  <Card data-testid="disaster">
    <template #title>{{ t('move.center') }}</template>
    <div class="space-y-3 text-sm">
      <section v-if="restores.length" class="grid gap-2 sm:grid-cols-2" data-testid="restore-history">
        <article v-for="r in restores" :key="r.slot" class="rounded-xl border border-border p-3">
          <div class="flex flex-wrap justify-between gap-2">
            <strong>{{r.slot ? 'Sub2API #'+r.slot : 'Relay Panel'}}</strong>
            <span :role="['failed','stale'].includes(r.state)?'alert':'status'" :class="r.state==='ok'?'text-accent':'text-amber'">{{t('dr.'+r.state)}}</span>
          </div>
          <p class="text-xs text-muted">{{t('dr.streak')}} {{r.consecutive}} · {{r.attempt}}/3</p>
          <time v-if="r.lastSuccess" class="text-xs" :datetime="r.lastSuccess">{{new Date(r.lastSuccess).toLocaleString(locale)}}</time>
        </article>
      </section>
      <section v-if="vault?.configured" class="mb-3 rounded-xl border border-border bg-panel-2 p-4">
        <strong :class="vault.current ? 'text-accent' : 'text-amber'"
          >{{ t('dr.remoteCheck') }} · SSH · #{{ vault.backupId }} {{ vault.current ? '✓' : '⚠' }}</strong
        >
        <p>
          {{ new Date(vault.completedAt).toLocaleString(locale) }} · {{ t('dr.tables') }} {{ vault.tables }} ·
          {{ vault.ms / 1000 }} s
        </p>
        <p v-if="vault.excluded" class="text-amber">{{ t('dr.excluded') }} · {{ vault.excluded }}</p>
      </section>
      <div v-if="data" class="grid gap-4 md:grid-cols-3">
        <div>
          <p :class="data.risk === 'healthy' ? 'text-accent' : 'text-amber'">
            {{ t('move.' + data.risk) }} · {{ data.ageHours ?? '—' }} h
          </p>
          <strong class="text-2xl">{{ data.score }} / 100</strong>
          <p class="text-muted">{{ t('dr.score') }}</p>
          <p>{{ t('operations.automatic') }} · {{ data.automatic ? '✓' : '—' }} · RP_DRILL_INTERVAL_MS</p>
        </div>
        <div>
          <strong>{{ t('dr.restore') }}</strong>
          <p v-if="data.last">
            #{{ data.last.id }} · {{ data.last.restored ? '✓' : '✗' }} ·
            {{ new Date(data.last.at).toLocaleString(locale) }} · {{ data.last.ms }} ms
          </p>
          <p v-if="data.last">{{ t('dr.tables') }} {{ data.last.tables }} · Δ {{ data.last.changed }}</p>
          <p v-if="data.database" class="break-all">
            {{ t('dr.switch') }} · {{ data.database.phase }} {{ data.database.current }}
            <span v-if="data.database.backupId">#{{ data.database.backupId }}</span>
          </p>
        </div>
        <div class="min-w-0">
          <strong>{{ t('dr.offsite') }} · AES-256-GCM</strong>
          <p>{{ data.targets.join(' + ').toUpperCase() || t('operations.missing') }}</p>
          <div v-for="c in data.last?.copies" :key="c.provider" class="break-all">
            {{ c.provider }} {{ c.verified && c.restored ? '✓' : '✗' }} {{ c.tables ?? '—' }}
            {{ t('dr.tables') }} · {{ c.name }}
          </div>
        </div>
      </div>
      <div class="flex flex-wrap gap-2">
        <Button :disabled="busy || data?.running" @click="load(true)">{{ t('dr.drill') }}</Button><Button
          :disabled="busy"
          @click="load()"
          >{{ t('operations.refresh') }}</Button
        >
      </div>
      <details class="space-y-2">
        <summary class="cursor-pointer">{{ t('move.cloud') }} · S3 / OSS</summary>
        <p v-for="d in data?.destinations" :key="d.provider">
          {{ d.provider.toUpperCase() }} · {{ d.region }} · {{ d.bucket }}
        </p>
        <p class="text-muted">
          {{ t('move.keys') }} · RP_BACKUP_KEY ·
          {{
            provider === 's3'
              ? 'AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY'
              : 'OSS_ACCESS_KEY_ID / OSS_ACCESS_KEY_SECRET'
          }}
        </p>
        <div class="flex flex-wrap gap-2">
          <select v-model="provider" class="rounded bg-panel-2 p-2">
            <option value="s3">S3</option>
            <option value="oss">OSS</option>
          </select>
          <input class="min-w-0 rounded bg-panel-2 p-2" v-model.trim="bucket" :placeholder="t('move.bucket')" />
          <input
            class="min-w-0 rounded bg-panel-2 p-2"
            v-model.trim="region"
            :placeholder="provider === 's3' ? 'us-east-1' : 'oss-cn-hangzhou'"
          />
          <input
            class="min-w-0 rounded bg-panel-2 p-2"
            v-model="password"
            type="password"
            autocomplete="current-password"
            :placeholder="t('move.password')"
          />
          <Button :disabled="busy || !password || !region || !bucket" @click="save">{{ t('common.save') }}</Button>
        </div>
      </details>
      <p v-if="error" role="alert">{{ error }}</p>
    </div>
  </Card>
</template>
