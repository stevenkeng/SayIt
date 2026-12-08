<script setup lang="ts">
// Fork：清單外的模型 ID（OpenRouter slug、Deepgram 模型名）。存成「前綴 + ID」交給上層。
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const props = defineProps<{
  inputId: string;
  prefix: string;
  placeholder: string;
}>();

const emit = defineEmits<{
  use: [modelId: string];
}>();

const { t } = useI18n();
const modelInput = ref("");
const errorMessage = ref("");

function handleUse() {
  const name = modelInput.value.trim();
  if (name === "") {
    errorMessage.value = t("settings.fork.modelIdEmpty");
    return;
  }
  errorMessage.value = "";
  const withoutPrefix = name.startsWith(props.prefix) ? name.slice(props.prefix.length) : name;
  emit("use", `${props.prefix}${withoutPrefix}`);
  modelInput.value = "";
}
</script>

<template>
  <div class="space-y-2">
    <Label :for="inputId">{{ t("settings.fork.customModelLabel") }}</Label>
    <div class="flex gap-2">
      <Input
        :id="inputId"
        v-model="modelInput"
        :placeholder="placeholder"
        autocomplete="off"
        spellcheck="false"
        class="flex-1 font-mono text-xs"
        @keydown.enter="handleUse"
      />
      <Button size="sm" variant="outline" :disabled="!modelInput.trim()" @click="handleUse">
        {{ t("settings.fork.useModel") }}
      </Button>
    </div>
    <p v-if="errorMessage" role="alert" class="text-sm text-destructive">{{ errorMessage }}</p>
    <p class="text-xs text-muted-foreground">{{ t("settings.fork.customModelHint") }}</p>
  </div>
</template>
