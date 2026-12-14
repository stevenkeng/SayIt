<script lang="ts">
export interface LectureRowStatusValue {
  text: string;
  kind: "muted" | "busy" | "done" | "warning" | "failed";
}
</script>

<script setup lang="ts">
// 檔案清單一列的狀態：完成、失敗、保留原文用標籤；進行中和一般狀態用灰字
import { Loader2 } from "lucide-vue-next";
import { Badge } from "@/components/ui/badge";

defineProps<{ status: LectureRowStatusValue }>();
</script>

<template>
  <Badge v-if="status.kind === 'failed'" variant="destructive">{{ status.text }}</Badge>
  <Badge v-else-if="status.kind === 'done'" variant="secondary">{{ status.text }}</Badge>
  <Badge v-else-if="status.kind === 'warning'" variant="outline" class="text-warning">{{ status.text }}</Badge>
  <span v-else class="flex items-center gap-1.5 text-sm text-muted-foreground tabular-nums">
    <Loader2 v-if="status.kind === 'busy'" class="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
    {{ status.text }}
  </span>
</template>
