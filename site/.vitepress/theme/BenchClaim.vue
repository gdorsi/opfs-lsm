<script setup lang="ts">
import { useData } from "vitepress";
import { benchRow, type Chart } from "./bench.ts";

/** A section's measured speedup, quoted from a row of the page's benchmarks so the two never disagree. */
const props = defineProps<{ measure: string; against: string; text: string }>();
const { frontmatter } = useData();
const row = benchRow(frontmatter.value.bench as Chart[], props.measure, props.against);
</script>

<template>
  <p class="home-claim">
    <strong>{{ row.ratio }}</strong>
    <span>{{ text }} <span class="home-claim-than">{{ against }}</span></span>
  </p>
</template>
