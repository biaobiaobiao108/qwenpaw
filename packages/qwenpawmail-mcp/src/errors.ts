// Port of errors.py: user-facing error types with actionable advice.
export class MailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailError";
  }
}
export class ConfigError extends MailError {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}
export class AuthError extends MailError {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}
export class UnsafeLoginError extends AuthError {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeLoginError";
  }
}
export class RateLimitError extends MailError {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitError";
  }
}
export class PermanentSendError extends MailError {
  constructor(message: string) {
    super(message);
    this.name = "PermanentSendError";
  }
}
export class RegistrationError extends MailError {
  constructor(message: string) {
    super(message);
    this.name = "RegistrationError";
  }
}
export class CapabilityError extends MailError {
  readonly operation: string;
  readonly providerName: string;
  readonly alternatives: string[];
  constructor(opts: {
    operation: string;
    providerName: string;
    alternatives: string[];
  }) {
    super(
      `${opts.providerName}'s IMAP server does not support ${opts.operation}. Alternatives: ${opts.alternatives.join("; ")}`,
    );
    this.name = "CapabilityError";
    this.operation = opts.operation;
    this.providerName = opts.providerName;
    this.alternatives = opts.alternatives;
  }
}
