<script setup lang="ts">
// 試聽：選一段（預設從三分之一處取三分鐘）用目前的設定轉，看品質再決定要不要整個轉。
// 換模型可以再試一次（同一個範圍、同一個語音模型不重送語音）；整批轉錄時直接沿用，不再付一次錢。
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2, ScanText, Square } from "lucide-vue-next";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import LectureSettingsFields from "./LectureSettingsFields.vue";
import {
  PREVIEW_LENGTH_OPTIONS_MS,
  PREVIEW_START_STEP_MS,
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
  const models = result.llmModelId ? `${stt}＋${modelName(result.llmModelId, "cleanup")}` : stt;
  return `${clock(result.startMs)}–${clock(result.endMs)}，${models}`;
}

const durationMs = computed(() => file.value?.prepared?.durationMs ?? 0);
const lengthMs = computed(() => file.value?.previewLengthMs ?? PREVIEW_LENGTH_OPTIONS_MS[1]);
const latestStartMs = computed(() => Math.max(0, durationMs.value - lengthMs.value));
const canMoveRange = computed(() => !lecture.isRunning && latestStartMs.value > 0);

function lengthLabel(ms: number): string {
  return t("forkLecture.previewLengthOption", { minutes: ms / 60_000 });
}

function handleStart(value: number[] | undefined) {
  if (!props.fileId || !value || value.length === 0) return;
  lecture.setPreviewRange(props.fileId, value[0], lengthMs.value);
}

function handleLength(value: unknown) {
  if (!props.fileId || !file.value) return;
  lecture.setPreviewRange(props.fileId, range.value?.startMs ?? null, Number(value));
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
        <DialogDescription>{{ $t("forkLecture.previewDescription") }}</DialogDescription>
      </DialogHeader>

      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
        <div v-if="range" class="grid gap-x-6 gap-y-4 sm:grid-cols-[minmax(0,1fr)_10rem]" data-testid="lecture-preview-range">
          <div class="space-y-3">
            <div class="flex h-6 items-center justify-between gap-2">
              <Label for="preview-start">{{ $t("forkLecture.previewStartLabel") }}</Label>
              <span class="text-sm font-medium tabular-nums">
                {{ $t("forkLecture.previewRange", { start: clock(range.startMs), end: clock(range.endMs) }) }}
              </span>
            </div>
            <Slider
              id="preview-start"
              :model-value="[range.startMs]"
              :min="0"
              :max="Math.max(latestStartMs, PREVIEW_START_STEP_MS)"
              :step="PREVIEW_START_STEP_MS"
              :disabled="!canMoveRange"
              :aria-label="$t('forkLecture.previewStartLabel')"
              @update:model-value="handleStart"
            />
            <div class="flex justify-between text-xs text-muted-foreground tabular-nums">
              <span>{{ clock(0) }}</span>
              <span>{{ clock(durationMs) }}</span>
            </div>
          </div>
          <div class="space-y-3">
            <Label for="preview-length" class="flex h-6 items-center">{{ $t("forkLecture.previewLengthLabel") }}</Label>
            <Select :model-value="String(lengthMs)" :disabled="lecture.isRunning" @update:model-value="handleLength">
              <SelectTrigger id="preview-length" class="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem v-for="ms in PREVIEW_LENGTH_OPTIONS_MS" :key="ms" :value="String(ms)">{{ lengthLabel(ms) }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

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
        <div v-if="file.previewError" role="alert" class="space-y-1">
          <p class="text-sm text-destructive">{{ file.previewError }}</p>
          <p v-if="file.previewErrorDetail" class="text-xs break-all text-muted-foreground select-text">
            {{ $t("forkLecture.errorDetail", { detail: file.previewErrorDetail }) }}
          </p>
        </div>

        <div v-if="selectedResult" class="space-y-3" data-testid="lecture-preview-result">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <Tabs v-model="activeTab">
              <TabsList>
                <TabsTrigger value="raw">{{ $t("forkLecture.tabRaw") }}</TabsTrigger>
                <TabsTrigger value="polished" :disabled="!selectedResult.llmModelId">{{ $t("forkLecture.tabPolished") }}</TabsTrigger>
              </TabsList>
            </Tabs>
            <div v-if="resultList.length > 1" class="flex min-w-0 items-center gap-2">
              <Label for="preview-result" class="text-xs font-normal text-muted-foreground">{{ $t("forkLecture.previewResults") }}</Label>
              <Select :model-value="selectedResult.id" @update:model-value="selectedResultId = String($event)">
                <SelectTrigger id="preview-result" size="sm" class="w-72 max-w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="result in resultList" :key="result.id" :value="result.id">{{ resultLabel(result) }}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <p class="text-xs text-muted-foreground tabular-nums">
            {{ $t("forkLecture.previewActualRange", { start: clock(selectedResult.startMs), end: clock(selectedResult.endMs) }) }}
          </p>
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
