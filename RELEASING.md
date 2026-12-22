# Releasing QwenPaw

The only distribution is the Docker image built from `deploy/Dockerfile`.
There is no CI: GitHub workflows were removed, so publishing is manual.

## Cut a release

1. **Bump the version.** `server/package.json` is the single version source.
   Edit its `"version"` field, e.g. `2.3.2b1` -> `2.3.3b1` (beta) or `2.3.3` (stable).
2. **Gate.** Run the local checks:
   ```bash
   bun install
   bun run check && bun run lint && bun run fmt:check
   bun run test:server
   bun run --cwd console test && bun run --cwd console build
   ```
3. **Build and push.** The tag inside the image comes from `server/package.json`:
   ```bash
   bash scripts/docker_build.sh <registry>/qwenpaw:<version>
   docker push <registry>/qwenpaw:<version>
   ```
   For a stable release also retag as `latest`:
   ```bash
   docker tag <registry>/qwenpaw:<version> <registry>/qwenpaw:latest
   docker push <registry>/qwenpaw:latest
   ```
4. **Tag the repo** and create a GitHub release for the notes (optional, docs only):
   ```bash
   git tag v<version>
   git push origin v<version>
   ```

## Version types

| Type | `server/package.json` version | Image tags |
|------|-------------------------------|------------|
| beta / rc | `2.3.3b1`, `2.3.3rc1` | `<version>` only |
| stable | `2.3.3` | `<version>` + `latest` |

The version string is reported by `GET /api/version` and shown in the Console.
