<script setup lang="ts">
// Fork：歷史紀錄「比較模型」對話框。第一步選語音或潤稿模型，第二步看結果（ForkModelCompareResults）。
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { X } from "lucide-vue-next";
import type { TranscriptionRecord } from "../../types/transcription";
import {
  useForkModelCompareStore,
  type CompareKind,
  type CompareModelPrice,
} from "../../stores/useForkModelCompareStore";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import ForkModelCompareResults from "./ForkModelCompareResults.vue";

const props = defineProps<{
  open: boolean;
  recordList: TranscriptionRecord[];
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
}>();

const { t } = useI18n();
const store = useForkModelCompareStore();

const step = ref<"pick" | "results">("pick");
const kind = ref<CompareKind>("stt");
const chosenModelIdList = ref<string[]>([]);
const customInput = ref("");
const customError = ref("");

const modelOptionList = computed(() => store.modelOptionsFor(kind.value));
const prepared = computed(() => store.prepareClips(kind.value, props.recordList));
const estimate = computed(() => store.estimate(kind.value, prepared.value.clipList, chosenModelIdList.value));
const canSend = computed(
  () => prepared.value.clipList.length > 0 && chosenModelIdList.value.length > 0,
);

function resetPicker() {
  chosenModelIdList.value = store.initialModelSelection(kind.value);
  customInput.value = "";
  customError.value = "";
}

// RecordsView 用 v-if 掛這個對話框：每次打開都是新的元件，關閉就卸載
store.reset();
resetPicker();
onBeforeUnmount(() => store.stop());
watch(kind, resetPicker);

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
  const hasPrefix = modelId.startsWith("openrouter:") || (kind.value === "stt" && modelId.startsWith("deepgram:"));
  if (!hasPrefix) modelId = `openrouter:${modelId}`;
  if (!store.addCustomModel(kind.value, modelId)) {
    customError.value = t(kind.value === "stt" ? "forkCompare.customHint" : "forkCompare.customHintCleanup");
    return;
  }
  customError.value = "";
  customInput.value = "";
  if (modelOptionList.value.find((option) => option.id === modelId)?.hasKey) setChosen(modelId, true);
}

function removeCustom(modelId: string) {
  setChosen(modelId, false);
  store.removeCustomModel(kind.value, modelId);
}

function formatPrice(price: number): string {
  return price < 0.01 ? "0.01" : price.toFixed(2);
}

function priceText(price: CompareModelPrice | null): string {
  if (!price) return t("forkCompare.priceUnknown");
  if ("perHour" in price) return t("forkCompare.perHour", { price: formatPrice(price.perHour) });
  return t("forkCompare.perMillionTokens", {
    input: formatPrice(price.inputPerMillion),
    output: formatPrice(price.outputPerMillion),
  });
}

const estimateText = computed(() => {
  const { requestCount, knownCost, unknownPriceModelCount } = estimate.value;
  const parts = [t("forkCompare.estimateRequests", { requests: requestCount })];
  if (unknownPriceModelCount < chosenModelIdList.value.length) {
    parts.push(knownCost < 0.01 ? t("forkCompare.estimateTiny") : t("forkCompare.estimate", { cost: knownCost.toFixed(2) }));
  }
  if (unknownPriceModelCount > 0) parts.push(t("forkCompare.estimateUnknown", { count: unknownPriceModelCount }));
  return parts.join(" · ");
});

function send() {
  if (!canSend.value) return;
  step.value = "results";
  void store.start(kind.value, prepared.value.clipList, chosenModelIdList.value);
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
          {{ t(kind === "stt" ? "forkCompare.pickDescription" : "forkCompare.pickDescriptionCleanup", { count: prepared.clipList.length }) }}
          <span v-if="prepared.skip.unusable > 0" class="block">
            {{ t(kind === "stt" ? "forkCompare.skipped" : "forkCompare.skippedCleanup", { count: prepared.skip.unusable }) }}
          </span>
          <span v-if="prepared.skip.overLimit > 0" class="block">
            {{ t("forkCompare.overLimit", { max: store.maxClipCount, count: prepared.skip.overLimit }) }}
          </span>
        </DialogDescription>
      </DialogHeader>

      <Tabs v-model="kind">
        <TabsList class="w-full">
          <TabsTrigger value="stt" data-testid="fork-compare-kind-stt">{{ t("forkCompare.kindStt") }}</TabsTrigger>
          <TabsTrigger value="cleanup" data-testid="fork-compare-kind-cleanup">{{ t("forkCompare.kindCleanup") }}</TabsTrigger>
        </TabsList>
      </Tabs>

      <div class="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1">
        <div
          v-for="option in modelOptionList"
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
          <span class="shrink-0 whitespace-nowrap text-right text-xs text-muted-foreground">{{ priceText(option.price) }}</span>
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
            :placeholder="t(kind === 'stt' ? 'forkCompare.customPlaceholder' : 'forkCompare.customPlaceholderCleanup')"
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
        <p class="text-xs text-muted-foreground">
          {{ t(kind === "stt" ? "forkCompare.customHint" : "forkCompare.customHintCleanup") }}
        </p>
      </div>

      <DialogFooter class="items-center gap-2 sm:justify-between">
        <p class="text-xs text-muted-foreground" data-testid="fork-compare-estimate">{{ estimateText }}</p>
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
      <ForkModelCompareResults @back="step = 'pick'" @close="close" />
    </DialogContent>
  </Dialog>
</template>
