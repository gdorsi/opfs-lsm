<script setup lang="ts">
import Notice from "./Notice.vue";

/** The tag attached to the benchmarks' heading, with a notice on how far a benchmark can be trusted. */
</script>

<template>
  <Notice id="bench-caveat" class="bench-caveat">
    <template #tag>don't trust blindly</template>
    <span>
      It is very hard to write benchmarks that fairly and faithfully represent real-world scenarios, and even then your
      use case might differ from the ones represented here.
    </span>
    <span>If performance is very important for your app, always measure before choosing.</span>
  </Notice>
</template>
