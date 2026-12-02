<script setup lang="ts">
import Notice from "./Notice.vue";

/**
 * The "alpha" tag, with the page's status notice under it. Here the notice is what the tag's dot says: its "under
 * construction" note stays hidden, and only names the button.
 */
defineProps<{ notice: { title: string; body: string; link: string } }>();
</script>

<template>
  <Notice id="alpha-notice">
    <template #tag>
      <span class="alpha-dot" aria-hidden="true"></span>alpha <span class="alpha-note">under construction</span>
    </template>
    <strong>{{ notice.title }}</strong>
    <p>{{ notice.body }}</p>
    <a :href="notice.link" target="_blank" rel="noreferrer">Share feedback <span aria-hidden="true">↗</span></a>
  </Notice>
</template>
