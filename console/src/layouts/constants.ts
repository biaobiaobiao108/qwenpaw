// URLs

export const GITHUB_URL = "https://github.com/agentscope-ai/QwenPaw" as const;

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
