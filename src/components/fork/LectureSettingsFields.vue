<script setup lang="ts">
// 音檔轉錄的共用設定：語音模型、潤稿開關與模型、課程資訊。頁面和試聽對話框共用，改哪邊都是同一組設定。
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useForkLectureStore } from "../../stores/useForkLectureStore";
import { useLectureFormat } from "../../composables/useLectureFormat";

defineProps<{ disabled: boolean; idPrefix: string }>();

const lecture = useForkLectureStore();
const { priceText } = useLectureFormat();
</script>

<template>
  <div class="grid gap-x-6 gap-y-4 md:grid-cols-2">
    <div class="space-y-2">
      <div class="flex h-6 items-center">
        <Label :for="`${idPrefix}-stt`">{{ $t("forkLecture.sttModel") }}</Label>
      </div>
      <Select :model-value="lecture.sttModelId" :disabled="disabled" @update:model-value="lecture.setSttModel(String($event))">
        <SelectTrigger :id="`${idPrefix}-stt`" class="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem v-for="option in lecture.sttOptionList" :key="option.id" :value="option.id" :disabled="!option.hasKey">
            {{ option.displayName }}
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
      <div class="flex h-6 items-center justify-between gap-2">
        <Label :for="`${idPrefix}-llm`">{{ $t("forkLecture.llmModel") }}</Label>
        <div class="flex items-center gap-2">
          <Label :for="`${idPrefix}-polish`" class="text-xs font-normal text-muted-foreground">
            {{ lecture.isPolishEnabled ? $t("forkLecture.polishOn") : $t("forkLecture.polishOff") }}
          </Label>
          <Switch
            :id="`${idPrefix}-polish`"
            :model-value="lecture.isPolishEnabled"
            :disabled="disabled"
            @update:model-value="lecture.setPolishEnabled(Boolean($event))"
          />
        </div>
      </div>
      <Select
        :model-value="lecture.llmModelId"
        :disabled="disabled || !lecture.isPolishEnabled"
        @update:model-value="lecture.setLlmModel(String($event))"
      >
        <SelectTrigger :id="`${idPrefix}-llm`" class="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem v-for="option in lecture.llmOptionList" :key="option.id" :value="option.id" :disabled="!option.hasKey">
            {{ option.displayName }}
            <template #extra>
              <span class="ml-2 text-xs text-muted-foreground">
                {{ option.hasKey ? priceText(option.price) : $t("forkCompare.noKey") }}
              </span>
            </template>
          </SelectItem>
        </SelectContent>
      </Select>
      <p class="text-xs text-muted-foreground">{{ $t("forkLecture.polishHint") }}</p>
    </div>

    <div v-if="lecture.isPolishEnabled" class="space-y-2 md:col-span-2">
      <Label :for="`${idPrefix}-course`">{{ $t("forkLecture.courseInfo") }}</Label>
      <Input
        :id="`${idPrefix}-course`"
        :model-value="lecture.courseInfo"
        :placeholder="$t('forkLecture.courseInfoPlaceholder')"
        :disabled="disabled"
        @update:model-value="lecture.setCourseInfo(String($event))"
      />
    </div>
  </div>
</template>
