// Port of providers.py: known email providers and host routing by domain.
export interface ProviderCapabilities {
  move: boolean;
  copy: boolean;
  uidExpunge: boolean;
  searchText: boolean;
  searchFrom: boolean;
  append: boolean;
}

export const FULL_CAPS: ProviderCapabilities = {
  move: true,
  copy: true,
  uidExpunge: true,
  searchText: true,
  searchFrom: true,
  append: true,
};

const RESTRICTED_CAPS: ProviderCapabilities = {
  move: false,
  copy: false,
  uidExpunge: false,
  searchText: false,
  searchFrom: false,
  append: true,
};

const ALIYUN_CAPS: ProviderCapabilities = {
  ...FULL_CAPS,
  move: false,
  searchText: false,
};

export interface Provider {
  name: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  requiresIdCommand: boolean;
  registrationUrl: string;
  providerType: string;
  capabilities: ProviderCapabilities;
}

function provider(
  partial: Partial<Provider> & Pick<Provider, "name" | "imapHost" | "smtpHost">,
): Provider {
  return {
    imapPort: 993,
    smtpPort: 465,
    requiresIdCommand: false,
    registrationUrl: "",
    providerType: "",
    capabilities: FULL_CAPS,
    ...partial,
  };
}

const QQ_PROVIDER = provider({
  name: "Tencent QQ Mail",
  imapHost: "imap.qq.com",
  smtpHost: "smtp.qq.com",
  requiresIdCommand: true,
  registrationUrl: "https://ssl.zc.qq.com/v3/index-chs.html",
  providerType: "tencent",
});

export const REGISTRATION_SUPPORTED_TYPES: ReadonlySet<string> = new Set([
  "netease",
  "tencent",
]);

const NETEASE_REG = "https://zc.reg.163.com/regInitialized";

export const PROVIDERS: Record<string, Provider> = {
  "163.com": provider({
    name: "NetEase 163",
    imapHost: "imap.163.com",
    smtpHost: "smtp.163.com",
    requiresIdCommand: true,
    registrationUrl: NETEASE_REG,
    providerType: "netease",
    capabilities: RESTRICTED_CAPS,
  }),
  "126.com": provider({
    name: "NetEase 126",
    imapHost: "imap.126.com",
    smtpHost: "smtp.126.com",
    requiresIdCommand: true,
    registrationUrl: NETEASE_REG,
    providerType: "netease",
    capabilities: RESTRICTED_CAPS,
  }),
  "yeah.net": provider({
    name: "NetEase yeah.net",
    imapHost: "imap.yeah.net",
    smtpHost: "smtp.yeah.net",
    requiresIdCommand: true,
    registrationUrl: NETEASE_REG,
    providerType: "netease",
    capabilities: RESTRICTED_CAPS,
  }),
  "qq.com": QQ_PROVIDER,
  "foxmail.com": QQ_PROVIDER,
  "sina.com": provider({
    name: "Sina Mail",
    imapHost: "imap.sina.com",
    smtpHost: "smtp.sina.com",
    registrationUrl: "https://mail.sina.com.cn/",
    providerType: "sina",
    capabilities: RESTRICTED_CAPS,
  }),
  "sina.cn": provider({
    name: "Sina Mail (sina.cn)",
    imapHost: "imap.sina.cn",
    smtpHost: "smtp.sina.cn",
    registrationUrl: "https://mail.sina.com.cn/",
    providerType: "sina",
    capabilities: RESTRICTED_CAPS,
  }),
  "aliyun.com": provider({
    name: "Aliyun Mail",
    imapHost: "imap.aliyun.com",
    smtpHost: "smtp.aliyun.com",
    registrationUrl: "https://mail.aliyun.com/",
    providerType: "aliyun",
    capabilities: ALIYUN_CAPS,
  }),
  "gmail.com": provider({
    name: "Gmail",
    imapHost: "imap.gmail.com",
    smtpHost: "smtp.gmail.com",
    registrationUrl: "https://accounts.google.com/signup",
    providerType: "gmail",
  }),
  "exmail.qq.com": provider({
    name: "Tencent Exmail",
    imapHost: "imap.exmail.qq.com",
    smtpHost: "smtp.exmail.qq.com",
    registrationUrl: "https://exmail.qq.com/",
    providerType: "tencent_exmail",
  }),
  "qiye.aliyun.com": provider({
    name: "Aliyun Enterprise Mail",
    imapHost: "imap.qiye.aliyun.com",
    smtpHost: "smtp.qiye.aliyun.com",
    registrationUrl: "https://qiye.aliyun.com/",
    providerType: "aliyun_qiye",
    capabilities: ALIYUN_CAPS,
  }),
  // SMTP port is 994 (NOT 465) per official documentation.
  "qiye.163.com": provider({
    name: "NetEase Enterprise Mail",
    imapHost: "imap.qiye.163.com",
    smtpHost: "smtp.qiye.163.com",
    smtpPort: 994,
    requiresIdCommand: true,
    registrationUrl: "https://qiye.163.com/",
    providerType: "netease_qiye",
    capabilities: RESTRICTED_CAPS,
  }),
};

export const ENTERPRISE_PROVIDERS: Record<string, Provider> = {
  tencent_exmail: PROVIDERS["exmail.qq.com"] as Provider,
  aliyun_qiye: PROVIDERS["qiye.aliyun.com"] as Provider,
  netease_qiye: PROVIDERS["qiye.163.com"] as Provider,
};

export function providerForEmail(email: string): Provider | null {
  const domain = email.slice(email.lastIndexOf("@") + 1);
  return PROVIDERS[domain.toLowerCase()] ?? null;
}

export function providerForImapHost(imapHost: string): Provider | null {
  const host = (imapHost || "").trim().toLowerCase();
  for (const provider of Object.values(PROVIDERS)) {
    if (provider.imapHost.toLowerCase() === host) return provider;
  }
  return null;
}
