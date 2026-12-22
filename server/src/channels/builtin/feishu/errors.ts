// Port of feishu/errors.py: SDK-free delivery failure shared by the
// driver and the messaging platform.
import { ChannelDeliveryError } from "../../protocol.ts";

export class FeishuDeliveryError extends ChannelDeliveryError {
  constructor(
    reasonCode: string,
    opts: { sideEffectPossible: boolean; retryable?: boolean },
  ) {
    super(reasonCode, opts);
    this.name = "FeishuDeliveryError";
  }
  get reason_code(): string {
    return this.reasonCode;
  }
}
