<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";

/**
 * A tag with a notice under it. The notice opens once the pointer has rested on the tag and closes once it has left
 * the tag and the notice. A click pins it open, which is how a touch screen or the keyboard opens it. Escape, or a
 * press outside, closes it.
 */
defineProps<{ id: string }>();

const root = ref<HTMLElement>();
const open = ref(false);
const pinned = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;

function hover(enter: boolean, e: PointerEvent) {
  if (e.pointerType === "touch" || pinned.value) return;
  clearTimeout(timer);
  timer = setTimeout(() => (open.value = enter), enter ? 120 : 150);
}

function toggle() {
  clearTimeout(timer);
  pinned.value = !pinned.value;
  open.value = pinned.value;
}

function close() {
  clearTimeout(timer);
  open.value = pinned.value = false;
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") close();
}

function onPress(e: PointerEvent) {
  if (!root.value?.contains(e.target as Node)) close();
}

onMounted(() => {
  addEventListener("keydown", onKey);
  addEventListener("pointerdown", onPress);
});
onBeforeUnmount(() => {
  clearTimeout(timer);
  removeEventListener("keydown", onKey);
  removeEventListener("pointerdown", onPress);
});
</script>

<template>
  <span ref="root" class="notice" @pointerenter="hover(true, $event)" @pointerleave="hover(false, $event)">
    <button type="button" class="notice-tag" :aria-expanded="open" :aria-controls="id" @click="toggle">
      <slot name="tag" />
    </button>
    <Transition name="notice">
      <span v-show="open" :id="id" class="notice-card"><slot /></span>
    </Transition>
  </span>
</template>
