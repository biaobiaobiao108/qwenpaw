import { ChannelDeliveryError } from "../../protocol.ts";

export class WeChatDeliveryError extends ChannelDeliveryError {
  constructor(
    reasonCode: string,
    opts: { sideEffectPossible?: boolean; retryable?: boolean } = {},
  ) {
    super(reasonCode, opts);
    this.name = "WeChatDeliveryError";
  }
  get reason_code(): string {
    return this.reasonCode;
  }
}
