import { ChannelDeliveryError } from "../../protocol.ts";

export class DiscordDeliveryError extends ChannelDeliveryError {
  constructor(
    reasonCode: string,
    opts: { sideEffectPossible?: boolean; retryable?: boolean } = {},
  ) {
    super(reasonCode, opts);
    this.name = "DiscordDeliveryError";
  }
  get reason_code(): string {
    return this.reasonCode;
  }
}
