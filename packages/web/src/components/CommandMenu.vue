<script setup lang="ts">
import {phrase} from "../phrases";
import { computed, ref, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { useRouter } from 'vue-router';
import { Search, X } from 'lucide-vue-next';
import { useI18n } from 'vue-i18n';
import { get } from '../api/client';
import { session } from '../api/session';
import type { NavigationItem } from '../navigation';
import type { SitesResponse } from '../api/types';
import { useTheme } from '../composables/useTheme';
const props = defineProps<{ items: NavigationItem[] }>();
const { locale, t } = useI18n(),
  l = (a: string, b: string) => (phrase(locale.value,a,b));
const router = useRouter(),
  theme = useTheme();
const dialog = ref<HTMLDialogElement>(),
  input = ref<HTMLInputElement>(),
  query = ref(''),
  index = ref(0),
  sites = ref<SitesResponse['sites']>([]),
  failed = ref(false);
let pending: AbortController | undefined;
const catalog = computed(() => {
  const links = props.items.map((i) => ({ name: t('nav.' + i.key), target: i.to, hint: i.to }));
  const shortcuts = [
    { name: l('切换明暗主题', 'Toggle theme'), target: 'theme', hint: l('快捷操作', 'Action') },
    { name: l('跟随系统主题', 'System theme'), target: 'system', hint: l('快捷操作', 'Action') },
  ];
  if (session.canWrite.value)
    shortcuts.unshift({
      name: t('security.connect'),
      target: '/sites?adopt=1',
      hint: l('接入已有站点', 'Connect site'),
    });
  return [
    ...shortcuts,
    ...links,
    ...sites.value.map((s) => ({
      name: s.label || s.slug,
      target: '/sites/' + encodeURIComponent(s.slug),
      hint: s.slug + ' · ' + s.engine,
    })),
  ].map((r) => ({ ...r, search: (r.name + ' ' + r.hint + ' ' + r.target).toLowerCase() }));
});
const matches = computed(() => {
  const q = query.value.trim().toLowerCase();
  return catalog.value.filter((r) => r.search.includes(q)).slice(0, 60);
});
watch(query, () => (index.value = 0));
async function show() {
  if (dialog.value?.open) return;
  query.value = '';
  index.value = 0;
  sites.value = [];
  failed.value = false;
  dialog.value?.showModal();
  input.value?.focus();
  pending = new AbortController();
  const signal = pending.signal;
  try {
    const r = await get<SitesResponse>('/api/sites', { silent: true, signal });
    if (!signal.aborted) sites.value = r.sites.filter((s) => s.status !== 'destroyed');
  } catch {
    if (!signal.aborted) failed.value = true;
  }
}
function go(i: number) {
  const target = matches.value[i]?.target;
  if (!target) return;
  dialog.value?.close();
  if (target === 'theme') theme.toggleTheme();
  else if (target === 'system') theme.setTheme('system');
  else void router.push(target);
}
function key(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && !e.isComposing) {
    if (document.querySelector('dialog[open],[role="dialog"][aria-modal="true"]')) return;
    e.preventDefault();
    void show();
  }
}
async function move(n: number) {
  if (!matches.value.length) return;
  index.value = (index.value + n + matches.value.length) % matches.value.length;
  await nextTick();
  document.getElementById('command-' + index.value)?.scrollIntoView({ block: 'nearest' });
}
onMounted(() => window.addEventListener('keydown', key));
onBeforeUnmount(() => {
  pending?.abort();
  window.removeEventListener('keydown', key);
});
</script>
<template>
  <button
    class="flex min-h-9 items-center gap-2 rounded-lg border border-border px-2 text-xs text-muted hover:bg-panel-2"
    data-testid="command"
    :aria-label="l('全局搜索', 'Global search')"
    @click="show"
  >
    <Search :size="16" /><span class="hidden md:inline">{{ l('搜索', 'Search') }} · ⌘/Ctrl K</span>
  </button>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="commands"
      :aria-label="l('全局搜索', 'Global search')"
      @close="pending?.abort()"
      @click.self="dialog?.close()"
    >
      <div class="flex items-center gap-3 border-b border-border p-3">
        <Search :size="18" /><input
          ref="input"
          v-model="query"
          type="search"
          class="min-w-0 flex-1 bg-transparent text-base outline-none"
          :placeholder="l('搜索站点、页面和快捷操作', 'Find sites, pages and actions')"
          :aria-label="l('搜索内容', 'Search query')"
          @keydown.esc.prevent="dialog?.close()"
          @keydown.down.prevent="move(1)"
          @keydown.up.prevent="move(-1)"
          @keydown.enter.prevent="!$event.isComposing && go(index)"
        /><button class="p-2" :aria-label="l('关闭', 'Close')" @click="dialog?.close()"><X :size="16" /></button>
      </div>
      <div class="max-h-[55dvh] overflow-auto p-2">
        <p v-if="failed" class="p-2 text-sm text-amber">
          {{ l('站点暂不可用，可继续搜索页面', 'Sites unavailable. Page search is still available.') }}
        </p>
        <button
          v-for="(r, i) in matches"
          :key="r.target"
          :id="'command-' + i"
          class="flex w-full items-center justify-between gap-3 rounded-lg p-3 text-left text-sm hover:bg-panel-2"
          :class="i === index ? 'bg-accent/15 text-accent' : ''"
          @click="go(i)"
        >
          <span class="truncate">{{ r.name }}</span
          ><small class="max-w-[48%] truncate text-muted">{{ r.hint }}</small>
        </button>
        <p v-if="!matches.length" class="p-4">{{ l('没有匹配项', 'No results') }}</p>
      </div>
    </dialog>
  </Teleport>
</template>
<style scoped>
.commands {
  margin: 10dvh auto 0;
  width: min(560px, 94vw);
  border: 1px solid var(--glass-border);
  border-radius: 18px;
  background: var(--color-panel);
  color: var(--color-text);
  box-shadow: 0 22px 80px #0004;
}
.commands::backdrop {
  background: #05091480;
  backdrop-filter: blur(4px);
}
</style>
