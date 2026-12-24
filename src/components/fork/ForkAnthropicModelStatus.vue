<script setup lang="ts">
// Fork：Anthropic 模型清單的更新時間、重新整理，以及使用中模型的停用提醒
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { RefreshCw } from "lucide-vue-next";
import { Button } from "@/components/ui/button";
import { extractErrorMessage } from "@/lib/errorUtils";
import { useSettingsStore } from "@/stores/useSettingsStore";

const settingsStore = useSettingsStore();
const { t, locale } = useI18n();
const errorMessage = ref("");

const statusText = computed(() => {
  const fetchedAt = settingsStore.anthropicModelsFetchedAt;
  if (fetchedAt === null) return t("settings.fork.anthropicModels.builtin");
  const time = new Intl.DateTimeFormat(locale.value, { dateStyle: "medium", timeStyle: "short" }).format(fetchedAt);
  return t("settings.fork.anthropicModels.updatedAt", { time });
});

const noticeText = computed(() => {
  const notice = settingsStore.anthropicModelNotice;
  if (!notice) return "";
  if (notice.kind === "retired") return t("settings.fork.anthropicModels.retired");
  if (!notice.retiresAt) return t("settings.fork.anthropicModels.deprecated");
  const date = new Intl.DateTimeFormat(locale.value, { dateStyle: "medium" }).format(new Date(notice.retiresAt));
  return t("settings.fork.anthropicModels.deprecatedOn", { date });
});

async function refresh(isForced: boolean) {
  errorMessage.value = "";
  try {
    await settingsStore.refreshAnthropicModels(isForced);
  } catch (err) {
    errorMessage.value = t("settings.fork.anthropicModels.failed", { reason: extractErrorMessage(err) });
  }
}

onMounted(() => refresh(false));
</script>

<template>
  <div class="space-y-1">
    <div class="flex items-center justify-between gap-2">
      <p class="text-xs text-muted-foreground">{{ statusText }}</p>
      <Button
        size="sm"
        variant="outline"
        class="shrink-0"
        :disabled="settingsStore.isRefreshingAnthropicModels"
        @click="refresh(true)"
      >
        <RefreshCw :class="{ 'animate-spin': settingsStore.isRefreshingAnthropicModels }" />
        {{ t("settings.fork.anthropicModels.refresh") }}
      </Button>
    </div>
    <p v-if="noticeText" class="text-xs text-destructive">{{ noticeText }}</p>
    <p v-if="errorMessage" role="alert" class="text-xs text-destructive">{{ errorMessage }}</p>
  </div>
</template>
