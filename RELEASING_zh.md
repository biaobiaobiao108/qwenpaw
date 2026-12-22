# 发布 QwenPaw

唯一分发物是 `deploy/Dockerfile` 构建的 Docker 镜像。CI（`.github/workflows/ci.yml`）在 push 与 pull request 时触发；推送 `v*.*.*` tag 触发镜像 workflow（`.github/workflows/docker.yml`），构建并发布到 GHCR（`ghcr.io/<owner>/<repo>:<version>`），同时自动创建 GitHub Release。

## 发一个版本

1. **改版本号。** `package.json` 是唯一版本源，改其 `"version"` 字段，如 `2.3.2b1` -> `2.3.3b1`（beta）或 `2.3.3`（正式版）。
2. **跑门禁：**
   ```bash
   bun install
   bun run check && bun run lint && bun run fmt:check
   bun run test:server
   bun run test:console && bun run build
   ```
3. **打 tag 并推送。** 确认 `package.json` 的 `"version"` 与 tag 一致，然后推送：
   ```bash
   git tag v<version>
   git push origin v<version>
   ```
   tag 与 `package.json` 版本不一致时镜像 workflow 直接失败。镜像 workflow 发布 `ghcr.io/<owner>/<repo>:<version>`（`linux/amd64` 与 `linux/arm64`），正式版同时获得 `<major>.<minor>`、`<major>`、`latest` tag；beta/rc 只有 `<version>` 与 `v<version>` 两个 tag。GitHub Release 自动创建（beta/rc 标记为 prerelease）。本地构建仍可用 `bash scripts/docker_build.sh qwenpaw:latest`。

## 版本类型

| 类型 | `package.json` 版本 | 镜像 tag |
|------|-------------------------------|------------|
| beta / rc | `2.3.3b1`、`2.3.3rc1` | `v<version>`、`<version>` |
| 正式版 | `2.3.3` | `v<version>`、`<version>`、`<major>.<minor>`、`<major>`、`latest` |

版本号可通过 `GET /api/version` 查看，Console 中也会显示。
