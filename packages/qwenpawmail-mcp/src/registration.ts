// Port of registration.py: username validation, random name generation,
// and step-by-step registration instructions.
import { randomInt } from "node:crypto";
import { RegistrationError } from "./errors.ts";
import { PROVIDERS, type Provider } from "./providers.ts";

const ALTERNATIVE_SUFFIXES = [
  "01",
  "88",
  "2024",
  "66",
  "99",
  "007",
  "123",
  "888",
  "520",
  "1314",
];

function providerTypeForDomain(domain: string): string {
  return PROVIDERS[domain.toLowerCase()]?.providerType ?? "";
}

export function validateUsername(
  username: string,
  domain: string,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const providerType = providerTypeForDomain(domain);
  let minLen: number;
  const maxLen = 18;
  let allowed: Set<string>;
  let charDesc: string;
  if (providerType === "netease") {
    minLen = 6;
    allowed = new Set(
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.",
    );
    charDesc = "letters, digits, underscores, and periods";
  } else if (providerType === "tencent") {
    minLen = 5;
    allowed = new Set(
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-",
    );
    charDesc = "letters, digits, periods, and hyphens";
  } else {
    return {
      valid: false,
      errors: [
        `Unsupported domain: ${domain}. Supported domains are 163.com/126.com/yeah.net/qq.com/foxmail.com`,
      ],
    };
  }
  const length = username.length;
  if (length < minLen) {
    errors.push(
      `Username must be at least ${minLen} characters long (currently ${length}).`,
    );
  }
  if (length > maxLen) {
    errors.push(
      `Username must be no more than ${maxLen} characters long (currently ${length}).`,
    );
  }
  if (username && !/[A-Za-z]/.test(username[0] ?? "")) {
    errors.push("Username must start with a letter.");
  }
  const badChars = [
    ...new Set([...username].filter((ch) => !allowed.has(ch))),
  ].sort();
  if (badChars.length > 0) {
    errors.push(
      `Username contains invalid characters: ${badChars.join("")}. Only ${charDesc} are allowed.`,
    );
  }
  return { valid: errors.length === 0, errors };
}

function choice<T>(items: readonly T[]): T {
  return items[randomInt(items.length)] as T;
}

export function generateRandomUsername(domain: string): string {
  const length = randomInt(8, 13);
  const first = choice("abcdefghijklmnopqrstuvwxyz".split(""));
  const pool = "abcdefghijklmnopqrstuvwxyz0123456789";
  let name = first;
  for (let i = 1; i < length; i++) name += choice(pool.split(""));
  const { valid, errors } = validateUsername(name, domain);
  if (!valid) {
    throw new RegistrationError(
      `Generated username '${name}' invalid for ${domain}: ${errors.join("; ")}`,
    );
  }
  return name;
}

export function generateAlternatives(
  username: string,
  count = 3,
  domain = "",
): string[] {
  if (count < 0) throw new Error("count must be non-negative");
  const result: string[] = [];
  for (const suffix of ALTERNATIVE_SUFFIXES.slice(0, count)) {
    const maxBase = 18 - suffix.length;
    if (maxBase < 1) continue;
    const candidate = username.slice(0, maxBase) + suffix;
    if (domain && !validateUsername(candidate, domain).valid) continue;
    result.push(candidate);
  }
  return result;
}

export interface RegistrationGuide {
  registration_url: string;
  provider_type: string;
  provider_name: string;
  steps: string[];
  auth_code_setup_url: string;
  notes: string[];
  next_action: string;
}

export function buildRegistrationGuide(
  username: string,
  domain: string,
  provider: Provider,
): RegistrationGuide {
  const providerType = provider.providerType;
  const email = `${username}@${domain}`;
  let steps: string[];
  let notes: string[];
  let authCodeSetupUrl: string;
  if (providerType === "netease") {
    steps = [
      `1. Open the registration page: ${provider.registrationUrl}`,
      `2. Select the @${domain} domain and enter username ${username}.`,
      "3. Create a password of 8-16 case-sensitive characters.",
      "4. Enter a mobile phone number and the SMS verification code.",
      "5. Accept the terms of service and complete registration.",
      `6. Sign in at https://mail.${domain}/, open Settings > POP3/SMTP/IMAP, and enable IMAP/SMTP.`,
      "7. Complete the requested SMS verification and copy the generated 16-character authorization code. It is shown only once, so save it immediately.",
      `8. Set QWENPAWMAIL_EMAIL=${email} and QWENPAWMAIL_AUTH_CODE=<your_authorization_code>.`,
      "9. Call check_auth to verify connectivity.",
    ];
    notes = [
      "Username availability must be checked on the registration page.",
      "Virtual phone numbers are not supported.",
      "The authorization code is shown only once; save it immediately.",
    ];
    authCodeSetupUrl = `https://mail.${domain}/`;
  } else if (providerType === "tencent") {
    if (domain === "foxmail.com") {
      steps = [
        `1. Open the QQ account registration page: ${provider.registrationUrl}`,
        "2. Enter a mobile phone number and SMS verification code, create a password, and finish registering the QQ account.",
        "3. Sign in to mail.qq.com with the QQ account and activate QQ Mail when prompted.",
        `4. foxmail.com aliases are currently invitation-only. If your account is eligible, request the foxmail alias ${username} under Settings > Accounts > Account Management.`,
        "5. Enable IMAP/SMTP under Settings > Account & Security > Security Settings.",
        "6. Complete identity verification and copy the generated 16-character authorization code.",
        `7. Set QWENPAWMAIL_EMAIL=${email} and QWENPAWMAIL_AUTH_CODE=<your_authorization_code>.`,
        "8. Call check_auth to verify connectivity.",
      ];
    } else {
      steps = [
        `1. Open the QQ account registration page: ${provider.registrationUrl}`,
        "2. Enter a mobile phone number and SMS verification code, create a password, and finish registering the QQ account.",
        "3. Sign in to mail.qq.com with the QQ account and activate QQ Mail when prompted.",
        `4. To choose a username, register ${username}@qq.com under Settings > Accounts.`,
        "5. Enable IMAP/SMTP under Settings > Account & Security > Security Settings.",
        "6. Complete identity verification and copy the generated 16-character authorization code.",
        `7. Set QWENPAWMAIL_EMAIL=${email} and QWENPAWMAIL_AUTH_CODE=<your_authorization_code>.`,
        "8. Call check_auth to verify connectivity.",
      ];
    }
    notes = [
      "A QQ account must be registered before QQ Mail can be activated.",
      "Changing the QQ account password invalidates existing authorization codes; generate a new code afterward.",
      "foxmail.com aliases are invitation-only and cannot be requested without eligibility.",
    ];
    authCodeSetupUrl = "https://mail.qq.com/";
  } else {
    throw new RegistrationError(`Unsupported provider type: '${providerType}'`);
  }
  return {
    registration_url: provider.registrationUrl,
    provider_type: providerType,
    provider_name: provider.name,
    steps,
    auth_code_setup_url: authCodeSetupUrl,
    notes,
    next_action:
      "1. Open the registration page and check whether the username is available. If it is taken, retry with a name from alternatives. 2. After registration, set QWENPAWMAIL_EMAIL and QWENPAWMAIL_AUTH_CODE, then call check_auth to verify connectivity.",
  };
}
