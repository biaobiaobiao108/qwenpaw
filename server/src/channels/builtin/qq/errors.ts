// Port of qq/errors.py: effect-aware delivery errors.
import { ChannelDeliveryError } from "../../protocol.ts";

export class QQDeliveryError extends ChannelDeliveryError {
  constructor(
    reasonCode: string,
    opts: { sideEffectPossible?: boolean; retryable?: boolean } = {},
  ) {
    super(reasonCode, opts);
    this.name = "QQDeliveryError";
  }
  get reason_code(): string {
    return this.reasonCode;
  }
}

export class QQApiError extends QQDeliveryError {
  readonly path: string;
  readonly status: number;
  readonly data: unknown;
  constructor(opts: { path: string; status: number; data: unknown }) {
    super(opts.status < 500 ? "PLATFORM_REJECTED" : "PLATFORM_RESULT_UNKNOWN", {
      sideEffectPossible: opts.status >= 500,
    });
    this.name = "QQApiError";
    this.path = opts.path;
    this.status = opts.status;
    this.data = opts.data;
  }
}
