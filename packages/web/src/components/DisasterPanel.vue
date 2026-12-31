<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { get, post } from '../api/client';
import { Card, Button } from './ui';
const { t, locale } = useI18n();
const data = ref<{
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
    copies: { provider: string; name?: string; verified: boolean }[];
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
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}
onMounted(() => load());
</script>
<template>
  <Card data-testid="disaster">
    <template #title>{{ t('dr.drill') }}</template>
    <div class="space-y-3 text-sm">
      <div v-if="data" class="grid gap-4 md:grid-cols-3">
        <div>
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
            {{ c.provider }} {{ c.verified ? '✓' : '✗' }} {{ c.name }}
          </div>
        </div>
      </div>
      <div class="flex flex-wrap gap-2">
        <Button :disabled="busy || data?.running" @click="load(true)">{{ t('dr.drill') }}</Button
        ><Button :disabled="busy" @click="load()">{{ t('operations.refresh') }}</Button>
      </div>
      <p v-if="error" role="alert">{{ error }}</p>
    </div>
  </Card>
</template>
