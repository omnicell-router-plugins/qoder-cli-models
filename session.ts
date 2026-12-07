import type { Usage } from '../../backend/src/types/openai.js';
import type { BridgeRegion } from './cli-path.js';

/** One image source the Qoder SDK accepts on a user message (Claude-compatible). */
export type BridgeImageSource =
  | { type: 'base64'; media_type: string; data: string }
  | { type: 'url'; url: string };

/**
 * One content block of a user turn. The SDK forwards these verbatim to
 * qodercli, whose user input accepts text and image blocks. Every other block
 * type is refused at the boundary instead of being dropped.
 */
export type BridgeBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: BridgeImageSource };

/** A user turn: plain text (legacy call sites) or ordered text/image blocks. */
export type BridgeContent = string | BridgeBlock[];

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
  /**
   * Receives a heartbeat for every SDK frame in the current step. The hub uses
   * it to tell a long turn that is still working from a wedged one: a session
   * that has sent nothing for a while will never answer, so the step is
   * abandoned instead of being awaited for the full provider timeout.
   */
  setProgressListener?(listener: (() => void) | null): void;
  pushUser(content: BridgeContent): Promise<BridgeStep>;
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
  /**
   * The credential core resolved for this request — a console key or nothing.
   * Nothing means this machine's CLI login (or the region's environment token).
   */
  credential?: string;
  /**
   * The operator's outbound egress for this region, read from `host.egressProxyFor`:
   * `undefined` = direct. A CLI child cannot change where it dials after it starts, so
   * this has to reach the daemon at open time.
   */
  proxy?: string;
  firstUser: BridgeContent;
  /** Qoder session UUID to continue. Absent on the first open of an OCR session. */
  resume?: string;
  /** Called once when the SDK stamps this query with its Qoder session UUID. */
  onQoderSessionId?: (id: string) => void;
}

export interface SessionOpener {
  open(spec: OpenSpec): Promise<{ session: BridgeSession; first: Promise<BridgeStep> }>;
}
