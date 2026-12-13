<script lang="ts">
  let { name, size = 18 }: { name: "play" | "pause" | "prev" | "next" | "volume" | "mute" | "download" | "check" | "comment" | "loop" | "share" | "mail" | "chevron-down" | "add-square" | "x" | "arrow-left"; size?: number } = $props();
</script>

<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  {#if name === "play"}<path d="M7 4.5v15l12-7.5z" fill="currentColor" stroke="none"/>
  {:else if name === "pause"}<rect x="6" y="4.5" width="4.5" height="15" rx="1" fill="currentColor" stroke="none"/><rect x="13.5" y="4.5" width="4.5" height="15" rx="1" fill="currentColor" stroke="none"/>
  {:else if name === "chevron-down"}<path d="M6 9.5l6 6 6-6"/>
  {:else if name === "prev"}<path d="M6 5v14M19 5.5v13L8.5 12z" fill="currentColor"/>
  {:else if name === "next"}<path d="M18 5v14M5 5.5v13L15.5 12z" fill="currentColor"/>
  {:else if name === "volume"}<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" fill="currentColor" stroke="none"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>
  {:else if name === "mute"}<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" fill="currentColor" stroke="none"/><path d="M16 9l5 6M21 9l-5 6"/>
  {:else if name === "download"}<path d="M12 4v11M7 10l5 5 5-5M5 19h14"/>
  {:else if name === "mail"}<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="M4 7l8 6 8-6"/>
  {:else if name === "check"}<path d="M5 12.5l4.5 4.5L19 7.5"/>
  {:else if name === "loop"}<path d="M17 3l3 3-3 3"/><path d="M20 6H8a4 4 0 0 0-4 4v1"/><path d="M7 21l-3-3 3-3"/><path d="M4 18h12a4 4 0 0 0 4-4v-1"/>
  {:else if name === "comment"}<path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-5 4v-4H6.5A2.5 2.5 0 0 1 4 14.5z"/>
  {:else if name === "share"}<path d="M12 15V4M8 8l4-4 4 4"/><path d="M6 11v7.5A1.5 1.5 0 0 0 7.5 20h9a1.5 1.5 0 0 0 1.5-1.5V11"/>
  {:else if name === "add-square"}<rect x="4" y="4" width="16" height="16" rx="3.5"/><path d="M12 8.5v7M8.5 12h7"/>
  {:else if name === "x"}<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>
  {:else if name === "arrow-left"}<path d="M19 12H5M11 6l-6 6 6 6"/>
  {/if}
</svg>
