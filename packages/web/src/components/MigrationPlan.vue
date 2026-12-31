<script setup lang="ts">
import { phrase } from '../phrases';
import { ref, computed } from 'vue';
import { useI18n } from 'vue-i18n';
const { locale, t } = useI18n();
const l = (zh: string, en: string) => phrase(locale.value, zh, en);
const engine = ref('newapi'),
  source = ref('source'),
  target = ref('copy'),
  digest = ref('');
const valid = computed(
  () =>
    [source.value, target.value].every((x) => /^[a-z0-9][a-z0-9-]{0,50}$/.test(x)) &&
    source.value !== target.value,
);
const commands = computed(() => {
  const checksum = /^[a-f0-9]{64}$/.test(digest.value) ? digest.value : '"$SHA256"';
  return ['preflight', 'export', 'restore', 'verify'].map((step, i) => {
    const slug = i < 2 ? source.value : target.value;
    return (
      'python3 deploy/migrate.py ' +
      step +
      ' ' +
      engine.value +
      ' rp-' +
      slug +
      ' /srv/relay-panel/sites/' +
      slug +
      ' /srv/private/' +
      source.value +
      (i < 2 ? '' : ' --sha256 ' + checksum)
    );
  });
});
</script>
<template>
  <details class="rp-panel space-y-3 p-4 text-sm" data-testid="migration-plan">
    <summary class="cursor-pointer font-semibold">
      {{ l('全量业务数据迁移', 'Full business data migration') }}
    </summary>
    <p>
      {{
        l(
          '仅用于本机托管的同版本 Compose 站点。先停止源站全部容器，保留源站供回滚。需要 Docker 和 Python 3.12。外接数据库不在迁移范围内。',
          'For matching managed Compose versions only. Stop all source containers first. Keep the original for rollback. Requires Docker and Python 3.12. External databases are excluded.',
        )
      }}
    </p>
    <div class="flex flex-wrap gap-3">
      <select v-model="engine" class="rounded bg-panel p-2">
        <option value="newapi">New API · SQLite</option>
        <option value="sub2api">Sub2API · PostgreSQL 18 + Redis</option>
      </select>
      <label>{{ l('源站', 'Source') }} <input v-model="source" class="w-32 rounded bg-panel p-2" /></label>
      <label>{{ l('新目标', 'New target') }} <input v-model="target" class="w-32 rounded bg-panel p-2" /></label>
      <label>SHA256 <input v-model.trim="digest" placeholder="64 hex" class="w-36 rounded bg-panel p-2" /></label>
    </div>
    <p class="text-amber">
      {{
        l(
          '迁移包包含数据库和密钥。只在受信任的主机上执行，替换示例路径并安全传输。校验成功后检查端口再启动目标。',
          'The private package includes credentials. Adjust paths, run only on trusted hosts and transfer securely. Check ports before starting the verified target.',
        )
      }}
    </p>
    <ol v-if="valid" class="space-y-2">
      <li v-for="(command, i) in commands" :key="i">
        {{
          [
            l('预检', 'Preflight'),
            l('导出并记录摘要', 'Export and record digest'),
            l('恢复到新卷', 'Restore into new volumes'),
            l('逐文件比对', 'Compare every file'),
          ][i]
        }}
        <code class="mt-1 block break-all rounded bg-panel-2 p-2">{{ command }}</code>
      </li>
    </ol>
    <p v-else role="alert">{{ l('请使用不同的合法站点标识', 'Choose distinct valid slugs') }}</p>
    <div v-if="valid" class="space-y-2 break-all">
      <strong>{{ t('dr.remote') }}</strong>
      <pre class="whitespace-pre-wrap rounded bg-panel-2 p-2"
        >{{ commands[1]?.replace(' export ', ' warm ') }}-seed
python3 deploy/sync.py /srv/private/{{ source }}-seed HOST {{ target }} "$SEED_SHA256"
↓ {{ l('导出并记录摘要', 'Export and record digest') }}
{{ commands[1] }}
python3 deploy/sync.py /srv/private/{{ source }} HOST {{ target }} "$SHA256"
→ ~/.relay-transfers/{{ target }}</pre>
      <strong>{{ t('dr.convert') }}</strong>
      <pre class="whitespace-pre-wrap rounded bg-panel-2 p-2">
python3 deploy/convert.py {{ engine }} /srv/private/export.json /srv/private/review.json</pre>
    </div>
  </details>
</template>
