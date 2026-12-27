<script lang="ts">
  import { onDestroy } from "svelte";
  import uPlot from "uplot";
  import "uplot/dist/uPlot.min.css";

  interface SeriesSpec {
    label: string;
    stroke: string;
    fill?: string;
    values: number[];
  }

  let {
    title,
    timestamps,
    series,
    height = 190,
  }: {
    title: string;
    timestamps: number[];
    series: SeriesSpec[];
    height?: number;
  } = $props();

  let hostEl: HTMLDivElement | undefined = $state();
  let plot: uPlot | null = null;

  function render() {
    if (!hostEl) return;
    plot?.destroy();
    plot = null;
    if (timestamps.length < 2) return;

    const width = Math.max(240, hostEl.clientWidth - 4);
    const styles = getComputedStyle(document.documentElement);
    const axisStroke = styles.getPropertyValue("--ink-3").trim() || "#8894a8";
    const gridStroke = styles.getPropertyValue("--border-subtle").trim() || "rgba(138,148,166,0.14)";
    const data: uPlot.AlignedData = [timestamps, ...series.map((s) => s.values)];
    const uSeries: uPlot.Series[] = [
      {},
      ...series.map((s) => ({
        label: s.label,
        stroke: s.stroke,
        width: 2,
        fill: s.fill,
      })),
    ];

    plot = new uPlot(
      {
        width,
        height,
        series: uSeries,
        axes: [
          { stroke: axisStroke, grid: { stroke: gridStroke } },
          { stroke: axisStroke, grid: { stroke: gridStroke } },
        ],
        scales: { x: { time: true } },
        // Static legend (series names only): live values showed "--" until hover; with live off uPlot also drops the x entry.
        legend: { show: true, live: false },
      },
      data,
      hostEl,
    );
  }

  // The host only exists once there are two samples, which can be long after mount.
  $effect(() => {
    if (!hostEl || typeof ResizeObserver === "undefined") return;
    const host = hostEl;
    const ro = new ResizeObserver(() => plot?.setSize({ width: Math.max(240, host.clientWidth - 4), height }));
    ro.observe(host);
    return () => ro.disconnect();
  });

  $effect(() => {
    timestamps;
    series;
    render();
  });

  onDestroy(() => {
    plot?.destroy();
  });
</script>

<div class="chart-card card">
  <div class="chart-head">{title}</div>
  {#if timestamps.length < 2}
    <div class="empty-state">Collecting time-series samples…</div>
  {:else}
    <div bind:this={hostEl} class="chart-host" role="img" aria-label={title}></div>
  {/if}
</div>

<style>
  .chart-card {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .chart-head {
    font-size: var(--text-sm);
    font-weight: 600;
    color: var(--ink-1);
  }
  .chart-host {
    width: 100%;
    overflow: hidden;
  }
  .chart-host :global(.u-legend) {
    font-size: var(--text-xs);
    color: var(--ink-2);
    margin-top: var(--sp-1);
  }
</style>
