<script setup lang="ts">
import { phrase } from '../phrases';
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { post } from '../api/client';
import type { BackupRunView } from '../api/types';
const source = ref('');
const props = defineProps<{ backup: BackupRunView }>();
const { locale, t } = useI18n();
const l = (zh: string, en: string) => phrase(locale.value, zh, en);
const confirmation = ref(''),
  busy = ref(false),
  error = ref('');
const result = ref<{
  name: string;
  managed: boolean;
  target: string;
  tables: number;
  differences: { table: string; live: string | null; copy: string | null }[];
}>();
async function restore() {
  if (busy.value || confirmation.value !== 'RESTORE ' + props.backup.id) return;
  busy.value = true;
  error.value = '';
  try {
    result.value = await post('/api/admin/operations/backups/' + props.backup.id + '/restore', {
      ...(source.value ? { source: source.value } : {}),
      confirmation: confirmation.value,
    });
  } catch (e) {
    error.value = e instanceof Error ? e.message : l('恢复失败', 'Recovery failed');
  } finally {
    busy.value = false;
    confirmation.value = '';
  }
}
const password = ref(''),
  sent = ref(false);
async function activate() {
  if (!result.value || busy.value) return;
  busy.value = true;
  try {
    await post('/api/admin/operations/switch', {
      name: result.value.name,
      password: password.value,
      confirmation: confirmation.value,
    });
    sent.value = true;
    error.value = '';
  } catch (e) {
    error.value = String(e);
  } finally {
    password.value = '';
    busy.value = false;
    confirmation.value = '';
  }
}
</script>
<template>
  <details class="space-y-3 rounded border border-border p-3 text-sm" data-testid="restore">
    <summary class="cursor-pointer font-semibold">
      {{ l('恢复到独立数据库', 'Restore to an isolated database') }}
    </summary>
    <p>
      {{
        l(
          '重新校验并创建独立副本。不会切换运行库。需保留原加密密钥，完成后由管理员管理副本。',
          'Reverify and create a separate copy. The live database stays active. Keep the original encryption key and manage the copy separately.',
        )
      }}
    </p>
    <p v-if="backup.excludedTables.length">{{ l('请使用完整备份', 'A complete backup is required') }}</p>
    <template v-else-if="!result">
      <label
        >{{ t('move.source') }}
        <select class="rounded border border-border bg-panel p-2" v-model="source" :disabled="busy">
          <option value="">{{ t('move.local') }}</option>
          <option value="s3">S3</option>
          <option value="oss">OSS</option>
        </select></label
      >
      <label class="block"
        >{{ l('输入确认文本', 'Type to confirm') }} <code>RESTORE {{ backup.id }}</code>
        <input
          v-model="confirmation"
          :disabled="busy"
          autocomplete="off"
          class="mt-2 w-full rounded border border-border bg-panel p-2"
      /></label>
      <button
        class="rounded bg-accent px-3 py-2 text-white disabled:opacity-40"
        :disabled="busy || confirmation !== 'RESTORE ' + backup.id"
        @click="restore"
      >
        {{ busy ? l('校验与恢复中', 'Checking and restoring') : l('创建恢复副本', 'Create recovery copy') }}
      </button>
      <p v-if="error" role="alert">{{ error }}</p></template
    >
    <template v-else>
      <p class="break-all">
        {{ l('已恢复并重新打开', 'Restored and reopened') }} · {{ backup.databaseKind }} · {{ result.target }}
      </p>
      <p>
        {{ l('已检查表数', 'Tables checked') }} {{ result.tables }} ·
        {{ l('与当前库行数不同', 'Row count differences') }} {{ result.differences.length }}
      </p>
      <table class="w-full break-all text-xs">
        <thead>
          <tr>
            <th>{{ l('表', 'Table') }}</th>
            <th>{{ l('当前', 'Live') }}</th>
            <th>{{ l('副本', 'Copy') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in result.differences" :key="row.table">
            <td>{{ row.table }}</td>
            <td>{{ row.live ?? '—' }}</td>
            <td>{{ row.copy ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
      <details v-if="result.managed" class="space-y-2">
        <summary>{{ t('dr.switch') }}</summary>
        <p class="text-amber">{{ t('dr.warning') }}</p>
        <p v-if="sent">{{ t('dr.switch') }} …</p>
        <template v-else>
          <input
            type="password"
            autocomplete="current-password"
            v-model="password"
            :placeholder="l('密码', 'Password')"
            class="w-full bg-panel-2 p-2"
          />
          <input v-model="confirmation" :placeholder="'SWITCH ' + backup.id" class="w-full bg-panel-2 p-2" />
          <button
            type="button"
            :disabled="busy || !password || confirmation !== 'SWITCH ' + backup.id"
            class="text-red-500 disabled:opacity-40"
            @click="activate"
          >
            {{ t('dr.switch') }}
          </button>
        </template>
      </details>
    </template>
  </details>
</template>
