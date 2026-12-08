<script setup lang="ts">
// Fork：語音轉文字服務的選擇（Groq／OpenRouter／Deepgram）與該服務的金鑰欄位。
// Groq 的金鑰欄位仍是上游 SettingsView 的原區塊。
import { useI18n } from "vue-i18n";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useSettingsStore } from "@/stores/useSettingsStore";
import { extractErrorMessage } from "@/lib/errorUtils";
import type { SttProviderId } from "@/lib/modelRegistry";
import ForkProviderKeyField from "./ForkProviderKeyField.vue";

const emit = defineEmits<{
  feedback: [type: "success" | "error", message: string];
}>();

const STT_PROVIDER_OPTIONS: { id: SttProviderId; displayName: string }[] = [
  { id: "groq", displayName: "Groq" },
  { id: "openrouter", displayName: "OpenRouter" },
  { id: "deepgram", displayName: "Deepgram" },
];

const { t } = useI18n();
const settingsStore = useSettingsStore();

function isSttProviderId(value: unknown): value is SttProviderId {
  return STT_PROVIDER_OPTIONS.some((option) => option.id === value);
}

async function handleProviderChange(value: unknown) {
  if (!isSttProviderId(value)) return;
  try {
    await settingsStore.saveSttProvider(value);
    emit("feedback", "success", t("settings.model.whisperUpdated"));
  } catch (err) {
    emit("feedback", "error", extractErrorMessage(err));
  }
}
</script>

<template>
  <div class="space-y-3">
    <Label>{{ t("settings.fork.sttProviderLabel") }}</Label>
    <p class="text-xs text-muted-foreground">{{ t("settings.fork.sttProviderDescription") }}</p>
    <RadioGroup
      :model-value="settingsStore.selectedSttProviderId"
      class="grid grid-cols-3 gap-2"
      @update:model-value="handleProviderChange"
    >
      <Label
        v-for="provider in STT_PROVIDER_OPTIONS"
        :key="provider.id"
        :for="`stt-provider-${provider.id}`"
        class="flex cursor-pointer items-center gap-2.5 rounded-md border border-border p-3 transition-colors"
        :class="settingsStore.selectedSttProviderId === provider.id ? 'border-primary bg-primary/5' : 'hover:bg-muted/50'"
      >
        <RadioGroupItem :id="`stt-provider-${provider.id}`" :value="provider.id" class="!size-0 !border-0 !shadow-none overflow-hidden" />
        <span class="text-sm font-medium">{{ provider.displayName }}</span>
      </Label>
    </RadioGroup>
  </div>

  <ForkProviderKeyField
    v-if="settingsStore.selectedSttProviderId === 'openrouter'"
    key="stt-openrouter"
    provider="openrouter"
    display-name="OpenRouter"
    placeholder="sk-or-..."
    console-url="https://openrouter.ai/settings/keys"
    :note="t('settings.fork.openrouterKeyShared')"
  />
  <ForkProviderKeyField
    v-else-if="settingsStore.selectedSttProviderId === 'deepgram'"
    key="stt-deepgram"
    provider="deepgram"
    display-name="Deepgram"
    placeholder="..."
    console-url="https://console.deepgram.com/"
  />
</template>
