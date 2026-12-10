<script setup lang="ts">
// Fork：比較模型的結果。每段錄音一列卡片；標出「不好」的、揭曉名稱、套用。
import { onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, Check, Loader2, Pause, Play, RefreshCw, ThumbsDown } from "lucide-vue-next";
import { useForkModelCompareStore, type CompareClip } from "../../stores/useForkModelCompareStore";
import type { CompareCard, CompareWarning } from "../../lib/forkModelCompare";
import { extractErrorMessage } from "../../lib/errorUtils";
import { useFeedbackMessage } from "../../composables/useFeedbackMessage";
import { formatDuration } from "../../lib/formatUtils";
import { captureError } from "../../lib/sentry";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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

const emit = defineEmits<{
  back: [];
  close: [];
}>();

const { t, locale } = useI18n();
const store = useForkModelCompareStore();
const feedback = useFeedbackMessage();

const applyAllTarget = ref<{ modelId: string; displayName: string; count: number } | null>(null);

// ── 播放：同時只有一段 ──
const playingClipId = ref<string | null>(null);
let currentAudio: HTMLAudioElement | null = null;
let currentBlobUrl: string | null = null;

function stopPlayback() {
  currentAudio?.pause();
  currentAudio = null;
  if (currentBlobUrl) URL.revokeObjectURL(currentBlobUrl);
  currentBlobUrl = null;
  playingClipId.value = null;
}

async function togglePlayback(clip: CompareClip) {
  if (playingClipId.value === clip.id) {
    stopPlayback();
    return;
  }
  stopPlayback();
  playingClipId.value = clip.id;
  try {
    const raw = await invoke<number[]>("read_recording_file", { id: clip.id });
    if (playingClipId.value !== clip.id) return;
    currentBlobUrl = URL.createObjectURL(new Blob([new Uint8Array(raw)], { type: "audio/wav" }));
    const audio = new Audio(currentBlobUrl);
    currentAudio = audio;
    audio.addEventListener("ended", stopPlayback);
    audio.addEventListener("error", stopPlayback);
    await audio.play();
  } catch (err) {
    stopPlayback();
    captureError(err, { source: "stt-compare", step: "play-recording" });
  }
}

onBeforeUnmount(stopPlayback);

// ── 顯示 ──

function formatClipTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString(locale.value, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatSeconds(ms: number | undefined): string {
  return t("forkCompare.seconds", { seconds: ((ms ?? 0) / 1000).toFixed(1) });
}

const WARNING_TEXT_KEY: Record<CompareWarning, string> = {
  empty: "forkCompare.warningEmpty",
  hallucination: "forkCompare.warningHallucination",
  changedMeaning: "forkCompare.warningChangedMeaning",
};

function isApplied(clipId: string, card: CompareCard): boolean {
  const applied = store.appliedModelByClip[clipId];
  return !!applied && card.modelIdList.includes(applied);
}

// ── 動作 ──

async function handleSetAsMine(modelId: string, displayName: string) {
  try {
    await store.setAsMyModel(modelId);
    feedback.show("success", t("forkCompare.setAsMineDone", { name: displayName }));
  } catch (err) {
    captureError(err, { source: "stt-compare", step: "set-model" });
    feedback.show("error", extractErrorMessage(err));
  }
}

function askApplyAll(modelId: string, displayName: string) {
  applyAllTarget.value = { modelId, displayName, count: store.countApplicable(modelId) };
}

async function confirmApplyAll() {
  const target = applyAllTarget.value;
  applyAllTarget.value = null;
  if (!target) return;
  const count = await store.applyAll(target.modelId);
  feedback.show("success", t("forkCompare.applyAllDone", { count }));
}
</script>

<template>
  <DialogHeader>
    <DialogTitle>{{ t("forkCompare.resultsTitle") }}</DialogTitle>
    <DialogDescription>{{ t(store.kind === "stt" ? "forkCompare.hint" : "forkCompare.hintCleanup") }}</DialogDescription>
  </DialogHeader>

  <div class="flex items-center gap-3 text-sm">
    <span class="tabular-nums text-muted-foreground" data-testid="fork-compare-progress">
      {{ t("forkCompare.progress", store.progress) }}
    </span>
    <Loader2 v-if="store.isRunning" class="h-4 w-4 animate-spin text-muted-foreground" />
    <Button v-if="store.isRunning" size="sm" variant="outline" @click="store.stop()">{{ t("forkCompare.stop") }}</Button>
    <span class="flex-1" />
    <Button v-if="!store.isRunning" size="sm" variant="ghost" @click="emit('back')">{{ t("forkCompare.back") }}</Button>
  </div>

  <div class="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
    <section
      v-for="clip in store.clipList"
      :key="clip.id"
      class="space-y-2 rounded-lg border border-border p-3"
      :data-clip-id="clip.id"
    >
      <div class="flex items-center gap-2">
        <Button
          v-if="clip.audioFilePath"
          size="icon"
          variant="secondary"
          class="h-7 w-7 rounded-full"
          :aria-label="playingClipId === clip.id ? t('forkCompare.pause') : t('forkCompare.play')"
          @click="togglePlayback(clip)"
        >
          <Pause v-if="playingClipId === clip.id" class="h-3.5 w-3.5" />
          <Play v-else class="h-3.5 w-3.5" />
        </Button>
        <span class="text-sm font-medium tabular-nums">{{ formatClipTime(clip.timestamp) }}</span>
        <span v-if="clip.durationMs > 0" class="text-xs text-muted-foreground tabular-nums">{{ formatDuration(clip.durationMs) }}</span>
      </div>
      <p v-if="clip.savedRawText" class="text-xs text-muted-foreground">
        {{ t("forkCompare.savedText") }}：{{ clip.savedRawText }}
      </p>

      <div class="grid gap-2 md:grid-cols-2">
        <div
          v-for="card in store.cardListByClip[clip.id]"
          :key="card.modelIdList.join('|')"
          class="flex flex-col gap-1.5 rounded-md border p-2.5"
          :class="store.isRejected(clip.id, card) ? 'border-destructive/40 bg-destructive/5' : 'border-border'"
          data-testid="fork-compare-card"
        >
          <div class="flex items-center gap-2 text-xs">
            <span class="font-semibold">{{ store.cardLabel(clip.id, card) }}</span>
            <span v-if="!store.isBlind && card.cell.status === 'done'" class="text-muted-foreground tabular-nums">
              {{ formatSeconds(card.cell.durationMs) }}
            </span>
            <Badge v-if="card.cell.warning" variant="outline" class="gap-1">
              <AlertTriangle class="h-3 w-3" />
              {{ t(WARNING_TEXT_KEY[card.cell.warning]) }}
            </Badge>
            <Badge v-if="isApplied(clip.id, card)" variant="secondary" class="gap-1">
              <Check class="h-3 w-3" />
              {{ t("forkCompare.applied") }}
            </Badge>
          </div>

          <p v-if="card.cell.status === 'queued'" class="text-sm text-muted-foreground">{{ t("forkCompare.queued") }}</p>
          <p v-else-if="card.cell.status === 'running'" class="flex items-center gap-1.5 text-sm text-muted-foreground">
            <Loader2 class="h-3.5 w-3.5 animate-spin" />
            {{ t("forkCompare.running") }}
          </p>
          <div v-else-if="card.cell.status === 'failed'" class="flex items-start gap-2">
            <p class="min-w-0 flex-1 text-sm text-destructive" :title="card.cell.errorDetail">{{ card.cell.errorMessage }}</p>
            <Button
              size="sm"
              variant="outline"
              class="h-7 gap-1 px-2 text-xs"
              :disabled="store.isRunning"
              @click="store.retryCell(clip.id, card.modelIdList[0])"
            >
              <RefreshCw class="h-3 w-3" />
              {{ t("forkCompare.retry") }}
            </Button>
          </div>
          <p
            v-else
            class="whitespace-pre-wrap text-sm select-text"
            :class="{ 'text-muted-foreground line-through decoration-destructive/40': store.isRejected(clip.id, card) }"
          >
            {{ card.cell.text }}
          </p>

          <div v-if="card.cell.status === 'done' && card.cell.text" class="flex gap-1.5">
            <Button
              size="sm"
              :variant="store.isRejected(clip.id, card) ? 'destructive' : 'outline'"
              class="h-7 gap-1 px-2 text-xs"
              :aria-pressed="store.isRejected(clip.id, card)"
              data-testid="fork-compare-reject"
              @click="store.toggleRejected(clip.id, card)"
            >
              <ThumbsDown class="h-3 w-3" />
              {{ t("forkCompare.reject") }}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              class="h-7 px-2 text-xs"
              :disabled="store.isApplying || isApplied(clip.id, card)"
              @click="store.apply(clip.id, card.modelIdList[0])"
            >
              {{ t("forkCompare.useThis") }}
            </Button>
          </div>
        </div>
      </div>
      <p v-if="store.applyErrorByClip[clip.id]" role="alert" class="text-xs text-destructive">
        {{ t(store.applyErrorByClip[clip.id]) }}
      </p>
    </section>
  </div>

  <div class="space-y-2 border-t border-border pt-3" data-testid="fork-compare-summary">
    <div class="flex items-center gap-3 text-sm">
      <span class="text-muted-foreground">{{ t("forkCompare.marked", { marked: store.markedClipCount, total: store.clipList.length }) }}</span>
      <span class="flex-1" />
      <Button v-if="store.isBlind" size="sm" data-testid="fork-compare-reveal" @click="store.reveal()">
        {{ t("forkCompare.reveal") }}
      </Button>
      <Button v-else size="sm" variant="outline" @click="emit('close')">{{ t("forkCompare.close") }}</Button>
    </div>
    <div v-if="!store.isBlind" class="max-h-48 space-y-1 overflow-y-auto">
      <div
        v-for="row in store.summaryList"
        :key="row.modelId"
        class="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-1 text-sm hover:bg-accent"
      >
        <span class="min-w-0 basis-full truncate font-medium sm:basis-0 sm:flex-1">{{ row.displayName }}</span>
        <Badge v-if="row.isCurrent" variant="secondary">{{ t("forkCompare.current") }}</Badge>
        <span class="whitespace-nowrap tabular-nums sm:w-20 sm:text-right" :class="row.rejects > 0 ? 'text-destructive' : ''">
          {{ t("forkCompare.summaryRejects", { count: row.rejects }) }}
        </span>
        <span class="whitespace-nowrap text-xs text-muted-foreground tabular-nums sm:w-24 sm:text-right">
          {{ row.averageSeconds === null ? "" : t("forkCompare.summaryAverage", { seconds: row.averageSeconds.toFixed(1) }) }}
        </span>
        <span class="whitespace-nowrap text-xs text-destructive tabular-nums sm:w-14 sm:text-right">
          {{ row.failedCount > 0 ? t("forkCompare.summaryFailed", { count: row.failedCount }) : "" }}
        </span>
        <span class="flex flex-1 justify-end gap-1 sm:flex-none">
          <Button size="sm" variant="outline" class="h-7 px-2 text-xs" :disabled="row.isCurrent" @click="handleSetAsMine(row.modelId, row.displayName)">
            {{ t("forkCompare.setAsMine") }}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            class="h-7 px-2 text-xs"
            :disabled="store.isRunning || store.isApplying || store.countApplicable(row.modelId) === 0"
            @click="askApplyAll(row.modelId, row.displayName)"
          >
            {{ t("forkCompare.applyAll") }}
          </Button>
        </span>
      </div>
    </div>
  </div>

  <AlertDialog :open="applyAllTarget !== null" @update:open="(open) => { if (!open) applyAllTarget = null; }">
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {{ t("forkCompare.applyAllTitle", { name: applyAllTarget?.displayName ?? "", count: applyAllTarget?.count ?? 0 }) }}
        </AlertDialogTitle>
        <AlertDialogDescription>
          {{ t(store.kind === "stt" ? "forkCompare.applyAllDescription" : "forkCompare.applyAllDescriptionCleanup") }}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>{{ t("forkCompare.cancel") }}</AlertDialogCancel>
        <AlertDialogAction @click="confirmApplyAll">{{ t("forkCompare.applyAllConfirm") }}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
</template>
