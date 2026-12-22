// Channel driver contract for the TS server. Mirrors the payload keys
// the Python in-process drivers emit (see builtin platform modules:
// event_id/sender_id/acl_sender_id/session_id/user_id/content_parts/
// meta) without the subprocess JSON-RPC machinery.
import type { ContentPart } from "../channel-protocol/content-part.ts";

export interface ChannelInboundEvent {
  event_id: string;
  sender_id: string;
  acl_sender_id: string;
  session_id: string;
  user_id: string;
  content_parts: ContentPart[];
  meta: Record<string, string>;
}

export type ChannelState =
  "connecting" | "connected" | "failed" | "disconnected";

export type OnMessage = (event: ChannelInboundEvent) => Promise<void>;
export type OnState = (state: ChannelState) => void | Promise<void>;

export class ChannelDeliveryError extends Error {
  readonly reasonCode: string;
  sideEffectPossible: boolean;
  readonly retryable: boolean;
  constructor(
    reasonCode: string,
    opts: { sideEffectPossible?: boolean; retryable?: boolean } = {},
  ) {
    super(reasonCode);
    this.name = "ChannelDeliveryError";
    this.reasonCode = reasonCode;
    this.sideEffectPossible = opts.sideEffectPossible ?? false;
    this.retryable = opts.retryable ?? false;
  }
}

export class ChannelError extends Error {
  readonly channelName: string;
  constructor(channelName: string, message: string) {
    super(message);
    this.name = "ChannelError";
    this.channelName = channelName;
  }
}

export interface ChannelDriver {
  readonly key: string;
  start(onMessage: OnMessage, onState?: OnState): Promise<void>;
  stop(): Promise<void>;
  /** Route is the driver-specific meta map captured at inbound time. */
  sendParts(route: Record<string, string>, parts: ContentPart[]): Promise<void>;
  startTyping?(handle: string, route: Record<string, string>): void;
  finishTyping?(handle: string): Promise<void>;
}
