<script setup lang="ts">
// Fork：歷史紀錄選了 2 段以上時，浮在清單底部
import { useI18n } from "vue-i18n";
import { AudioLines, X } from "lucide-vue-next";
import { Button } from "@/components/ui/button";
import { formatDuration } from "../../lib/formatUtils";

defineProps<{
  count: number;
  durationMs: number;
}>();

const emit = defineEmits<{
  compare: [];
  clear: [];
}>();

const { t } = useI18n();
</script>

<template>
  <div
    class="flex items-center gap-3 rounded-lg border border-border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-lg"
    data-testid="fork-selection-bar"
  >
    <div class="min-w-0 flex-1">
      <p class="truncate font-medium">{{ t("forkCompare.selectedCount", { count, duration: formatDuration(durationMs) }) }}</p>
      <p class="truncate text-xs text-muted-foreground">{{ t("forkCompare.selectHint") }}</p>
    </div>
    <Button size="sm" data-testid="fork-compare-open" @click="emit('compare')">
      <AudioLines class="h-3.5 w-3.5" />
      {{ t("forkCompare.compare") }}
    </Button>
    <Button size="icon" variant="ghost" class="h-8 w-8" :aria-label="t('forkCompare.clearSelection')" @click="emit('clear')">
      <X class="h-4 w-4" />
    </Button>
  </div>
</template>
