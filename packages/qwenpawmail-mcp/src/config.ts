// Port of config.py: configuration loaded from environment variables.
import { ConfigError } from "./errors.ts";
import {
  FULL_CAPS,
  providerForEmail,
  providerForImapHost,
  type ProviderCapabilities,
} from "./providers.ts";

export const CLIENT_NAME = "qwenpawmail-mcp";
export const CLIENT_VERSION = "0.1.0";
export const CLIENT_VENDOR = "qwenpaw";

export interface MailConfig {
  email: string;
  authCode: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  requiresIdCommand: boolean;
  capabilities: ProviderCapabilities;
}

const MISSING_CREDENTIALS_MSG =
  "Missing required environment variables QWENPAWMAIL_EMAIL and/or " +
  "QWENPAWMAIL_AUTH_CODE. Set QWENPAWMAIL_EMAIL to your " +
  "full address (e.g. someone@163.com, someone@qq.com, " +
  "or someone@gmail.com) and QWENPAWMAIL_AUTH_CODE to " +
  "the credential for your provider — this may be an " +
  "authorization code (NetEase, QQ Mail, or Sina Mail), " +
  "an app-specific password (Gmail), or your login password " +
  "(Aliyun Mail or enterprise mail). For custom domains not in the " +
  "built-in provider list, also set " +
  "QWENPAWMAIL_IMAP_HOST and QWENPAWMAIL_SMTP_HOST.";

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): MailConfig {
  const email = (env.QWENPAWMAIL_EMAIL ?? "").trim();
  const authCode = (env.QWENPAWMAIL_AUTH_CODE ?? "").trim();
  if (!email || !authCode) {
    throw new ConfigError(MISSING_CREDENTIALS_MSG);
  }
  if (!email.includes("@")) {
    throw new ConfigError(
      `QWENPAWMAIL_EMAIL='${email}' is not a valid email address.`,
    );
  }
  const provider = providerForEmail(email);
  let imapHost = (env.QWENPAWMAIL_IMAP_HOST ?? "").trim();
  let smtpHost = (env.QWENPAWMAIL_SMTP_HOST ?? "").trim();
  if (provider) {
    imapHost = imapHost || provider.imapHost;
    smtpHost = smtpHost || provider.smtpHost;
  }
  if (!imapHost || !smtpHost) {
    const domain = email.slice(email.lastIndexOf("@") + 1);
    throw new ConfigError(
      `Unknown email domain '${domain}': no built-in provider entry. ` +
        "Set QWENPAWMAIL_IMAP_HOST and QWENPAWMAIL_SMTP_HOST explicitly.",
    );
  }
  let imapPort: number;
  let smtpPort: number;
  try {
    imapPort = Number.parseInt(
      env.QWENPAWMAIL_IMAP_PORT || String(provider?.imapPort ?? 993),
      10,
    );
    smtpPort = Number.parseInt(
      env.QWENPAWMAIL_SMTP_PORT || String(provider?.smtpPort ?? 465),
      10,
    );
    if (Number.isNaN(imapPort) || Number.isNaN(smtpPort)) {
      throw new Error("port is not a number");
    }
  } catch (exc) {
    throw new ConfigError(
      `Invalid port value in environment: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
  const capabilityProvider = provider ?? providerForImapHost(imapHost);
  return {
    email,
    authCode,
    imapHost,
    imapPort,
    smtpHost,
    smtpPort,
    requiresIdCommand: capabilityProvider
      ? capabilityProvider.requiresIdCommand
      : true,
    capabilities: capabilityProvider
      ? capabilityProvider.capabilities
      : FULL_CAPS,
  };
}
