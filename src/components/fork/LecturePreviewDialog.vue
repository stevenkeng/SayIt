<script setup lang="ts">
// 試聽：用目前的設定轉錄音約三分之一處的一分半，看品質再決定要不要整個轉。
// 換模型可以再試一次（同一個語音模型不重送語音）；整批轉錄時直接沿用這段，不再付一次錢。
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2, ScanText, Square } from "lucide-vue-next";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import LectureSettingsFields from "./LectureSettingsFields.vue";
import {
  canPreview,
  previewRange,
  spentTotal,
  useForkLectureStore,
  type LecturePreviewResult,
} from "../../stores/useForkLectureStore";
import { useLectureFormat } from "../../composables/useLectureFormat";

const props = defineProps<{ fileId: string | null }>();
const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const lecture = useForkLectureStore();
const { clock, money } = useLectureFormat();

const file = computed(() => (props.fileId ? lecture.findFile(props.fileId) ?? null : null));
const range = computed(() => (file.value ? previewRange(file.value) : null));
const isPreviewing = computed(() => lecture.runState?.phase === "preview" && lecture.runState.fileId === props.fileId);
const previewCost = computed(() => (props.fileId ? lecture.previewEstimate(props.fileId) : { cost: 0, isCached: false }));
const fileEstimate = computed(() => (props.fileId ? lecture.fileEstimate(props.fileId) : 0));

const selectedResultId = ref("");
const activeTab = ref<"raw" | "polished">("raw");

const resultList = computed(() => file.value?.previewList ?? []);
const selectedResult = computed<LecturePreviewResult | null>(
  () => resultList.value.find((result) => result.id === selectedResultId.value) ?? resultList.value[resultList.value.length - 1] ?? null,
);

// 新的結果出來就顯示它；有潤稿就先看潤稿後
watch(
  () => resultList.value.length,
  () => {
    const latest = resultList.value[resultList.value.length - 1];
    selectedResultId.value = latest?.id ?? "";
    activeTab.value = latest?.polished ? "polished" : "raw";
  },
  { immediate: true },
);

function modelName(id: string, kind: "stt" | "cleanup"): string {
  const list = kind === "stt" ? lecture.sttOptionList : lecture.llmOptionList;
  return list.find((option) => option.id === id)?.displayName ?? id;
}

function resultLabel(result: LecturePreviewResult): string {
  const stt = modelName(result.sttModelId, "stt");
  return result.llmModelId ? `${stt}＋${modelName(result.llmModelId, "cleanup")}` : stt;
}

const canRun = computed(
  () => !!file.value && canPreview(file.value) && !lecture.isRunning && !previewCost.value.isCached && lecture.sttModelId !== "",
);

async function handleRun() {
  if (props.fileId) await lecture.runPreview(props.fileId);
}

function handleOpenChange(open: boolean) {
  if (open) return;
  if (isPreviewing.value) lecture.stop();
  emit("close");
}
</script>

<template>
  <Dialog :open="file !== null" @update:open="handleOpenChange">
    <DialogContent v-if="file" class="flex max-h-[90vh] flex-col gap-4 sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle class="truncate pr-6">{{ $t("forkLecture.previewTitle", { name: file.name }) }}</DialogTitle>
        <DialogDescription>
          <template v-if="range">
            {{ $t("forkLecture.previewRange", { start: clock(range.startMs), end: clock(range.endMs) }) }}
          </template>
          {{ $t("forkLecture.previewDescription") }}
        </DialogDescription>
      </DialogHeader>

      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
        <LectureSettingsFields id-prefix="preview" :disabled="lecture.isRunning" />

        <div class="flex flex-wrap items-center gap-2">
          <Button v-if="!isPreviewing" :disabled="!canRun" data-testid="lecture-preview-run" @click="handleRun">
            <ScanText class="mr-1 h-4 w-4" />
            <template v-if="previewCost.isCached">{{ $t("forkLecture.previewRunCached") }}</template>
            <template v-else>{{ $t("forkLecture.previewRun", { amount: money(previewCost.cost) }) }}</template>
          </Button>
          <Button v-else variant="outline" @click="lecture.stop()">
            <Square class="mr-1 h-4 w-4" />{{ $t("forkLecture.stop") }}
          </Button>
          <span v-if="isPreviewing" class="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 class="h-4 w-4 animate-spin" />{{ $t("forkLecture.runPreviewing") }}
          </span>
        </div>
        <p v-if="file.previewError" role="alert" class="text-sm text-destructive">{{ file.previewError }}</p>

        <div v-if="selectedResult" class="space-y-3" data-testid="lecture-preview-result">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <Tabs v-model="activeTab">
              <TabsList>
                <TabsTrigger value="raw">{{ $t("forkLecture.tabRaw") }}</TabsTrigger>
                <TabsTrigger value="polished" :disabled="!selectedResult.llmModelId">{{ $t("forkLecture.tabPolished") }}</TabsTrigger>
              </TabsList>
            </Tabs>
            <div v-if="resultList.length > 1" class="flex items-center gap-2">
              <Label for="preview-result" class="text-xs font-normal text-muted-foreground">{{ $t("forkLecture.previewResults") }}</Label>
              <Select :model-value="selectedResult.id" @update:model-value="selectedResultId = String($event)">
                <SelectTrigger id="preview-result" size="sm" class="w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="result in resultList" :key="result.id" :value="result.id">{{ resultLabel(result) }}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div
            class="max-h-64 min-h-32 overflow-y-auto rounded-md border border-border bg-muted/30 p-3 text-sm leading-relaxed whitespace-pre-wrap select-text"
          >
            <template v-if="activeTab === 'raw'">{{ selectedResult.raw || $t("forkLecture.previewEmpty") }}</template>
            <template v-else-if="selectedResult.polished">{{ selectedResult.polished }}</template>
            <span v-else class="text-destructive">{{ t("forkLecture.previewPolishFailed", { detail: selectedResult.polishError }) }}</span>
          </div>
        </div>
        <p v-else class="text-sm text-muted-foreground">{{ $t("forkLecture.previewNoResult") }}</p>
      </div>

      <DialogFooter class="items-center gap-2 border-t border-border pt-4 sm:justify-between">
        <p class="text-xs text-muted-foreground tabular-nums">
          {{ $t("forkLecture.previewSpent", { amount: money(spentTotal(file)) }) }}
          {{ $t("forkLecture.previewFullEstimate", { amount: money(fileEstimate) }) }}
        </p>
        <Button variant="outline" @click="handleOpenChange(false)">{{ $t("forkLecture.done") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
