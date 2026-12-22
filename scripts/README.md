# Scripts

Run from **repo root**.

## Build Docker image (production)

```bash
bash scripts/docker_build.sh [IMAGE_TAG] [EXTRA_ARGS...]
```

- Default tag: `qwenpaw:latest`. Uses `deploy/Dockerfile` (multi-stage: builds console with Bun, then runtime stage runs the TypeScript server on Bun).
- Version is read from `server/package.json`.
- Example: `bash scripts/docker_build.sh myreg/qwenpaw:v1 --no-cache`.

## Sync latest buildx tag

```bash
bash scripts/docker_sync_latest.sh
```

- Installs/updates the docker buildx CLI plugin and retags the latest pre-release build as `:latest`.

## Frontend SDK version test

```bash
bun scripts/tests/test_frontend_sdk_versions.mjs
```
