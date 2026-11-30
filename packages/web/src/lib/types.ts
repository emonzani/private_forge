export interface User {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "member";
  active: boolean;
}

export interface MergePolicy {
  target: "local" | "remote-direct" | "remote-pr" | "remote-mr";
  strategy: "merge" | "squash";
  approval: "human" | "llm";
  deleteBranch: boolean;
}

export interface Project {
  id: string;
  codePrefix: string;
  name: string;
  description: string;
  workingDir: string;
  remoteUrl: string | null;
  mainBranch: string;
  featurePrefix: string;
  mergePolicy: MergePolicy;
  docSourceType: "folder" | "hive";
  docsFolder: string | null;
  hiveConfig: { url: string; slug: string; hasApiKey: boolean } | null;
  llmEndpointId: string | null;
  myRole?: "owner" | "maintainer" | "contributor" | "viewer";
}

export type TaskStatus = "new" | "todo" | "in_progress" | "review" | "completed" | "retro" | "done" | "cancelled";
export type TaskPriority = "urgent" | "high" | "medium" | "low";
export type TaskType = "feature" | "bug" | "refactor" | "chore";

export interface Task {
  id: string;
  projectId: string;
  parentId: string | null;
  code: string;
  title: string;
  status: TaskStatus;
  paused: boolean;
  type: TaskType;
  priority: TaskPriority;
  labels: string[];
  baseBranch: string | null;
  featureBranch: string | null;
  extraFiles: string[];
  todoMd: string;
  specMd: string;
  acceptanceCriteria: string[];
  blockedBy: string[];
  wizardStep: number;
  reviewFeedback: string | null;
  mergeStatus: string;
  mergeResult: { ok: boolean; message: string; commitSha?: string; prUrl?: string } | null;
  createdAt: string;
  updatedAt: string;
  subtasks?: Task[];
}

export interface TaskChatMessage {
  id: string;
  taskId: string;
  role: "system" | "user" | "assistant";
  content: string;
  reasoning: string | null;
  createdAt: string;
}

export interface GlossaryTerm {
  id: string;
  projectId: string | null;
  term: string;
  definition: string;
  aliases: string[];
}

export interface Adr {
  id: string;
  projectId: string;
  number: number;
  title: string;
  status: "proposed" | "accepted" | "deprecated" | "superseded";
  contextMd: string;
  decisionMd: string;
  consequencesMd: string;
  updatedAt: string;
}

export interface Retrospective {
  id: string;
  projectId: string;
  taskId: string | null;
  title: string;
  summary: string;
  findings: Array<{ category: string; severity: string; title: string; recommendation: string }>;
  markdown: string;
  createdAt: string;
}

export interface LlmEndpoint {
  id: string;
  name: string;
  kind: "llamacpp" | "strata" | "ninfer" | "ollama" | "openai";
  baseUrl: string;
  hasApiKey: boolean;
  modelId: string | null;
  maxConcurrency: number | null;
  detectedSlots: number;
  detectedCtx: number;
  supportsTools: boolean;
  supportsReasoning: boolean;
  reasoningEffort: "low" | "medium" | "xhigh";
  maxTokens: number;
  isDefault: boolean;
  enabled: boolean;
  lastStatus: string;
  lastCheckedAt: string | null;
}
