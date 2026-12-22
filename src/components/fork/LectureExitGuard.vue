<script setup lang="ts">
// 音檔還在轉錄時，關閉 App 或安裝更新前先問。
// 同意之後先停止、等已經送出的段回來存好，再真的關閉或更新：送出的段已經要付錢，直接關掉就白付了。
// 關閉的要求由 Rust 攔下（plugins/fork_exit_guard.rs）再送過來；更新由 MainApp 呼叫 confirm。
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { Loader2 } from "lucide-vue-next";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { FORK_QUIT_REQUESTED, listenToEvent } from "../../composables/useTauriEvents";
import { useForkLectureStore } from "../../stores/useForkLectureStore";

type ExitReason = "quit" | "update";

const lecture = useForkLectureStore();
const reason = ref<ExitReason | null>(null);
const isWaiting = ref(false);
let answer: ((isConfirmed: boolean) => void) | null = null;
let unlistenQuit: UnlistenFn | null = null;

const titleKey = computed(() => {
  if (isWaiting.value) return "forkLecture.exit.waitingTitle";
  return reason.value === "update" ? "forkLecture.exit.updateTitle" : "forkLecture.exit.quitTitle";
});

watch(() => lecture.isRunning, (isRunning) => void lecture.setExitGuard(isRunning), { immediate: true });

function settle(isConfirmed: boolean) {
  const resolve = answer;
  answer = null;
  reason.value = null;
  isWaiting.value = false;
  resolve?.(isConfirmed);
}

/** 可以關閉或更新了就回傳 true；沒有在轉錄時不問 */
async function confirm(nextReason: ExitReason): Promise<boolean> {
  if (lecture.isRunning) {
    settle(false);
    const isConfirmed = await new Promise<boolean>((resolve) => {
      answer = resolve;
      reason.value = nextReason;
    });
    if (!isConfirmed) return false;
  }
  await lecture.setExitGuard(false);
  return true;
}

async function stopThenLeave() {
  const current = answer;
  isWaiting.value = true;
  await lecture.stopAndWait();
  // 等的時候按了「不等了」：已經回答過
  if (answer === current) settle(true);
}

/** Escape 等同「繼續轉錄」；已經在停止就不理會 */
function handleOpenChange(isOpen: boolean) {
  if (!isOpen && !isWaiting.value) settle(false);
}

onMounted(async () => {
  unlistenQuit = await listenToEvent(FORK_QUIT_REQUESTED, async () => {
    if (isWaiting.value || reason.value === "quit") return;
    if (await confirm("quit")) await lecture.quitApp();
  });
});

onUnmounted(() => unlistenQuit?.());

defineExpose({ confirm });
</script>

<template>
  <AlertDialog :open="reason !== null" @update:open="handleOpenChange">
    <AlertDialogContent data-testid="lecture-exit-guard">
      <AlertDialogHeader>
        <AlertDialogTitle class="flex items-center gap-2">
          <Loader2 v-if="isWaiting" class="h-4 w-4 animate-spin" aria-hidden="true" />{{ $t(titleKey) }}
        </AlertDialogTitle>
        <AlertDialogDescription>
          {{ $t(isWaiting ? "forkLecture.exit.waitingBody" : "forkLecture.exit.body") }}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <Button v-if="isWaiting" variant="outline" data-testid="lecture-exit-now" @click="settle(true)">
          {{ $t("forkLecture.exit.now") }}
        </Button>
        <template v-else>
          <Button variant="outline" data-testid="lecture-exit-keep" @click="settle(false)">
            {{ $t("forkLecture.exit.keepGoing") }}
          </Button>
          <Button data-testid="lecture-exit-stop" @click="stopThenLeave">
            {{ $t(reason === "update" ? "forkLecture.exit.stopAndUpdate" : "forkLecture.exit.stopAndQuit") }}
          </Button>
        </template>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
</template>
