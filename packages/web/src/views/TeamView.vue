<script setup lang="ts">
import TeamScope from './TeamScope.vue';
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { get, put, post, patch, del } from '../api/client';
import { session } from '../api/session';
import { selectWorkspace } from '../api/workspace';
import { Button, Card, Field, Input, Select } from '../components/ui';
const { t } = useI18n();
const workspaces = ref<{ ownerId: number; name: string; role: string }[]>([]);
type Scope = {sites:number[]; features:string[]};
const blank = (): Scope => ({ sites:[], features:[] });
const inviteScope = ref(blank());
const edits = ref<Record<number,Scope>>({});
type Governance = {
  sites:{id:number;slug:string}[];
  tickets:{id:string;actor:string;target:string;status:string;expires:number}[];
  history:{id:number;actor:string;action:string;createdAt:string;payload:Record<string,unknown>}[];
};
const gov = ref<Governance>({sites:[],tickets:[],history:[]});
async function historyPage(before?:number) {
  gov.value = await get<Governance>('/api/team/governance',{ query:{before} });
}
const members = ref<{ scope:Scope|null; id: number; email: string; role: string }[]>([]);
const invites = ref<{ id: number; email: string; role: string; expiresAt: string; usedAt: string | null; revokedAt: string | null }[]>([]);
const name = ref(''), email = ref(''), inviteLink = ref(''), token = ref(''), error = ref(''), busy = ref(false);
const role = ref<string | number | null>('reader');
const fragment = new URLSearchParams(location.hash.slice(1));
if (fragment.has('invite')) { token.value = fragment.get('invite') ?? ''; history.replaceState(history.state, '', location.pathname); }
async function load(): Promise<void> {
  try { const [w, team] = await Promise.all([get<{ workspaces: typeof workspaces.value }>('/api/team/workspaces'), get<{ organization: { name: string } | null; members: typeof members.value; invites: typeof invites.value }>('/api/team')]); workspaces.value = w.workspaces; name.value = team.organization?.name ?? ''; members.value = team.members; invites.value = team.invites;
    for (const m of team.members) edits.value[m.id] = m.scope ?? blank();
    await historyPage(); }
  catch (e) { error.value = String(e); }
}
onMounted(load);
function select(id: number): void {
  try {
    selectWorkspace(session.state.user?.email ?? '', id);
    location.assign('/');
  } catch { error.value = t('team.switchFailed'); }
}
async function run(action: () => Promise<unknown>): Promise<void> { busy.value = true; error.value = ''; try { await action(); await load(); } catch (e) { error.value = String(e); } finally { busy.value = false; } }
async function invite(): Promise<void> { await run(async () => { const result = await post<{ token: string }>('/api/team/invites', { email: email.value, role: role.value, scope:inviteScope.value }); inviteScope.value=blank(); inviteLink.value = `${location.origin}/team#invite=${result.token}`; }); }
</script>
<template><div class="rp-page space-y-5">
  <section class="rp-summary" data-testid="workspace-header">
    <div><h1 class="text-xl font-semibold">{{ t('team.title') }}</h1><p class="mt-2 max-w-xl text-sm text-muted">{{t('team.scope')}}</p></div>
    <div class="flex gap-5"><a class="rounded-xl bg-panel px-4 py-2 hover:text-accent focus-visible:ring-2" :href="'#team-'+m.key" v-for="m in [{key:'members',n:members.length},{key:'approvals',n:gov.tickets.filter(x=>x.status==='pending').length}]" :key="m.key"><span class="text-xs text-muted">{{t('team.'+m.key)}}</span><strong class="block text-2xl tabular-nums">{{m.n}}</strong></a></div>
  </section><p v-if="error" role="alert" class="text-sm text-red">{{ error }}</p>
  <Card><template #title>{{ t('team.workspaces') }}</template><p class="mb-3 text-sm text-muted">{{ t('team.tabScope') }}</p><div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"><Button v-for="w in workspaces" :key="w.ownerId" :class="session.state.workspaceName===w.name?'border-accent text-accent':''" variant="outline" @click="select(w.ownerId)">{{ w.name }} · {{ t(`team.${w.role}`) }}</Button></div></Card>
  <Card id="team-approvals" class="scroll-mt-24" data-testid="team-approvals"><template #title>{{ t('team.approvals') }}</template>
    <p class="mb-2 text-sm text-muted">{{ t('team.review') }}</p>
    <Button variant="outline" @click="historyPage()">{{ t('team.refresh') }}</Button>
    <span v-if="!gov.tickets.length" class="ml-3 text-sm text-muted">{{ t('team.empty') }}</span>
    <div v-for="item in gov.tickets" :key="item.id" class="space-y-2 break-all border-b border-border py-3 text-sm">
      <p>{{ item.actor }} · {{ t('team.'+(item.status==='used'?'usedTicket':item.status)) }} · {{ new Date(item.expires).toLocaleString() }}</p>
      <code>{{ item.target }}</code>
      <div v-if="item.status==='pending'" class="flex gap-2">
        <Button v-for="decision in ['approve','reject']" :key="decision" :loading="busy" variant="outline" @click="run(() => post('/api/team/approvals/'+item.id,{approve:decision==='approve'}))">{{ t('team.'+decision) }}</Button>
      </div>
    </div>
  </Card>
  <Card><template #title>{{ t('team.join') }}</template><form class="flex flex-wrap gap-3" @submit.prevent="run(async () => { await post('/api/team/accept', { token }); token = ''; })"><Input v-model="token" :placeholder="t('team.token')" required class="min-w-0 flex-1" /><Button type="submit" :loading="busy">{{ t('team.accept') }}</Button></form></Card>
  <Card><template #title>{{ t('team.ownTeam') }}</template><form class="flex flex-wrap gap-3" @submit.prevent="run(() => put('/api/team', { name }))"><Input v-model="name" :placeholder="t('team.name')" maxlength="64" required /><Button type="submit" :loading="busy">{{ t('ops.save') }}</Button></form></Card>
  <Card><template #title>{{ t('team.invite') }}</template><form class="grid gap-3 sm:grid-cols-2" @submit.prevent="invite"><Field :label="t('security.email')"><Input v-model="email" type="email" required /></Field><Field :label="t('team.role')"><Select v-model="role" :options="['reader','editor'].map(r => ({ value: r, label: t(`team.${r}`) }))" /></Field><TeamScope v-model="inviteScope" :sites="gov.sites" class="sm:col-span-2" /><Button type="submit" :loading="busy" :disabled="!name">{{ t('team.createInvite') }}</Button></form><p v-if="inviteLink" class="mt-3 break-all rounded bg-panel-2 p-3 text-xs">{{ t('team.copyInvite') }}<br />{{ inviteLink }}</p></Card>
  <Card id="team-members" class="scroll-mt-24"><template #title>{{ t('team.members') }}</template><div v-for="m in members" :key="m.id" class="flex flex-wrap items-center justify-between gap-2 border-b border-border py-3 text-sm"><span>{{ m.email }} · {{ t(`team.${m.role}`) }}</span><div class="flex gap-2"><Button variant="ghost" @click="run(() => patch(`/api/team/members/${m.id}`, { role: m.role === 'reader' ? 'editor' : 'reader' }))">{{ t('team.changeRole') }}</Button><Button variant="outline" @click="run(() => patch(`/api/team/members/${m.id}`, { role: 'remove' }))">{{ t('team.remove') }}</Button></div>
    <details class="w-full"><summary class="cursor-pointer">{{ t('team.access') }} · {{ m.scope ? m.scope.sites.length : '∞' }}</summary>
      <TeamScope v-model="edits[m.id]!" :sites="gov.sites" />
      <Button :loading="busy" @click="run(() => put('/api/team/members/'+m.id+'/scope', edits[m.id]))">{{ t('ops.save') }}</Button>
    </details></div></Card>
  <Card><template #title>{{ t('team.invites') }}</template><div v-for="i in invites" :key="i.id" class="flex flex-wrap items-center justify-between gap-3 border-b border-border py-3 text-sm"><span>{{ i.email }} · {{ t(`team.${i.role}`) }} · {{ i.expiresAt }} UTC</span><span v-if="i.usedAt">{{ t('team.used') }}</span><span v-else-if="i.revokedAt">{{ t('team.revoked') }}</span><Button v-else variant="outline" @click="run(() => del(`/api/team/invites/${i.id}`))">{{ t('team.revoke') }}</Button></div></Card>
  <Card data-testid="team-history"><template #title>{{ t('team.history') }}</template>
    <p v-if="!gov.history.length" class="text-sm text-muted">{{ t('team.empty') }}</p>
    <details v-for="row in gov.history" :key="row.id" class="break-all border-b border-border py-2 text-sm">
      <summary class="cursor-pointer">{{ row.createdAt }} UTC · {{ row.actor }} · {{ row.payload.method }} {{ row.payload.route || row.action }} {{ row.payload.slug }} {{ row.payload.status }}</summary>
      <pre class="whitespace-pre-wrap text-xs">{{ JSON.stringify(row.payload,null,2) }}</pre>
    </details>
    <Button v-if="gov.history.length===50" variant="outline" @click="historyPage(gov.history[49]?.id)">{{ t('team.next') }}</Button>
  </Card>
</div></template>
