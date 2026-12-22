# Releasing QwenPaw

The only distribution is the Docker image built from `deploy/Dockerfile`. CI (`.github/workflows/ci.yml`) runs on push and pull requests. Pushing a `v*.*.*` tag triggers `.github/workflows/docker.yml`, which builds and publishes the image to GHCR (`ghcr.io/<owner>/<repo>:<version>`) and creates a GitHub Release.

## Cut a release

1. **Bump the version.** `package.json` is the single version source. Edit its `"version"` field, e.g. `2.3.2b1` -> `2.3.3b1` (beta) or `2.3.3` (stable).
2. **Gate.** Run the local checks:
   ```bash
   bun install
   bun run check && bun run lint && bun run fmt:check
   bun run test:server
   bun run test:console && bun run build
   ```
3. **Tag and push.** Make sure `package.json` `"version"` matches the tag, then push the tag:
   ```bash
   git tag v<version>
   git push origin v<version>
   ```
   The image workflow fails when the tag and `package.json` version differ. It publishes `ghcr.io/<owner>/<repo>:<version>` for `linux/amd64` and `linux/arm64`; a stable release also gets `<major>.<minor>`, `<major>` and `latest` tags, while beta/rc releases only get `<version>` and `v<version>`. A GitHub Release is created automatically (beta/rc are marked as prerelease). Local builds still work via `bash scripts/docker_build.sh qwenpaw:latest`.

## Version types

| Type | `package.json` version | Image tags |
|------|-------------------------------|------------|
| beta / rc | `2.3.3b1`, `2.3.3rc1` | `v<version>`, `<version>` |
| stable | `2.3.3` | `v<version>`, `<version>`, `<major>.<minor>`, `<major>`, `latest` |

The version string is reported by `GET /api/version` and shown in the Console.
