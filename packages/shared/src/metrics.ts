/** Minimal Prometheus exposition registry (counters & gauges, zero dependencies). */
export class MetricsRegistry {
  private counters = new Map<string, { help: string; values: Map<string, number> }>();
  private gauges = new Map<string, { help: string; values: Map<string, number> }>();

  inc(name: string, help: string, labels: Record<string, string> = {}, delta = 1): void {
    let entry = this.counters.get(name);
    if (!entry) {
      entry = { help, values: new Map() };
      this.counters.set(name, entry);
    }
    const key = formatLabels(labels);
    entry.values.set(key, (entry.values.get(key) ?? 0) + delta);
  }

  set(name: string, help: string, value: number, labels: Record<string, string> = {}): void {
    let entry = this.gauges.get(name);
    if (!entry) {
      entry = { help, values: new Map() };
      this.gauges.set(name, entry);
    }
    entry.values.set(formatLabels(labels), value);
  }

  render(): string {
    const lines: string[] = [];
    for (const [name, c] of this.counters) {
      lines.push(`# HELP ${name} ${c.help}`, `# TYPE ${name} counter`);
      for (const [lbl, val] of c.values) lines.push(`${name}${lbl} ${val}`);
    }
    for (const [name, g] of this.gauges) {
      lines.push(`# HELP ${name} ${g.help}`, `# TYPE ${name} gauge`);
      for (const [lbl, val] of g.values) lines.push(`${name}${lbl} ${val}`);
    }
    return lines.join("\n") + "\n";
  }
}

function formatLabels(labels: Record<string, string>): string {
  const keys = Object.keys(labels).sort();
  if (!keys.length) return "";
  return "{" + keys.map((k) => `${k}="${String(labels[k]).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "")}"`).join(",") + "}";
}

export const registry = new MetricsRegistry();
