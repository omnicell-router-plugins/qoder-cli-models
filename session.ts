import type { Usage } from '../../backend/src/types/openai.js';
import type { BridgeRegion } from './cli-path.js';

/** One harness tool schema, already flattened off the chat `tools` array. */
export interface BridgeTool {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

/** One token-sized piece of the in-flight step. Text is the answer; reasoning is the thinking block. */
export interface StepDelta {
  kind: 'text' | 'reasoning';
  text: string;
}

/** What one Qoder step hands back to the calling harness. */
export type BridgeStep =
  | { kind: 'text'; text: string; usage?: Usage }
  | { kind: 'tools'; text: string | null; calls: BridgeToolCall[] };

export interface BridgeToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ToolResultInput {
  id: string;
  content: string;
  isError: boolean;
}

/**
 * One live Qoder session. The first user text was the `query()` prompt;
 * later user text goes through `pushUser`. Tool results resolve handlers
 * that are still parked inside that same query.
 */
export interface BridgeSession {
  pendingIds(): string[];
  /** Receives partial text while the current step is running. `null` detaches it. */
  setDeltaListener(listener: ((delta: StepDelta) => void) | null): void;
  pushUser(text: string): Promise<BridgeStep>;
  settleTools(results: ToolResultInput[]): Promise<BridgeStep>;
  /** Drop the in-flight model wait. Parked tool handlers stay open for the client. */
  interrupt(): void;
  close(): Promise<void>;
}

export interface OpenSpec {
  model: string;
  system: string;
  tools: BridgeTool[];
  cwd: string;
  region: BridgeRegion;
  cliPath?: string;
  firstUser: string;
  /** Qoder session UUID to continue. Absent on the first open of an OCR session. */
  resume?: string;
  /** Called once when the SDK stamps this query with its Qoder session UUID. */
  onQoderSessionId?: (id: string) => void;
}

export interface SessionOpener {
  open(spec: OpenSpec): Promise<{ session: BridgeSession; first: Promise<BridgeStep> }>;
}
