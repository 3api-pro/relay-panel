<script setup lang="ts">
import { useI18n } from 'vue-i18n';
const { t } = useI18n();
defineProps<{ sites: {id:number; slug:string}[] }>();
const model = defineModel<{sites:number[]; features:string[]}>({required:true});
</script>
<template>
  <fieldset class="space-y-2 rounded border border-border p-3 text-sm">
    <legend>{{ t('team.access') }}</legend>
    <p class="text-xs text-muted">{{ t('team.limit') }}</p>
    <div class="flex flex-wrap gap-3">
      <label v-for="s in sites" :key="s.id"><input v-model="model.sites" type="checkbox" :value="s.id"> {{ s.slug }}</label>
    </div>
    <div class="flex flex-wrap gap-3 border-t border-border pt-2">
      <label v-for="f in ['channels','users','domains','branding','usage','audit','lifecycle','settings']" :key="f">
        <input v-model="model.features" type="checkbox" :value="f"> {{ t('team.features.' + f) }}
      </label>
    </div>
  </fieldset>
</template>
