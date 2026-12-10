<script setup lang="ts">
// Fork：歷史紀錄「比較模型」對話框。第一步選模型，第二步看結果（ForkSttCompareResults）。
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { X } from "lucide-vue-next";
import type { TranscriptionRecord } from "../../types/transcription";
import { useForkSttCompareStore } from "../../stores/useForkSttCompareStore";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import ForkSttCompareResults from "./ForkSttCompareResults.vue";

const props = defineProps<{
  open: boolean;
  recordList: TranscriptionRecord[];
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
}>();

const { t } = useI18n();
const store = useForkSttCompareStore();

const step = ref<"pick" | "results">("pick");
const chosenModelIdList = ref<string[]>([]);
const hideNames = ref(true);
const customInput = ref("");
const customError = ref("");

const prepared = computed(() => store.prepareClips(props.recordList));
const skippedCount = computed(() => prepared.value.skip.noAudio + prepared.value.skip.editMode);
const estimate = computed(() => store.estimate(prepared.value.clipList, chosenModelIdList.value));
const canSend = computed(
  () => prepared.value.clipList.length > 0 && chosenModelIdList.value.length > 0,
);

watch(
  () => props.open,
  (open) => {
    if (open) {
      step.value = "pick";
      store.reset();
      chosenModelIdList.value = store.initialModelSelection();
      hideNames.value = store.isHidingNames;
      customInput.value = "";
      customError.value = "";
    } else {
      store.stop();
    }
  },
  { immediate: true },
);

function isChosen(modelId: string): boolean {
  return chosenModelIdList.value.includes(modelId);
}

function setChosen(modelId: string, checked: boolean | "indeterminate") {
  if (checked === true && !isChosen(modelId)) {
    if (chosenModelIdList.value.length >= store.maxModelCount) return;
    chosenModelIdList.value = [...chosenModelIdList.value, modelId];
  } else if (checked !== true) {
    chosenModelIdList.value = chosenModelIdList.value.filter((id) => id !== modelId);
  }
}

function addCustom() {
  let modelId = customInput.value.trim();
  if (!modelId) return;
  if (!modelId.startsWith("openrouter:") && !modelId.startsWith("deepgram:")) {
    modelId = `openrouter:${modelId}`;
  }
  const added = store.addCustomModel(modelId);
  if (!added) {
    customError.value = t("settings.fork.modelIdEmpty");
    return;
  }
  customError.value = "";
  customInput.value = "";
  setChosen(added, true);
}

function removeCustom(modelId: string) {
  setChosen(modelId, false);
  store.removeCustomModel(modelId);
}

function formatPrice(price: number): string {
  return price < 0.01 ? "0.01" : price.toFixed(2);
}

function send() {
  if (!canSend.value) return;
  step.value = "results";
  void store.start(
    prepared.value.clipList,
    chosenModelIdList.value,
    hideNames.value && chosenModelIdList.value.length >= 2,
  );
}

function close() {
  emit("update:open", false);
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent
      v-if="step === 'pick'"
      class="flex max-h-[85vh] flex-col sm:max-w-xl"
      data-testid="fork-compare-picker"
    >
      <DialogHeader>
        <DialogTitle>{{ t("forkCompare.pickTitle") }}</DialogTitle>
        <DialogDescription>
          {{ t("forkCompare.pickDescription", { count: prepared.clipList.length }) }}
          <span v-if="skippedCount > 0" class="block">{{ t("forkCompare.skipped", { count: skippedCount }) }}</span>
          <span v-if="prepared.skip.overLimit > 0" class="block">
            {{ t("forkCompare.overLimit", { max: store.maxClipCount, count: prepared.skip.overLimit }) }}
          </span>
        </DialogDescription>
      </DialogHeader>

      <div class="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1">
        <div
          v-for="option in store.modelOptionList"
          :key="option.id"
          class="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-accent"
          :class="{ 'opacity-60': !option.hasKey }"
        >
          <Checkbox
            :id="`fork-compare-${option.id}`"
            :disabled="!option.hasKey || (!isChosen(option.id) && chosenModelIdList.length >= store.maxModelCount)"
            :model-value="isChosen(option.id)"
            @update:model-value="setChosen(option.id, $event)"
          />
          <label :for="`fork-compare-${option.id}`" class="min-w-0 flex-1 cursor-default">
            <span class="block truncate text-sm font-medium">{{ option.displayName }}</span>
            <span class="block truncate font-mono text-xs text-muted-foreground">{{ option.id }}</span>
          </label>
          <Badge v-if="option.isCurrent" variant="secondary">{{ t("forkCompare.current") }}</Badge>
          <Badge v-if="!option.hasKey" variant="outline">{{ t("forkCompare.noKey") }}</Badge>
          <span class="w-28 shrink-0 text-right text-xs text-muted-foreground">
            {{ option.costPerHour > 0 ? t("forkCompare.perHour", { price: formatPrice(option.costPerHour) }) : t("forkCompare.priceUnknown") }}
          </span>
          <Button
            v-if="option.isCustom && !option.isCurrent"
            size="icon"
            variant="ghost"
            class="h-7 w-7"
            :aria-label="t('forkCompare.remove', { name: option.id })"
            @click="removeCustom(option.id)"
          >
            <X class="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div class="space-y-2 border-t border-border pt-3">
        <Label for="fork-compare-custom">{{ t("forkCompare.customLabel") }}</Label>
        <div class="flex gap-2">
          <Input
            id="fork-compare-custom"
            v-model="customInput"
            :placeholder="t('forkCompare.customPlaceholder')"
            autocomplete="off"
            spellcheck="false"
            class="flex-1 font-mono text-xs"
            @keydown.enter.prevent="addCustom"
          />
          <Button size="sm" variant="outline" :disabled="!customInput.trim()" @click="addCustom">
            {{ t("forkCompare.add") }}
          </Button>
        </div>
        <p v-if="customError" role="alert" class="text-sm text-destructive">{{ customError }}</p>
        <p class="text-xs text-muted-foreground">{{ t("forkCompare.customHint") }}</p>
      </div>

      <div v-if="chosenModelIdList.length >= 2" class="flex items-center gap-2">
        <Switch id="fork-compare-hide-names" :model-value="hideNames" @update:model-value="hideNames = $event" />
        <Label for="fork-compare-hide-names">{{ t("forkCompare.hideNames") }}</Label>
      </div>

      <DialogFooter class="items-center gap-2 sm:justify-between">
        <p class="text-xs text-muted-foreground" data-testid="fork-compare-estimate">
          {{
            estimate.knownCost < 0.01
              ? t("forkCompare.estimateTiny", { requests: estimate.requestCount })
              : t("forkCompare.estimate", { requests: estimate.requestCount, cost: estimate.knownCost.toFixed(2) })
          }}
          <template v-if="estimate.unknownPriceModelCount > 0">
            · {{ t("forkCompare.estimateUnknown", { count: estimate.unknownPriceModelCount }) }}
          </template>
        </p>
        <div class="flex gap-2">
          <Button variant="outline" @click="close">{{ t("forkCompare.cancel") }}</Button>
          <Button :disabled="!canSend" data-testid="fork-compare-send" @click="send">
            {{ t("forkCompare.send", { requests: estimate.requestCount }) }}
          </Button>
        </div>
      </DialogFooter>
    </DialogContent>

    <DialogContent
      v-else
      class="flex h-[88vh] flex-col gap-3 sm:max-w-5xl"
      data-testid="fork-compare-results"
    >
      <ForkSttCompareResults @back="step = 'pick'" @close="close" />
    </DialogContent>
  </Dialog>
</template>
