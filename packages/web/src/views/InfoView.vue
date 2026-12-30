<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';

const route = useRoute();
const { locale } = useI18n();
const zh = computed(() => locale.value === 'zh');
const privacy = computed(() => route.path === '/privacy');
const official = location.hostname === 'panel.3api.pro';
</script>

<template>
  <main class="mx-auto max-w-2xl space-y-6 px-6 py-16 leading-7">
    <RouterLink to="/" class="font-semibold text-accent">3API.PRO</RouterLink>
    <template v-if="privacy">
      <h1 class="text-2xl font-semibold">{{ zh ? '数据与隐私' : 'Data and privacy' }}</h1>
      <p>{{ zh ? '注册使用邮箱和可选显示名。登录会设置会话 Cookie。接入站点后，面板使用你授权的管理凭据获取站点数据。请按需授予权限，勿在公开演示中填写真实信息。' : 'Registration uses an email and optional display name. Sign-in sets a session cookie. The panel uses the admin credentials you authorize to retrieve connected site data. Limit permissions and never enter real information in the public demo.' }}</p>
      <p>{{ zh ? '浏览器会保存语言和主题偏好。付费套餐选择在登录后清除，超过 24 小时不再使用。入口统计只提交预定义的操作名称，不包含邮箱、邀请码或站点密钥。浏览器开启 Do Not Track 时不发送这些前端事件。' : 'Your browser stores language and theme preferences. Paid plan selections are cleared after sign-in and ignored after 24 hours. Entry event reports contain only predefined event names, without email, invitation codes or site keys. Browser Do Not Track disables these client events.' }}</p>
      <p>{{ zh ? '登录、注册与管理操作可能产生安全和审计记录。自部署实例的数据保留和访问由实例管理员管理。' : 'Sign-in, registration and administrative operations can generate security and audit records. Self-hosted operators manage access and retention for their own instance.' }}</p>
    </template>
    <template v-else>
      <h1 class="text-2xl font-semibold">{{ zh ? '服务与订阅说明' : 'Service and billing' }}</h1>
      <p>{{ zh ? '托管套餐提供管理面板和站点配额。服务器、上游 API 用量、引擎升级与数据备份由站长负责。自部署用户自行维护面板。' : 'Hosted plans provide panel access and site quotas. You manage servers, upstream API usage, engine upgrades and backups. Self-hosted users also maintain the panel.' }}</p>
      <p>{{ zh ? '选择套餐不会扣款。一个计费月为 30 天。付款前请核对报价、期限和站点配额。升级按剩余时间补差价，降级于当前周期结束后生效。退款需要人工审核。' : 'Choosing a plan does not charge you. Each billing month is 30 days. Review the quote, duration and site quota before payment. Upgrades are prorated, downgrades take effect at expiry, and refunds require review.' }}</p>
    </template>
    <a v-if="official" href="mailto:support@3api.pro" class="block text-accent underline">support@3api.pro</a>
    <p v-else>{{ zh ? '如有问题，请联系当前实例管理员。' : 'Contact your instance administrator for assistance.' }}</p>
  </main>
</template>
