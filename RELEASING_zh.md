# 发布 QwenPaw

唯一分发物是 `deploy/Dockerfile` 构建的 Docker 镜像。没有 CI：GitHub workflow 已删除，发布全程手动。

## 发一个版本

1. **改版本号。** `server/package.json` 是唯一版本源，改其 `"version"` 字段，如 `2.3.2b1` -> `2.3.3b1`（beta）或 `2.3.3`（正式版）。
2. **跑门禁：**
   ```bash
   bun install
   bun run check && bun run lint && bun run fmt:check
   bun run test:server
   bun run --cwd console test && bun run --cwd console build
   ```
3. **构建并推送。** 镜像内版本取自 `server/package.json`：
   ```bash
   bash scripts/docker_build.sh <镜像仓库>/qwenpaw:<version>
   docker push <镜像仓库>/qwenpaw:<version>
   ```
   正式版再同步 `latest`：
   ```bash
   docker tag <镜像仓库>/qwenpaw:<version> <镜像仓库>/qwenpaw:latest
   docker push <镜像仓库>/qwenpaw:latest
   ```
4. **打 tag（可选，仅作发布记录）：**
   ```bash
   git tag v<version>
   git push origin v<version>
   ```

## 版本类型

| 类型 | `server/package.json` 版本 | 镜像 tag |
|------|-------------------------------|------------|
| beta / rc | `2.3.3b1`、`2.3.3rc1` | 只推 `<version>` |
| 正式版 | `2.3.3` | `<version>` + `latest` |

版本号可通过 `GET /api/version` 查看，Console 中也会显示。
