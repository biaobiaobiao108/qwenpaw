# Scripts

Run from **repo root**.

## Build Docker image (production)

```bash
bash scripts/docker_build.sh [IMAGE_TAG] [EXTRA_ARGS...]
```

- Default tag: `qwenpaw:latest`. Uses `deploy/Dockerfile` (multi-stage: builds console with Bun, then runtime stage runs the TypeScript server on Bun).
- Version is read from `package.json`.
- Example: `bash scripts/docker_build.sh myreg/qwenpaw:v1 --no-cache`.

## Restore the latest GHCR tag

The release workflow sets `latest` for stable versions. To point it back to a published version, sign in to GHCR with write access and run `bash scripts/docker_sync_latest.sh <major.minor.patch>` with Docker Buildx installed. This changes the published tag for all users of this repository.

For a local rollback, set `QWENPAW_IMAGE` in Compose instead. See the [deployment guide](../docs/quickstart.en.md).
