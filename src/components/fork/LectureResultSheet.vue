<script setup lang="ts">
// 一個檔案的結果：潤稿前／潤稿後、複製、匯出 .md、補上缺的段、重新潤稿或繼續潤稿、實際費用。
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Copy, Download, Loader2, RotateCcw, Sparkles, Square } from "lucide-vue-next";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  fileProgress,
  hasTranscript,
  isPolishFinished,
  polishedTranscriptOf,
  polishProgress,
  rawTranscriptOf,
  spentTotal,
  useForkLectureStore,
} from "../../stores/useForkLectureStore";
import { useLectureFormat } from "../../composables/useLectureFormat";
import { useFeedbackMessage } from "../../composables/useFeedbackMessage";

const props = defineProps<{ fileId: string | null }>();
const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const lecture = useForkLectureStore();
const feedback = useFeedbackMessage();
const { clock, money } = useLectureFormat();

const file = computed(() => (props.fileId ? lecture.findFile(props.fileId) ?? null : null));
const activeTab = ref<"raw" | "polished">("raw");

watch(
  () => props.fileId,
  () => {
    activeTab.value = file.value && isPolishFinished(file.value) ? "polished" : "raw";
  },
  { immediate: true },
);

const isPolishingThis = computed(() => lecture.runState?.phase === "polish" && lecture.runState.fileId === props.fileId);
const isTranscribingThis = computed(
  () =>
    lecture.runState?.fileId === props.fileId &&
    (lecture.runState?.phase === "transcribe" || lecture.runState?.phase === "restore"),
);
const resendCost = computed(() => (props.fileId ? lecture.resendEstimate(props.fileId) : 0));
const progress = computed(() => (file.value ? fileProgress(file.value) : { done: 0, failed: 0, total: 0 }));
const polish = computed(() => (file.value ? polishProgress(file.value) : { done: 0, fallback: 0, total: 0 }));
const missingCount = computed(() => progress.value.total - progress.value.done);
const canResumePolish = computed(
  () => !!file.value && file.value.segments.some((segment) => segment.status === "queued" || segment.status === "fallback"),
);
const shownText = computed(() => {
  if (!file.value) return "";
  return activeTab.value === "raw" ? rawTranscriptOf(file.value) : polishedTranscriptOf(file.value);
});
/** 最後一個失敗段的原始訊息：給使用者找原因 */
const lastFailure = computed(() => {
  const failed = file.value?.parts.filter((part) => part.status === "failed" && part.errorDetail) ?? [];
  const last = failed[failed.length - 1];
  return last ? `${last.errorMessage}（${last.errorDetail}）` : "";
});
const polishCost = computed(() => (props.fileId ? lecture.polishEstimate(props.fileId) : 0));
const canCopy = computed(() => activeTab.value === "raw" || (!!file.value && isPolishFinished(file.value)));

async function handleCopy() {
  if (!props.fileId) return;
  try {
    await lecture.copyText(props.fileId, activeTab.value);
    feedback.show("success", t("forkLecture.copied"));
  } catch (error) {
    feedback.show("error", error instanceof Error ? error.message : String(error));
  }
}

async function handleExport() {
  if (!props.fileId) return;
  try {
    const path = await lecture.exportText(props.fileId, activeTab.value);
    if (path) feedback.show("success", t("forkLecture.exported", { path }));
  } catch (error) {
    feedback.show("error", t("forkLecture.errors.exportFailed", { detail: error instanceof Error ? error.message : String(error) }));
  }
}

async function handleResend() {
  if (!props.fileId) return;
  try {
    await lecture.startRun(props.fileId);
  } catch (error) {
    feedback.show("error", error instanceof Error ? error.message : String(error));
  }
}

async function handlePolish(mode: "restart" | "resume") {
  if (!props.fileId) return;
  activeTab.value = "polished";
  await lecture.polishOne(props.fileId, mode);
}
</script>

<template>
  <Sheet :open="file !== null" @update:open="(open: boolean) => { if (!open) emit('close') }">
    <SheetContent v-if="file" class="flex w-full flex-col gap-0 sm:max-w-2xl">
      <SheetHeader class="border-b border-border pr-12">
        <SheetTitle class="truncate">{{ file.name }}</SheetTitle>
        <SheetDescription class="tabular-nums">
          {{ file.prepared
            ? $t("forkLecture.resultMeta", { duration: clock(file.prepared.durationMs), amount: money(spentTotal(file)) })
            : $t("forkLecture.resultSpent", { amount: money(spentTotal(file)) }) }}
        </SheetDescription>
      </SheetHeader>

      <div class="flex flex-wrap items-center justify-between gap-2 px-4 pt-4">
        <Tabs v-model="activeTab">
          <TabsList>
            <TabsTrigger value="raw">{{ $t("forkLecture.tabRaw") }}</TabsTrigger>
            <TabsTrigger value="polished">{{ $t("forkLecture.tabPolished") }}</TabsTrigger>
          </TabsList>
        </Tabs>
        <div class="flex flex-wrap items-center justify-end gap-2">
          <template v-if="activeTab === 'polished'">
            <Button v-if="isPolishingThis" variant="outline" size="sm" @click="lecture.stop()">
              <Square class="mr-1 h-4 w-4" />{{ $t("forkLecture.stop") }}
            </Button>
            <template v-else>
              <Button
                v-if="canResumePolish"
                variant="outline"
                size="sm"
                :disabled="lecture.isRunning"
                @click="handlePolish('resume')"
              >
                <RotateCcw class="mr-1 h-4 w-4" />{{ $t("forkLecture.polishResume") }}
              </Button>
              <Button
                size="sm"
                :variant="file.segments.length === 0 ? 'default' : 'outline'"
                :disabled="lecture.isRunning || !lecture.isPolishEnabled || !hasTranscript(file)"
                :title="lecture.isPolishEnabled ? lecture.modelDisplayName(lecture.llmModelId) : ''"
                data-testid="lecture-polish-start"
                @click="handlePolish('restart')"
              >
                <Sparkles class="mr-1 h-4 w-4" />
                {{ $t(file.segments.length === 0 ? "forkLecture.polishStartCost" : "forkLecture.polishAgainCost", { amount: money(polishCost) }) }}
              </Button>
            </template>
          </template>
          <Button variant="outline" size="sm" :disabled="!canCopy" @click="handleCopy">
            <Copy class="mr-1 h-4 w-4" />{{ $t("forkLecture.copy") }}
          </Button>
          <Button variant="outline" size="sm" :disabled="!canCopy" @click="handleExport">
            <Download class="mr-1 h-4 w-4" />{{ $t("forkLecture.export") }}
          </Button>
        </div>
      </div>

      <div class="space-y-1 px-4 pt-3 text-sm empty:hidden">
        <template v-if="missingCount > 0 && activeTab === 'raw'">
          <div v-if="isTranscribingThis" class="flex flex-wrap items-center justify-between gap-2">
            <p class="flex items-center gap-2 text-muted-foreground tabular-nums">
              <Loader2 class="h-4 w-4 animate-spin" aria-hidden="true" />
              {{ lecture.runState?.phase === "restore"
                ? $t("forkLecture.statusRestoringNoTotal")
                : $t("forkLecture.transcribing", { done: progress.done, total: progress.total }) }}
            </p>
            <Button variant="outline" size="sm" @click="lecture.stop()">
              <Square class="mr-1 h-4 w-4" />{{ $t("forkLecture.stop") }}
            </Button>
          </div>
          <template v-else>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <p class="text-warning">{{ $t("forkLecture.transcriptIncomplete", { count: missingCount }) }}</p>
              <Button
                size="sm"
                :disabled="lecture.isRunning || lecture.isDecoding || lecture.sttModelId === ''"
                data-testid="lecture-resend"
                @click="handleResend"
              >
                <RotateCcw class="mr-1 h-4 w-4" />
                {{ $t("forkLecture.resendMissing", { count: missingCount, amount: money(resendCost) }) }}
              </Button>
            </div>
            <p v-if="file.isRestored" class="text-xs break-all text-muted-foreground">
              {{ $t("forkLecture.resendHint", { path: file.sourcePath }) }}
            </p>
            <p v-if="file.prepareError || file.transcribeError" role="alert" class="break-all text-destructive">
              {{ file.prepareError || file.transcribeError }}
            </p>
          </template>
          <p v-if="lastFailure" class="text-xs break-all text-muted-foreground select-text">
            {{ $t("forkLecture.errorDetail", { detail: lastFailure }) }}
          </p>
        </template>
        <template v-if="activeTab === 'polished'">
          <p v-if="isPolishingThis" class="flex items-center gap-2 text-muted-foreground tabular-nums">
            <Loader2 class="h-4 w-4 animate-spin" />{{ $t("forkLecture.polishing", { done: polish.done, total: polish.total }) }}
          </p>
          <p v-if="!lecture.isPolishEnabled" class="text-xs text-muted-foreground">{{ $t("forkLecture.polishOffHint") }}</p>
          <p v-else-if="file.segments.length > 0 && !isPolishingThis" class="text-xs text-muted-foreground">
            {{ $t("forkLecture.polishModelNote", { model: lecture.modelDisplayName(lecture.llmModelId) }) }}
          </p>
          <p v-if="file.polishError" role="alert" class="text-destructive">{{ file.polishError }}</p>
          <p v-if="polish.fallback > 0" class="text-warning">{{ $t("forkLecture.polishFallback", { count: polish.fallback }) }}</p>
        </template>
        <p v-if="feedback.message.value" role="alert" class="text-destructive">{{ feedback.message.value }}</p>
      </div>

      <div
        v-if="shownText"
        class="m-4 min-h-0 flex-1 overflow-y-auto rounded-md border border-border bg-muted/30 p-4 text-sm leading-relaxed whitespace-pre-wrap select-text"
        :data-testid="activeTab === 'raw' ? 'lecture-raw' : 'lecture-polished'"
        v-text="shownText"
      />
      <p v-else class="m-4 text-sm text-muted-foreground">
        {{ activeTab === "raw" ? $t("forkLecture.emptyResult") : $t("forkLecture.polishNotYet") }}
      </p>

      <div class="space-y-1 border-t border-border px-4 py-3 text-xs text-muted-foreground">
        <p>{{ $t("forkLecture.actualNote") }}</p>
        <p v-if="file.spent.hasUnknownPrice">{{ $t("forkLecture.unknownPriceNote") }}</p>
        <p v-if="file.spent.requestsWithoutUsage > 0">
          {{ $t("forkLecture.actualMissingUsage", { count: file.spent.requestsWithoutUsage }) }}
        </p>
      </div>
    </SheetContent>
  </Sheet>
</template>
