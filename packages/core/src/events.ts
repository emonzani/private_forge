export interface ForgeEvent {
  type:
    | "task.created"
    | "task.updated"
    | "task.deleted"
    | "task.chat"
    | "run.started"
    | "run.step"
    | "run.finished"
    | "llm.token"
    | "llm.status"
    | "project.updated"
    | "knowledge.updated";
  projectId?: string;
  taskId?: string;
  runId?: string;
  ts: string;
  data: Record<string, unknown>;
}

export class EventBus {
  private listeners = new Set<(ev: ForgeEvent) => void>();

  subscribe(fn: (ev: ForgeEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(ev: Omit<ForgeEvent, "ts">): void {
    const full: ForgeEvent = { ...ev, ts: new Date().toISOString() };
    for (const fn of this.listeners) {
      try {
        fn(full);
      } catch {
        /* listener errors must not break publisher */
      }
    }
  }
}
