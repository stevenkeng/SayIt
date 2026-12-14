<script setup lang="ts">
// Fork：上課錄音檔轉錄。狀態與流程在 stores/useForkLectureStore.ts。
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Copy, Download, FileAudio, Loader2, RotateCcw, Sparkles, Square, Trash2, Play } from "lucide-vue-next";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useForkLectureStore } from "../stores/useForkLectureStore";
import type { CompareModelOption, CompareModelPrice } from "../stores/useForkModelCompareStore";
import { useFeedbackMessage } from "../composables/useFeedbackMessage";

const { t } = useI18n();
const lecture = useForkLectureStore();
const feedback = useFeedbackMessage();
const activeTab = ref<"raw" | "polished">("raw");

// 設定（含金鑰）在主視窗掛載之後才載入：哪些模型有金鑰一改變就重新預選；使用者選過的模型存在 localStorage，不會被換掉
watch(
  () => [...lecture.sttOptionList, ...lecture.llmOptionList].filter((option) => option.hasKey).map((option) => option.id).join(","),
  () => lecture.initModels(),
  { immediate: true },
);

const fileName = computed(() => lecture.sourcePath.split(/[\\/]/).pop() ?? "");
const isBusy = computed(() => lecture.isPreparing || lecture.isTranscribing || lecture.isPolishing);

function clock(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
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

function optionLabel(option: CompareModelOption): string {
  return option.displayName;
}

/** null＝價格未知 */
function money(cost: number | null): string {
  if (cost === null) return t("forkCompare.priceUnknown");
  if (cost === 0) return "US$0";
  return cost < 0.01 ? "< US$0.01" : `US$${cost.toFixed(2)}`;
}

const estimateTotal = computed(() => {
  const { stt, polish } = lecture.estimate;
  return (stt ?? 0) + (polish ?? 0);
});
const estimateHasUnknown = computed(() => lecture.estimate.stt === null || lecture.estimate.polish === null);

const actualTotal = computed(() => (lecture.actualCost.stt ?? 0) + (lecture.actualCost.polish ?? 0));
const actualHasUnknown = computed(() => lecture.actualCost.stt === null || lecture.actualCost.polish === null);
const hasActualCost = computed(
  () => lecture.transcribeProgress.done > 0 || lecture.segmentList.some((segment) => segment.status !== "queued"),
);

const prepareText = computed(() => {
  const progress = lecture.prepareProgress;
  if (!progress) return t("forkLecture.preparingNoTotal", { processed: "0:00" });
  if (progress.stage === "converting") return t("forkLecture.converting");
  return progress.totalMs
    ? t("forkLecture.preparing", { processed: clock(progress.processedMs), total: clock(progress.totalMs) })
    : t("forkLecture.preparingNoTotal", { processed: clock(progress.processedMs) });
});

const canStart = computed(
  () =>
    !!lecture.prepared &&
    !isBusy.value &&
    lecture.sttModelId !== "" &&
    lecture.partList.some((part) => part.status === "queued" || part.status === "failed"),
);

const wasStopped = computed(
  () =>
    !isBusy.value &&
    lecture.transcribeProgress.done > 0 &&
    lecture.partList.some((part) => part.status === "queued") &&
    !lecture.transcribeError,
);

const polishCanResume = computed(
  () =>
    !isBusy.value &&
    lecture.segmentList.length > 0 &&
    lecture.segmentList.some((segment) => segment.status === "queued" || segment.status === "fallback"),
);

async function run(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    feedback.show("error", error instanceof Error ? error.message : String(error));
  }
}

async function handleCopy(kind: "raw" | "polished") {
  await run(async () => {
    await lecture.copyText(kind);
    feedback.show("success", t("forkLecture.copied"));
  });
}

async function handleExport(kind: "raw" | "polished") {
  try {
    const path = await lecture.exportText(kind);
    if (path) feedback.show("success", t("forkLecture.exported", { path }));
  } catch (error) {
    feedback.show("error", t("forkLecture.errors.exportFailed", { detail: error instanceof Error ? error.message : String(error) }));
  }
}

async function handleStartPolish() {
  activeTab.value = "polished";
  await run(() => lecture.startPolish());
}
</script>

<template>
  <div class="mx-auto max-w-5xl space-y-4 p-4 sm:p-6">
    <p class="text-sm text-muted-foreground">{{ $t("forkLecture.description") }}</p>

    <!-- 音檔 -->
    <Card>
      <CardContent class="space-y-3 pt-6">
        <div v-if="!lecture.sourcePath" class="flex flex-wrap items-center gap-3">
          <Button data-testid="lecture-pick" @click="run(() => lecture.pickFile())">
            <FileAudio class="mr-1 h-4 w-4" />{{ $t("forkLecture.pickFile") }}
          </Button>
        </div>

        <div v-else class="flex flex-wrap items-start justify-between gap-3">
          <div class="min-w-0 space-y-1">
            <p class="truncate font-medium text-foreground" :title="lecture.sourcePath">{{ fileName }}</p>
            <p v-if="lecture.isPreparing" class="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 class="h-4 w-4 animate-spin" />{{ prepareText }}
            </p>
            <p v-else-if="lecture.prepared" class="text-sm text-muted-foreground">
              {{ $t("forkLecture.fileInfo", { duration: clock(lecture.prepared.durationMs), count: lecture.prepared.chunks.length }) }}
            </p>
            <p v-if="lecture.prepared?.isTruncated" class="text-sm text-warning">
              {{ $t("forkLecture.truncated", { duration: clock(lecture.prepared.durationMs) }) }}
            </p>
          </div>
          <div class="flex flex-wrap gap-2">
            <Button v-if="lecture.isPreparing" variant="outline" size="sm" @click="run(() => lecture.cancelPrepare())">
              {{ $t("forkLecture.cancel") }}
            </Button>
            <template v-else>
              <Button variant="outline" size="sm" :disabled="isBusy" @click="run(() => lecture.pickFile())">
                <FileAudio class="mr-1 h-4 w-4" />{{ $t("forkLecture.changeFile") }}
              </Button>
              <Button variant="ghost" size="sm" :disabled="isBusy" @click="run(() => lecture.clear())">
                <Trash2 class="mr-1 h-4 w-4" />{{ $t("forkLecture.clear") }}
              </Button>
            </template>
          </div>
        </div>

        <p v-if="lecture.prepareError" role="alert" class="text-sm text-destructive">{{ lecture.prepareError }}</p>
      </CardContent>
    </Card>

    <!-- 模型與費用 -->
    <Card v-if="lecture.prepared">
      <CardContent class="space-y-5 pt-6">
        <div class="grid gap-4 md:grid-cols-2">
          <div class="space-y-2">
            <Label for="lecture-stt-model">{{ $t("forkLecture.sttModel") }}</Label>
            <Select
              :model-value="lecture.sttModelId"
              :disabled="isBusy"
              @update:model-value="lecture.setSttModel(String($event))"
            >
              <SelectTrigger id="lecture-stt-model" class="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem
                  v-for="option in lecture.sttOptionList"
                  :key="option.id"
                  :value="option.id"
                  :disabled="!option.hasKey"
                >
                  {{ optionLabel(option) }}
                  <template #extra>
                    <span class="ml-2 text-xs text-muted-foreground">
                      {{ option.hasKey ? priceText(option.price) : $t("forkCompare.noKey") }}
                    </span>
                  </template>
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div class="space-y-2">
            <div class="flex items-center gap-2">
              <Switch
                id="lecture-polish"
                :model-value="lecture.isPolishEnabled"
                :disabled="isBusy"
                @update:model-value="lecture.setPolishEnabled(Boolean($event))"
              />
              <Label for="lecture-polish">{{ $t("forkLecture.polishToggle") }}</Label>
            </div>
            <p class="text-xs text-muted-foreground">{{ $t("forkLecture.polishHint") }}</p>
          </div>
        </div>

        <div v-if="lecture.isPolishEnabled" class="grid gap-4 md:grid-cols-2">
          <div class="space-y-2">
            <Label for="lecture-llm-model">{{ $t("forkLecture.llmModel") }}</Label>
            <Select
              :model-value="lecture.llmModelId"
              :disabled="isBusy"
              @update:model-value="lecture.setLlmModel(String($event))"
            >
              <SelectTrigger id="lecture-llm-model" class="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem
                  v-for="option in lecture.llmOptionList"
                  :key="option.id"
                  :value="option.id"
                  :disabled="!option.hasKey"
                >
                  {{ optionLabel(option) }}
                  <template #extra>
                    <span class="ml-2 text-xs text-muted-foreground">
                      {{ option.hasKey ? priceText(option.price) : $t("forkCompare.noKey") }}
                    </span>
                  </template>
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div class="space-y-2">
            <Label for="lecture-course">{{ $t("forkLecture.courseInfo") }}</Label>
            <Textarea
              id="lecture-course"
              :model-value="lecture.courseInfo"
              :placeholder="$t('forkLecture.courseInfoPlaceholder')"
              :disabled="isBusy"
              rows="2"
              @update:model-value="lecture.setCourseInfo(String($event))"
            />
          </div>
        </div>

        <!-- 預估費用 -->
        <div class="rounded-md border border-border bg-muted/40 p-3 text-sm" data-testid="lecture-estimate">
          <p class="mb-2 font-medium text-foreground">{{ $t("forkLecture.estimateTitle") }}</p>
          <dl class="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1">
            <dt class="text-muted-foreground">{{ $t("forkLecture.estimateStt") }}</dt>
            <dd class="text-right tabular-nums">{{ money(lecture.estimate.stt) }}</dd>
            <template v-if="lecture.isPolishEnabled">
              <dt class="text-muted-foreground">{{ $t("forkLecture.estimatePolish") }}</dt>
              <dd class="text-right tabular-nums">{{ money(lecture.estimate.polish) }}</dd>
            </template>
            <dt class="font-medium">{{ $t("forkLecture.estimateTotal") }}</dt>
            <dd class="text-right font-medium tabular-nums">{{ money(estimateTotal) }}</dd>
          </dl>
          <p v-if="lecture.isPolishEnabled" class="mt-2 text-xs text-muted-foreground">
            {{ lecture.estimate.isFromTranscript ? $t("forkLecture.estimateFromTranscript") : $t("forkLecture.estimateFromDuration") }}
          </p>
          <p v-if="estimateHasUnknown" class="mt-1 text-xs text-muted-foreground">{{ $t("forkLecture.unknownPriceNote") }}</p>
          <p v-if="lecture.estimate.polishWillThink" class="mt-1 text-xs text-warning">{{ $t("forkLecture.thinkingNote") }}</p>
        </div>

        <div class="flex flex-wrap items-center gap-3">
          <Button v-if="!lecture.isTranscribing" data-testid="lecture-start" :disabled="!canStart" @click="run(() => lecture.startTranscription())">
            <template v-if="lecture.transcribeProgress.failed > 0">
              <RotateCcw class="mr-1 h-4 w-4" />{{ $t("forkLecture.retryFailed", { count: lecture.transcribeProgress.failed }) }}
            </template>
            <template v-else>
              <Play class="mr-1 h-4 w-4" />{{ $t("forkLecture.start") }}
            </template>
          </Button>
          <Button v-else variant="outline" @click="lecture.stop()">
            <Square class="mr-1 h-4 w-4" />{{ $t("forkLecture.stop") }}
          </Button>

          <span v-if="lecture.isTranscribing" class="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 class="h-4 w-4 animate-spin" />
            {{ $t("forkLecture.transcribing", { done: lecture.transcribeProgress.done, total: lecture.transcribeProgress.total }) }}
          </span>
          <span
            v-else-if="lecture.transcribeProgress.done === lecture.transcribeProgress.total && lecture.transcribeProgress.total > 0"
            class="text-sm text-muted-foreground"
          >
            {{ $t("forkLecture.transcribeDone", { total: lecture.transcribeProgress.total }) }}
          </span>
          <Badge v-if="lecture.transcribeProgress.failed > 0" variant="destructive">
            {{ $t("forkLecture.failedCount", { count: lecture.transcribeProgress.failed }) }}
          </Badge>
        </div>
        <p v-if="lecture.transcribeError" role="alert" class="text-sm text-destructive">{{ lecture.transcribeError }}</p>
        <p v-else-if="wasStopped" class="text-sm text-muted-foreground">{{ $t("forkLecture.stoppedNote") }}</p>
      </CardContent>
    </Card>

    <!-- 結果 -->
    <Card v-if="lecture.hasTranscript">
      <CardHeader class="pb-2">
        <CardTitle class="text-base">{{ fileName }}</CardTitle>
        <CardDescription v-if="hasActualCost" data-testid="lecture-actual">
          {{ $t("forkLecture.actualTitle") }}：{{ money(actualTotal) }}
          （{{ $t("forkLecture.estimateStt") }} {{ money(lecture.actualCost.stt) }}<template v-if="lecture.segmentList.length > 0">，{{ $t("forkLecture.estimatePolish") }} {{ money(lecture.actualCost.polish) }}</template>）
          <span class="block text-xs">{{ $t("forkLecture.actualNote") }}</span>
          <span v-if="actualHasUnknown" class="block text-xs">{{ $t("forkLecture.unknownPriceNote") }}</span>
          <span v-if="lecture.actualCost.requestsWithoutUsage > 0" class="block text-xs">
            {{ $t("forkLecture.actualMissingUsage", { count: lecture.actualCost.requestsWithoutUsage }) }}
          </span>
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Tabs v-model="activeTab">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <TabsList>
              <TabsTrigger value="raw">{{ $t("forkLecture.tabRaw") }}</TabsTrigger>
              <TabsTrigger value="polished">{{ $t("forkLecture.tabPolished") }}</TabsTrigger>
            </TabsList>
            <div
              v-if="activeTab === 'raw' || lecture.isPolishFinished"
              class="flex flex-wrap gap-2"
            >
              <Button variant="outline" size="sm" @click="handleCopy(activeTab)">
                <Copy class="mr-1 h-4 w-4" />{{ $t("forkLecture.copy") }}
              </Button>
              <Button variant="outline" size="sm" @click="handleExport(activeTab)">
                <Download class="mr-1 h-4 w-4" />{{ $t("forkLecture.export") }}
              </Button>
            </div>
          </div>

          <TabsContent value="raw" class="mt-3">
            <Textarea
              data-testid="lecture-raw"
              :model-value="lecture.rawTranscript"
              readonly
              class="h-[60vh] min-h-64 resize-y overflow-auto text-sm leading-relaxed field-sizing-fixed"
            />
          </TabsContent>

          <TabsContent value="polished" class="mt-3 space-y-3">
            <div class="flex flex-wrap items-center gap-3">
              <template v-if="lecture.isPolishing">
                <Button variant="outline" size="sm" @click="lecture.stop()">
                  <Square class="mr-1 h-4 w-4" />{{ $t("forkLecture.stop") }}
                </Button>
                <span class="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 class="h-4 w-4 animate-spin" />
                  {{ $t("forkLecture.polishing", { done: lecture.polishProgress.done, total: lecture.polishProgress.total }) }}
                </span>
              </template>
              <template v-else>
                <Button
                  size="sm"
                  :variant="lecture.segmentList.length === 0 ? 'default' : 'outline'"
                  :disabled="isBusy || !lecture.isPolishEnabled"
                  data-testid="lecture-polish-start"
                  @click="handleStartPolish"
                >
                  <Sparkles class="mr-1 h-4 w-4" />
                  {{ lecture.segmentList.length === 0 ? $t("forkLecture.polishStart") : $t("forkLecture.polishAgain") }}
                </Button>
                <Button v-if="polishCanResume" variant="outline" size="sm" @click="run(() => lecture.resumePolish())">
                  <RotateCcw class="mr-1 h-4 w-4" />{{ $t("forkLecture.polishResume") }}
                </Button>
                <span v-if="!lecture.isPolishEnabled" class="text-xs text-muted-foreground">{{ $t("forkLecture.polishHint") }}</span>
                <span v-else-if="lecture.isPolishFinished" class="text-sm text-muted-foreground">{{ $t("forkLecture.polishDone") }}</span>
              </template>
            </div>
            <p v-if="lecture.polishError" role="alert" class="text-sm text-destructive">{{ lecture.polishError }}</p>
            <p v-if="lecture.polishProgress.fallback > 0" class="text-sm text-warning">
              {{ $t("forkLecture.polishFallback", { count: lecture.polishProgress.fallback }) }}
            </p>
            <Textarea
              v-if="lecture.segmentList.length > 0"
              data-testid="lecture-polished"
              :model-value="lecture.polishedTranscript"
              readonly
              class="h-[60vh] min-h-64 resize-y overflow-auto text-sm leading-relaxed field-sizing-fixed"
            />
            <p v-else class="text-sm text-muted-foreground">{{ $t("forkLecture.polishNotYet") }}</p>
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>

    <transition name="fade">
      <p
        v-if="feedback.message.value !== ''"
        role="status"
        class="text-sm"
        :class="feedback.type.value === 'error' ? 'text-destructive' : 'text-muted-foreground'"
      >
        {{ feedback.message.value }}
      </p>
    </transition>
  </div>
</template>
