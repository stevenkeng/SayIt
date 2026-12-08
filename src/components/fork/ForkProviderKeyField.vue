<script setup lang="ts">
// Fork：OpenRouter／Deepgram 金鑰欄位（與上游 OpenAI／Anthropic 欄位同樣的顯示與刪除方式）
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useSettingsStore } from "@/stores/useSettingsStore";
import { extractErrorMessage } from "@/lib/errorUtils";

const props = defineProps<{
  provider: "openrouter" | "deepgram";
  displayName: string;
  placeholder: string;
  consoleUrl: string;
  note?: string;
  /** 同一頁出現兩次同一服務時用不同 id；預設 `<provider>-api-key`（設定頁健康檢查的錨點） */
  inputId?: string;
}>();

const { t } = useI18n();
const settingsStore = useSettingsStore();
const keyInput = ref("");
const isKeyVisible = ref(false);
const feedback = ref("");
const inputId = computed(() => props.inputId ?? `${props.provider}-api-key`);
const savedKey = computed(() =>
  props.provider === "openrouter" ? settingsStore.openrouterApiKey : settingsStore.deepgramApiKey,
);
const hasReadError = computed(() => Boolean(settingsStore.keychainReadErrors[props.provider]));

async function handleSave() {
  try {
    await settingsStore.saveProviderApiKey(props.provider, keyInput.value);
    keyInput.value = "";
    feedback.value = "";
  } catch (err) {
    feedback.value = extractErrorMessage(err);
  }
}

async function handleDelete() {
  try {
    await settingsStore.deleteProviderApiKey(props.provider);
    isKeyVisible.value = false;
    feedback.value = "";
  } catch (err) {
    feedback.value = extractErrorMessage(err);
  }
}
</script>

<template>
  <div class="space-y-2">
    <Label :for="inputId">{{ t("settings.fork.keyTitle", { provider: displayName }) }}</Label>
    <div v-if="savedKey" class="flex items-center gap-2">
      <Input
        :id="inputId"
        :model-value="isKeyVisible ? savedKey : '••••••••••'"
        readonly
        class="flex-1 font-mono text-xs"
      />
      <Button variant="ghost" size="sm" @click="isKeyVisible = !isKeyVisible">
        {{ isKeyVisible ? t("settings.apiKey.hide") : t("settings.apiKey.show") }}
      </Button>
      <Button variant="ghost" size="sm" class="text-destructive" @click="handleDelete">
        {{ t("settings.apiKey.delete") }}
      </Button>
    </div>
    <div v-else class="flex gap-2">
      <Input
        :id="inputId"
        v-model="keyInput"
        type="password"
        :placeholder="placeholder"
        autocomplete="off"
        class="flex-1 font-mono text-xs"
      />
      <Button size="sm" :disabled="!keyInput.trim()" @click="handleSave">
        {{ t("common.save") }}
      </Button>
    </div>
    <p v-if="hasReadError" role="alert" class="text-sm text-destructive">
      {{ t("errors.keychainReadFailed") }}
    </p>
    <p v-if="feedback" role="alert" class="text-sm text-destructive">{{ feedback }}</p>
    <p class="text-xs text-muted-foreground">
      {{ t("settings.fork.keyNote") }}
      <template v-if="note">{{ note }}</template>
      ·
      <a :href="consoleUrl" target="_blank" rel="noopener noreferrer" class="underline">{{ t("settings.fork.getKey") }}</a>
    </p>
  </div>
</template>
