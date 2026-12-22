// URLs

export const PYPI_URL = "https://pypi.org/pypi/qwenpaw/json";

export const GITHUB_URL = "https://github.com/agentscope-ai/QwenPaw" as const;

// Timing

export const ONE_HOUR_MS = 60 * 60 * 1000;

// URL helpers

export const getWebsiteLang = (lang: string): string =>
  lang.startsWith("zh") ? "zh" : "en";

export const getDocsUrl = (lang: string): string =>
  `https://qwenpaw.agentscope.io/docs/intro?lang=${getWebsiteLang(lang)}`;

export const getFaqUrl = (lang: string): string =>
  `https://qwenpaw.agentscope.io/docs/faq?lang=${getWebsiteLang(lang)}`;

export const getReleaseNotesUrl = (lang: string): string =>
  `https://qwenpaw.agentscope.io/release-notes?lang=${getWebsiteLang(lang)}`;

export const getFeatureDemosUrl = (lang: string): string =>
  `https://qwenpaw.agentscope.io/docs/functiondemo?lang=${getWebsiteLang(
    lang,
  )}`;

// Version helpers

// Filter out pre-release versions; post-releases are treated as stable.
// PEP 440 pre-release suffixes: aN / bN / rcN (or cN) / devN.
export const isStableVersion = (v: string): boolean =>
  !/(\d)(a|alpha|b|beta|rc|c|dev)\d*/i.test(v);

// Compare two PEP 440 version strings. Returns >0 if a>b, <0 if a<b, 0 if equal.
// .postN releases sort after their base version (e.g. 1.0.0.post1 > 1.0.0).
// Pre-release versions (aN, bN, rcN) sort before their base version.
export const compareVersions = (a: string, b: string): number => {
  const normalise = (v: string): number[] => {
    // Handle .postN suffix
    const postMatch = v.match(/\.post(\d+)$/i);
    const postNum = postMatch ? Number(postMatch[1]) : 0;
    const baseVersion = v.replace(/\.post\d+$/i, "");

    // Handle pre-release suffix (e.g., 1.0.1b1 -> base=1.0.1, preType=b, preNum=1)
    const preMatch = baseVersion.match(/^(.+?)(a|alpha|b|beta|rc|c)(\d*)$/i);
    let coreVersion = baseVersion;
    let preType = 0; // 0 = stable, -3 = alpha, -2 = beta, -1 = rc
    let preNum = 0;
    if (preMatch) {
      coreVersion = preMatch[1];
      const preLabel = preMatch[2].toLowerCase();
      preType =
        preLabel === "a" || preLabel === "alpha"
          ? -3
          : preLabel === "b" || preLabel === "beta"
            ? -2
            : -1; // rc or c
      preNum = preMatch[3] ? Number(preMatch[3]) : 0;
    }

    const parts = coreVersion.split(/[.-]/).map((seg) => Number(seg) || 0);
    // Append: preType (0 for stable, negative for pre-release), preNum, postNum
    return [...parts, preType, preNum, postNum];
  };

  const aN = normalise(a);
  const bN = normalise(b);
  const len = Math.max(aN.length, bN.length);
  for (let i = 0; i < len; i++) {
    const diff = (aN[i] ?? 0) - (bN[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

// Update markdown
export const UPDATE_MD: Record<string, string> = {
  zh: `### QwenPaw如何更新

生产形态是 Docker 镜像。更新即重建镜像并重启容器，三个数据卷（\`qwenpaw-data\`、\`qwenpaw-secrets\`、\`qwenpaw-backups\`）中的数据会保留：

\`\`\`bash
bash scripts/docker_build.sh qwenpaw:latest
docker compose up -d --force-recreate
\`\`\`

本地开发（源码）：拉取最新代码后 \`bun install\`，再重启后端与前端开发服务器。

升级完成后，\`GET /api/version\` 应返回新版本号。`,
  en: `### How to update QwenPaw

Production runs as a Docker image. Updating means rebuilding the image and restarting the container; data in the three volumes (\`qwenpaw-data\`, \`qwenpaw-secrets\`, \`qwenpaw-backups\`) is preserved:

\`\`\`bash
bash scripts/docker_build.sh qwenpaw:latest
docker compose up -d --force-recreate
\`\`\`

For local development (from source): pull the latest code, run \`bun install\`, then restart the server and the console dev server.

After upgrading, \`GET /api/version\` should report the new version.`,
};
