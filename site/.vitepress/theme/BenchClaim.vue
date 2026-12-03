<script setup lang="ts">
import { useData } from "vitepress";
import { useId } from "vue";
import { benchGroup, type Chart } from "./bench.ts";

/**
 * A section's measured speedup against each store in `against`, quoted from the page's benchmarks and, with `size`,
 * its bundle sizes, so the two never disagree. Each comes with a small table of both stores' values, the measure's
 * row named by `label`. The default slot, when given, explains the benchmark in a tooltip.
 */
const props = defineProps<{ measure: string; label: string; against: string[]; size?: boolean }>();
const { frontmatter } = useData();
const sizes = (frontmatter.value.sizes ?? {}) as Record<string, string>;
const tip = useId();

const claims = props.against.map((against) => {
  const group = benchGroup(frontmatter.value.bench as Chart[], props.measure, against);
  const row = group.rows.find((r) => r.measure === props.measure)!;
  const ours = group.stores[0];
  if (props.size && !(sizes[ours] && sizes[against])) throw new Error(`No bundle size for ${ours} or ${against}`);
  const rows = [{ label: props.label, ours: row.ours, theirs: row.theirs }];
  if (props.size) rows.push({ label: "Bundle", ours: sizes[ours]!, theirs: sizes[against]! });
  return { against, ours, ratio: row.ratio, rows, setup: group.setup };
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
        <table class="claim-table">
          <thead>
            <tr>
              <td />
              <th scope="col">{{ c.ours }}</th>
              <th scope="col">{{ c.against }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in c.rows" :key="r.label">
              <th scope="row">{{ r.label }}</th>
              <td>{{ r.ours }}</td>
              <td>{{ r.theirs }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
