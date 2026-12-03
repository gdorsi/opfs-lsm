<script setup lang="ts">
import { useData } from "vitepress";
import { useId } from "vue";
import { benchGroup, pairText, type Chart } from "./bench.ts";

/**
 * A section's measured speedup against each store in `against`, quoted from the page's benchmarks so the two never
 * disagree. The default slot, when given, explains the benchmark in a tooltip.
 */
const props = defineProps<{ measure: string; against: string[] }>();
const { frontmatter } = useData();
const tip = useId();

const claims = props.against.map((against) => {
  const group = benchGroup(frontmatter.value.bench as Chart[], props.measure, against);
  const row = group.rows.find((r) => r.measure === props.measure)!;
  return {
    against,
    ratio: row.ratio,
    times: pairText(row.ours, row.theirs),
    setup: group.setup,
  };
});

const close = (e: KeyboardEvent) => (e.currentTarget as HTMLElement).blur();
</script>

<template>
  <div class="claim">
    <div class="claim-measure">
      {{ measure }}
      <span v-if="$slots.default" class="claim-info">
        <button type="button" class="claim-info-button" aria-label="How we measure" :aria-describedby="tip" @keydown.esc="close">
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <circle cx="8" cy="8" r="6.5" />
            <path d="M8 7.25v4M8 4.75v.01" />
          </svg>
        </button>
        <div :id="tip" role="tooltip" class="claim-tip">
          <slot />
          <p v-for="c in claims" :key="c.against"><strong>Against {{ c.against }}.</strong> {{ c.setup }}.</p>
        </div>
      </span>
    </div>
    <div class="claim-rows">
      <div v-for="c in claims" :key="c.against" class="claim-row">
        <strong>{{ c.ratio }}</strong>
        <span>faster than {{ c.against }}</span>
        <span class="claim-detail">{{ c.times }}</span>
      </div>
    </div>
  </div>
</template>
