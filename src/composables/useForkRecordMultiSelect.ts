// Fork：歷史紀錄多選，規則同 Finder。
// - 一般點擊：單選（交給原本的選取），清掉多選
// - ⌘／Ctrl 點擊：加入或移除一列；⇧ 點擊：從上次點的那列選到這列
// - ⇧↑／⇧↓：延伸範圍；⌘A／Ctrl+A：選全部已載入的列；Esc：回到單選
import { computed, ref, type Ref } from "vue";

export interface ModifierState {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
}

export interface MultiSelectKeyResult {
  handled: boolean;
  /** 焦點要移到的列（⇧↑／⇧↓） */
  focusId?: string;
}

export function useForkRecordMultiSelect(orderedIdList: Ref<string[]>) {
  const selectedIdList = ref<string[]>([]);
  let anchorId: string | null = null;

  // 列表重抓或刪除後，不在列表裡的 id 不算
  const effectiveIdList = computed(() => {
    const present = new Set(orderedIdList.value);
    return selectedIdList.value.filter((id) => present.has(id));
  });
  const effectiveIdSet = computed(() => new Set(effectiveIdList.value));
  const isMulti = computed(() => effectiveIdList.value.length >= 2);

  function isSelected(id: string): boolean {
    return isMulti.value && effectiveIdSet.value.has(id);
  }

  /** 錨點那列被刪掉或篩掉時，從目前那列重新開始 */
  function validAnchor(fallbackId: string): string {
    if (anchorId === null || !orderedIdList.value.includes(anchorId)) anchorId = fallbackId;
    return anchorId;
  }

  function clear() {
    selectedIdList.value = [];
    anchorId = null;
  }

  function rangeBetween(fromId: string, toId: string): string[] {
    const list = orderedIdList.value;
    const from = list.indexOf(fromId);
    const to = list.indexOf(toId);
    if (from < 0 || to < 0) return [toId];
    const [start, end] = from <= to ? [from, to] : [to, from];
    return list.slice(start, end + 1);
  }

  /** 回傳 true＝多選處理了這次點擊，原本的單選與抽屜不要動 */
  function handleClick(id: string, event: ModifierState, currentId: string | null): boolean {
    const isToggle = event.metaKey || event.ctrlKey;
    if (event.shiftKey) {
      selectedIdList.value = rangeBetween(validAnchor(currentId ?? id), id);
      return true;
    }
    if (isToggle) {
      const base = isMulti.value ? [...effectiveIdList.value] : currentId ? [currentId] : [];
      const index = base.indexOf(id);
      if (index >= 0) base.splice(index, 1);
      else base.push(id);
      selectedIdList.value = base;
      anchorId = id;
      return true;
    }
    anchorId = id;
    selectedIdList.value = [];
    return false;
  }

  function handleKeydown(event: KeyboardEvent, currentId: string | null): MultiSelectKeyResult {
    if (event.isComposing) return { handled: false };
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "a") {
      selectedIdList.value = [...orderedIdList.value];
      anchorId = currentId;
      return { handled: true };
    }
    if (event.key === "Escape" && isMulti.value) {
      clear();
      return { handled: true };
    }
    if (event.shiftKey && !event.metaKey && !event.ctrlKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const list = orderedIdList.value;
      if (list.length === 0) return { handled: true };
      const from = currentId ? list.indexOf(currentId) : -1;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = Math.max(0, Math.min(list.length - 1, (from < 0 ? 0 : from) + delta));
      const focusId = list[next];
      selectedIdList.value = rangeBetween(validAnchor(currentId ?? focusId), focusId);
      return { handled: true, focusId };
    }
    return { handled: false };
  }

  return {
    selectedIdList: effectiveIdList,
    isMulti,
    isSelected,
    selectedIdSet: effectiveIdSet,
    handleClick,
    handleKeydown,
    clear,
  };
}
