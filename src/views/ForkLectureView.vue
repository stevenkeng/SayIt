<script setup lang="ts">
// Fork：上課錄音檔轉錄。狀態與流程在 stores/useForkLectureStore.ts。
// 版面：檔案清單（每列狀態、費用、試聽／查看）→ 共用設定＋預估費用＋開始；結果在右側面板，試聽在對話框。
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import { Download, FileAudio, Loader2, Play, Plus, RotateCcw, ScanText, Settings, Square, Trash2, X } from "lucide-vue-next";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import LectureSettingsFields from "../components/fork/LectureSettingsFields.vue";
import LecturePreviewDialog from "../components/fork/LecturePreviewDialog.vue";
import LectureResultSheet from "../components/fork/LectureResultSheet.vue";
import LectureRowStatus, { type LectureRowStatusValue as RowStatus } from "../components/fork/LectureRowStatus.vue";
import {
  canPreview,
  fileProgress,
  hasTranscript,
  isPolishFinished,
  isTranscriptComplete,
  polishProgress,
  spentTotal,
  useForkLectureStore,
  type LectureFile,
} from "../stores/useForkLectureStore";
import { useLectureFormat } from "../composables/useLectureFormat";
import { useFeedbackMessage } from "../composables/useFeedbackMessage";

const { t } = useI18n();
const router = useRouter();
const lecture = useForkLectureStore();
const feedback = useFeedbackMessage();
const { clock, money } = useLectureFormat();

const previewFileId = ref<string | null>(null);
const resultFileId = ref<string | null>(null);
const isConfirmOpen = ref(false);
const wasStopped = ref(false);
/** 刪除會刪到存檔時先確認：要移除的檔案 id，或 "all"＝全部清除 */
const deleteTarget = ref<string | null>(null);

// 重開 App 後讀回之前存的結果（只讀一次）
void lecture.loadSavedResults();

// 設定（含金鑰）在主視窗掛載之後才載入：哪些模型有金鑰一改變就重新預選；使用者選過的模型存在 localStorage，不會被換掉
watch(
  () => [...lecture.sttOptionList, ...lecture.llmOptionList].filter((option) => option.hasKey).map((option) => option.id).join(","),
  () => lecture.initModels(),
  { immediate: true },
);

const hasFiles = computed(() => lecture.fileList.length > 0);
const firstPreviewable = computed(() => lecture.fileList.find((file) => canPreview(file)) ?? null);
const canStart = computed(
  () => !lecture.isRunning && !lecture.isDecoding && lecture.sttModelId !== "" && lecture.estimate.fileCount > 0,
);

/** 只剩失敗的段要重送（沒有其他沒開始的檔案）：按鈕寫「重送」 */
const isOnlyRetry = computed(
  () =>
    lecture.failedPartCount > 0 &&
    lecture.fileList.filter((file) => !file.isRestored && fileProgress(file).failed > 0).length === lecture.estimate.fileCount,
);
const hasNothingToRun = computed(() => !lecture.isRunning && !lecture.isDecoding && lecture.estimate.fileCount === 0);

const hasNotes = computed(
  () =>
    !!lecture.storageError ||
    !!lecture.runError ||
    wasStopped.value ||
    !!feedback.message.value ||
    (!hasNothingToRun.value &&
      (lecture.estimate.reusedMs > 0 || lecture.isPolishEnabled || lecture.estimate.hasUnknownPrice || lecture.estimate.polishWillThink)),
);

const previewFirstLabel = computed(() => {
  const file = firstPreviewable.value;
  if (!file) return "";
  return t("forkLecture.previewFirst", { amount: money(lecture.previewEstimate(file.id).cost) });
});

const startLabel = computed(() => {
  const amount = money(lecture.estimate.hasUnknownPrice ? null : lecture.estimate.total);
  if (isOnlyRetry.value) return t("forkLecture.retryFailed", { count: lecture.failedPartCount, amount });
  if (lecture.estimate.fileCount > 1) return t("forkLecture.startMany", { count: lecture.estimate.fileCount, amount });
  return t("forkLecture.startOne", { amount });
});

const runText = computed(() => {
  const state = lecture.runState;
  if (!state) return "";
  if (state.phase === "preview") return t("forkLecture.runPreviewing");
  if (state.phase === "restore") {
    return t("forkLecture.runRestoring", { number: state.fileNumber, total: state.fileCount });
  }
  const file = lecture.findFile(state.fileId);
  if (!file) return "";
  const progress = state.phase === "polish" ? polishProgress(file) : fileProgress(file);
  return t(state.phase === "polish" ? "forkLecture.runPolishing" : "forkLecture.runTranscribing", {
    number: state.fileNumber,
    total: state.fileCount,
    done: progress.done,
    parts: progress.total,
  });
});

/** 接續之前再讀一次原本的音檔 */
function restoringText(file: LectureFile): string {
  const progress = file.prepareProgress;
  if (!progress?.totalMs) return t("forkLecture.statusRestoringNoTotal");
  const percent = Math.min(99, Math.floor((progress.processedMs / progress.totalMs) * 100));
  return t("forkLecture.statusRestoring", { percent });
}

function rowStatus(file: LectureFile): RowStatus {
  if (file.status === "waiting") return { text: t("forkLecture.statusWaiting"), kind: "muted" };
  if (file.status === "decoding") {
    const progress = file.prepareProgress;
    if (progress?.stage === "converting") return { text: t("forkLecture.statusConverting"), kind: "busy" };
    if (progress?.totalMs) {
      const percent = Math.min(99, Math.floor((progress.processedMs / progress.totalMs) * 100));
      return { text: t("forkLecture.statusDecoding", { percent }), kind: "busy" };
    }
    return { text: t("forkLecture.statusDecodingNoTotal", { processed: clock(progress?.processedMs ?? 0) }), kind: "busy" };
  }
  if (file.status === "error") return { text: t("forkLecture.statusError"), kind: "failed" };

  const state = lecture.runState;
  if (state?.fileId === file.id) {
    if (state.phase === "preview") return { text: t("forkLecture.statusPreviewing"), kind: "busy" };
    if (state.phase === "restore") return { text: restoringText(file), kind: "busy" };
    const progress = state.phase === "polish" ? polishProgress(file) : fileProgress(file);
    const key = state.phase === "polish" ? "forkLecture.statusPolishing" : "forkLecture.statusTranscribing";
    return { text: t(key, { done: progress.done, total: progress.total }), kind: "busy" };
  }

  const progress = fileProgress(file);
  if (progress.failed > 0) return { text: t("forkLecture.statusFailed", { count: progress.failed }), kind: "failed" };
  if (isTranscriptComplete(file)) {
    const polish = polishProgress(file);
    if (isPolishFinished(file) && polish.fallback > 0) {
      return { text: t("forkLecture.statusPolishFallback", { count: polish.fallback }), kind: "warning" };
    }
    if (isPolishFinished(file) || file.segments.length === 0) return { text: t("forkLecture.statusDone"), kind: "done" };
    return { text: t("forkLecture.statusPolishPartial", { done: polish.done, total: polish.total }), kind: "muted" };
  }
  if (hasTranscript(file)) return { text: t("forkLecture.statusPartial", { done: progress.done, total: progress.total }), kind: "muted" };
  if (lecture.isRunning && state?.phase !== "preview") return { text: t("forkLecture.statusQueued"), kind: "muted" };
  if (file.previewList.length > 0) return { text: t("forkLecture.statusPreviewed"), kind: "muted" };
  return { text: t("forkLecture.statusReady"), kind: "muted" };
}

/** 費用欄：已經花的和還要花的分開寫，不混在一起 */
function rowCost(file: LectureFile): { spent: string; estimate: string } {
  if (file.status !== "ready") return { spent: "", estimate: "" };
  const remaining = lecture.fileEstimate(file.id);
  const spent = spentTotal(file);
  return {
    spent: spent > 0 ? t("forkLecture.costSpent", { amount: money(spent) }) : "",
    estimate:
      remaining === null
        ? t("forkLecture.costEstimate", { amount: money(null) })
        : remaining > 0
          ? t("forkLecture.costEstimate", { amount: money(remaining) })
          : "",
  };
}

function rowDetail(file: LectureFile): string {
  if (file.prepareError) return file.prepareError;
  if (!file.prepared) return "";
  return t("forkLecture.fileInfo", { duration: clock(file.prepared.durationMs), count: fileProgress(file).total });
}

async function guarded(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    feedback.show("error", error instanceof Error ? error.message : String(error));
  }
}

function handleStart() {
  if (lecture.needsCostConfirm) {
    isConfirmOpen.value = true;
    return;
  }
  void runBatch();
}

async function runBatch() {
  isConfirmOpen.value = false;
  wasStopped.value = false;
  await guarded(async () => {
    const summary = await lecture.startRun();
    if (!summary) return;
    wasStopped.value = summary.stopped;
    if (!summary.stopped && !summary.fatalMessage && summary.doneCount === summary.fileCount) {
      feedback.show("success", t("forkLecture.runFinished", { count: summary.doneCount }));
    }
  });
}

const deleteTargetFile = computed(() =>
  deleteTarget.value && deleteTarget.value !== "all" ? lecture.findFile(deleteTarget.value) ?? null : null,
);

/** 會刪到存檔就先確認，其他直接移除 */
function requestRemove(file: LectureFile) {
  if (file.saved) {
    deleteTarget.value = file.id;
    return;
  }
  void guarded(() => lecture.removeFile(file.id));
}

function requestClearAll() {
  if (lecture.savedFileCount > 0) {
    deleteTarget.value = "all";
    return;
  }
  void guarded(() => lecture.clearAll());
}

function confirmDelete() {
  const target = deleteTarget.value;
  deleteTarget.value = null;
  if (target === "all") void guarded(() => lecture.clearAll());
  else if (target) void guarded(() => lecture.removeFile(target));
}

function previewFirstFromConfirm() {
  isConfirmOpen.value = false;
  previewFileId.value = firstPreviewable.value?.id ?? null;
}

async function handleExportAll() {
  try {
    const result = await lecture.exportAll();
    if (result) feedback.show("success", t("forkLecture.exportedAll", { count: result.count, directory: result.directory }));
  } catch (error) {
    feedback.show("error", t("forkLecture.errors.exportFailed", { detail: error instanceof Error ? error.message : String(error) }));
  }
}
</script>

<template>
  <div class="mx-auto max-w-5xl space-y-6 p-6">
    <div class="flex flex-wrap items-start justify-between gap-4 sm:flex-nowrap">
      <p v-if="hasFiles" class="min-w-0 flex-1 basis-60 text-sm text-muted-foreground">{{ $t("forkLecture.description") }}</p>
      <div v-if="hasFiles" class="flex shrink-0 gap-2">
        <Button v-if="lecture.transcribedFileCount > 0" variant="outline" size="sm" @click="handleExportAll">
          <Download class="mr-1 h-4 w-4" />{{ $t("forkLecture.exportAll") }}
        </Button>
        <Button variant="outline" size="sm" data-testid="lecture-add" @click="guarded(() => lecture.pickFiles())">
          <Plus class="mr-1 h-4 w-4" />{{ $t("forkLecture.addFiles") }}
        </Button>
      </div>
    </div>

    <!-- 還沒有檔案 -->
    <Card v-if="!hasFiles">
      <CardContent class="flex flex-col items-center gap-3 py-12 text-center">
        <FileAudio class="h-8 w-8 text-muted-foreground" aria-hidden="true" />
        <p class="text-base font-medium text-foreground">{{ $t("forkLecture.emptyTitle") }}</p>
        <p class="max-w-md text-sm text-muted-foreground">{{ $t("forkLecture.emptyBody") }}</p>
        <Button class="mt-2" data-testid="lecture-pick" @click="guarded(() => lecture.pickFiles())">
          <FileAudio class="mr-1 h-4 w-4" />{{ $t("forkLecture.pickFiles") }}
        </Button>
      </CardContent>
    </Card>

    <template v-else>
      <!-- 檔案清單 -->
      <Card class="gap-0 py-0">
        <CardHeader class="flex flex-row items-center justify-between gap-2 px-4 py-2">
          <CardTitle class="text-base">{{ $t("forkLecture.filesTitle", { count: lecture.fileList.length }) }}</CardTitle>
          <Button variant="ghost" size="sm" :disabled="lecture.isRunning" data-testid="lecture-clear-all" @click="requestClearAll">
            <Trash2 class="mr-1 h-4 w-4" />{{ $t("forkLecture.clearAll") }}
          </Button>
        </CardHeader>
        <CardContent class="max-h-72 overflow-y-auto border-t border-border px-0">
          <Table class="table-fixed" data-testid="lecture-files">
            <TableHeader>
              <TableRow>
                <TableHead class="pl-4">{{ $t("forkLecture.colFile") }}</TableHead>
                <TableHead class="hidden w-32 sm:table-cell">{{ $t("forkLecture.colStatus") }}</TableHead>
                <TableHead class="hidden w-28 text-right sm:table-cell">{{ $t("forkLecture.colCost") }}</TableHead>
                <TableHead class="w-32 pr-4 text-right"><span class="sr-only">{{ $t("forkLecture.colActions") }}</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow v-for="file in lecture.fileList" :key="file.id" :data-testid="`lecture-row-${file.id}`">
                <TableCell class="py-2 pl-4">
                  <p class="truncate font-medium text-foreground" :title="file.sourcePath">{{ file.name }}</p>
                  <p
                    class="truncate text-xs tabular-nums"
                    :class="file.prepareError ? 'text-destructive' : 'text-muted-foreground'"
                    :title="rowDetail(file)"
                  >
                    {{ rowDetail(file) }}
                  </p>
                  <p v-if="file.prepared?.isTruncated" class="truncate text-xs text-warning">
                    {{ $t("forkLecture.truncated", { duration: clock(file.prepared.durationMs) }) }}
                  </p>
                  <!-- 窄畫面：狀態和費用放在檔名下面 -->
                  <div class="mt-1 flex items-center gap-2 sm:hidden">
                    <LectureRowStatus :status="rowStatus(file)" />
                    <span class="text-xs tabular-nums text-muted-foreground">{{ rowCost(file).spent }} {{ rowCost(file).estimate }}</span>
                  </div>
                </TableCell>
                <TableCell class="hidden py-2 sm:table-cell">
                  <LectureRowStatus :status="rowStatus(file)" />
                </TableCell>
                <TableCell class="hidden py-2 text-right tabular-nums sm:table-cell">
                  <p v-if="rowCost(file).spent" class="text-sm">{{ rowCost(file).spent }}</p>
                  <p v-if="rowCost(file).estimate" :class="rowCost(file).spent ? 'text-xs text-muted-foreground' : 'text-sm'">
                    {{ rowCost(file).estimate }}
                  </p>
                </TableCell>
                <TableCell class="py-2 pr-4">
                  <div class="flex items-center justify-end gap-1">
                    <Button
                      v-if="hasTranscript(file)"
                      variant="ghost"
                      size="sm"
                      class="px-2"
                      :data-testid="`lecture-view-${file.id}`"
                      @click="resultFileId = file.id"
                    >
                      {{ $t("forkLecture.view") }}
                    </Button>
                    <Button
                      v-else-if="canPreview(file)"
                      variant="ghost"
                      size="sm"
                      :disabled="lecture.isRunning"
                      class="px-2"
                      :data-testid="`lecture-preview-${file.id}`"
                      @click="previewFileId = file.id"
                    >
                      <ScanText class="mr-1 h-4 w-4" />{{ $t("forkLecture.preview") }}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      class="size-8"
                      :aria-label="file.status === 'decoding' ? $t('forkLecture.cancelDecode') : $t('forkLecture.remove')"
                      :title="file.status === 'decoding' ? $t('forkLecture.cancelDecode') : $t('forkLecture.remove')"
                      :disabled="lecture.runState?.fileId === file.id"
                      :data-testid="`lecture-remove-${file.id}`"
                      @click="requestRemove(file)"
                    >
                      <X class="h-4 w-4" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <!-- 共用設定、預估費用、開始 -->
      <Card class="gap-0 py-0">
        <CardHeader class="px-4 pt-4 pb-0">
          <CardTitle class="text-base">{{ $t("forkLecture.settingsTitle") }}</CardTitle>
        </CardHeader>
        <CardContent class="px-4 py-4">
          <LectureSettingsFields id-prefix="lecture" :disabled="lecture.isRunning" />
        </CardContent>

        <div v-if="hasNotes" class="space-y-2 border-t border-border px-4 py-3">
          <p v-if="lecture.storageError" role="alert" class="text-sm text-destructive" data-testid="lecture-storage-error">
            {{ lecture.storageError }}
          </p>
          <div
            v-if="lecture.runError"
            role="alert"
            class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            data-testid="lecture-run-error"
          >
            <span class="min-w-0">
              <template v-if="lecture.runErrorModelId">{{ lecture.modelDisplayName(lecture.runErrorModelId) }}：</template>{{ lecture.runError }}
              <span v-if="lecture.runErrorDetail" class="mt-0.5 block text-xs break-all opacity-80 select-text">
                {{ $t("forkLecture.errorDetail", { detail: lecture.runErrorDetail }) }}
              </span>
            </span>
            <Button variant="outline" size="sm" class="shrink-0" @click="router.push('/settings')">
              <Settings class="mr-1 h-4 w-4" />{{ $t("forkLecture.openSettings") }}
            </Button>
          </div>
          <p v-else-if="wasStopped" class="text-sm text-muted-foreground">{{ $t("forkLecture.stoppedNote") }}</p>
          <p v-if="feedback.message.value" role="alert" class="text-sm text-destructive">{{ feedback.message.value }}</p>
          <template v-if="!hasNothingToRun">
            <p v-if="lecture.estimate.reusedMs > 0" class="text-xs text-muted-foreground">
              {{ $t("forkLecture.estimateReused", { duration: clock(lecture.estimate.reusedMs) }) }}
            </p>
            <p v-if="lecture.isPolishEnabled" class="text-xs text-muted-foreground">{{ $t("forkLecture.estimateFromDuration") }}</p>
            <p v-if="lecture.estimate.hasUnknownPrice" class="text-xs text-muted-foreground">{{ $t("forkLecture.unknownPriceNote") }}</p>
            <p v-if="lecture.estimate.polishWillThink" class="text-xs text-warning">{{ $t("forkLecture.thinkingNote") }}</p>
          </template>
        </div>

        <!-- 預估與開始：捲動時固定在視窗底部，大批檔案也不用捲到最下面才看得到金額 -->
        <div
          class="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-b-xl border-t border-border bg-card px-4 py-3"
          data-testid="lecture-action-bar"
        >
          <p v-if="hasNothingToRun" class="text-sm text-muted-foreground" data-testid="lecture-nothing">
            {{ $t("forkLecture.nothingToRun") }}
          </p>
          <div v-else class="min-w-0" data-testid="lecture-estimate">
            <p class="text-sm font-medium tabular-nums">
              {{ $t("forkLecture.estimateTotal") }} {{ money(lecture.estimate.hasUnknownPrice && lecture.estimate.total === 0 ? null : lecture.estimate.total) }}
            </p>
            <p class="text-xs text-muted-foreground tabular-nums">
              {{ $t("forkLecture.estimateStt") }} {{ money(lecture.estimate.stt) }}<template v-if="lecture.isPolishEnabled">，{{ $t("forkLecture.estimatePolish") }} {{ money(lecture.estimate.polish) }}</template>
            </p>
          </div>

          <div class="ml-auto flex flex-col items-end gap-1">
            <div class="flex flex-wrap justify-end gap-2">
              <template v-if="lecture.isRunning && lecture.runState?.phase !== 'preview'">
                <span class="flex items-center gap-2 text-sm text-muted-foreground tabular-nums">
                  <Loader2 class="h-4 w-4 animate-spin" aria-hidden="true" />{{ runText }}
                </span>
                <Button variant="outline" @click="lecture.stop()">
                  <Square class="mr-1 h-4 w-4" />{{ $t("forkLecture.stop") }}
                </Button>
              </template>
              <template v-else>
                <Button
                  v-if="firstPreviewable"
                  variant="outline"
                  :disabled="lecture.isRunning"
                  :title="firstPreviewable.name"
                  data-testid="lecture-preview-first"
                  @click="previewFileId = firstPreviewable.id"
                >
                  <ScanText class="mr-1 h-4 w-4" />{{ previewFirstLabel }}
                </Button>
                <Button v-if="!hasNothingToRun" data-testid="lecture-start" :disabled="!canStart" @click="handleStart">
                  <RotateCcw v-if="isOnlyRetry" class="mr-1 h-4 w-4" />
                  <Play v-else class="mr-1 h-4 w-4" />
                  {{ startLabel }}
                </Button>
              </template>
            </div>
            <p v-if="lecture.isDecoding" class="text-xs text-muted-foreground">{{ $t("forkLecture.decodingWait") }}</p>
          </div>
        </div>
      </Card>
    </template>

    <LecturePreviewDialog :file-id="previewFileId" @close="previewFileId = null" />
    <LectureResultSheet :file-id="resultFileId" @close="resultFileId = null" />

    <AlertDialog :open="deleteTarget !== null" @update:open="(open: boolean) => { if (!open) deleteTarget = null }">
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {{ deleteTarget === "all" ? $t("forkLecture.clearSavedTitle") : $t("forkLecture.removeSavedTitle") }}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {{ deleteTarget === "all"
              ? $t("forkLecture.clearSavedBody", { count: lecture.savedFileCount })
              : $t("forkLecture.removeSavedBody", { name: deleteTargetFile?.name ?? "" }) }}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{{ $t("forkLecture.cancel") }}</AlertDialogCancel>
          <Button variant="destructive" data-testid="lecture-confirm-delete" @click="confirmDelete">
            <Trash2 class="mr-1 h-4 w-4" />{{ $t("forkLecture.confirmDelete") }}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <AlertDialog :open="isConfirmOpen" @update:open="isConfirmOpen = $event">
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{{ $t("forkLecture.confirmTitle") }}</AlertDialogTitle>
          <AlertDialogDescription class="space-y-2">
            <span class="block tabular-nums">
              {{ $t("forkLecture.confirmBody", {
                count: lecture.estimate.fileCount,
                duration: clock(lecture.estimate.durationMs),
                amount: money(lecture.estimate.total),
              }) }}
            </span>
            <span class="block">
              {{ $t("forkLecture.confirmModels", {
                stt: lecture.modelDisplayName(lecture.sttModelId),
                llm: lecture.isPolishEnabled ? lecture.modelDisplayName(lecture.llmModelId) : $t("forkLecture.polishOff"),
              }) }}
            </span>
            <span v-if="lecture.estimate.hasUnknownPrice" class="block">{{ $t("forkLecture.confirmUnknown") }}</span>
            <span v-if="firstPreviewable" class="block">{{ $t("forkLecture.confirmPreviewHint") }}</span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{{ $t("forkLecture.cancel") }}</AlertDialogCancel>
          <Button v-if="firstPreviewable" variant="outline" @click="previewFirstFromConfirm">
            <ScanText class="mr-1 h-4 w-4" />{{ previewFirstLabel }}
          </Button>
          <AlertDialogAction data-testid="lecture-confirm-start" @click="runBatch">{{ $t("forkLecture.confirmStart") }}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
</template>
