# app-manifest

`@fx/app-manifest` defines what a workspace app is on disk: its `manifest.json`, the bundle of files beside it, and the checks a bundle must pass before the cloud stores it. It is pure (no network, no database); the store that keeps the files is in `packages/db/src/appBlobs.ts`.

Sources:
- `packages/app-manifest/src/manifest.ts`
- `packages/app-manifest/src/bundle.ts`
- `packages/app-manifest/src/jsonSchema.ts`
- `packages/app-manifest/app-manifest.schema.json`
- `packages/app-manifest/package.json`
- `packages/db/src/appBlobs.ts`
- `packages/db/src/appCatalog.ts`
- `packages/db/migrations/1162_app_blobs.sql`

## The manifest and the bundle checks

The manifest is a strict object with a closed scope list and an optional backend block. `app-manifest.schema.json` is the same rules as JSON Schema, generated with `pnpm --filter @fx/app-manifest gen` and vendored by the engine repo; every file under `fixtures/` is run through Ajv, which shares no code with the zod source. `validateBundle` refuses unsafe or repeated paths, too many or too large files and a missing entry, each with its own code, and a passing bundle gets a version hash that covers the manifest, so a changed scope changes it. Files are served with the type their path gives. The scope list (`APP_SCOPES` in `packages/app-manifest/src/manifest.ts`, mirrored with `maxItems` 14 in `packages/app-manifest/app-manifest.schema.json`) has 14 names; the newest, `model:call`, is the one for an app's model call through the gateway (#1657).

## The bundle store

`app_blobs` keeps each file once, keyed by the sha256 of its bytes. `app_blob_refs` lists the files of a holder (a version) and its foreign key stops a listed blob being deleted. No tenant role reads either table; everything goes through six definer functions (`app_blob_put`, `has`, `link`, `unlink`, `read`, `sweep`), scoped to the session account. `put` re-hashes the bytes in the database. `BundleStore` is the interface; `PgBundleStore` is the Postgres implementation, so an object store can replace it later. `storeBundle` validates, then stores and lists the files in one transaction, so a refused bundle stores nothing.

A file list is checked before any SQL runs. `assertValidFilePaths` (`packages/db/src/appBlobs.ts`) refuses a repeated path, and any path the table's own `app_blob_refs_path_check` would refuse (1 to 200 characters, `/`-separated segments of letters, digits and `. _ @ + ~ -`, no `.` or `..` segment, no leading, trailing or doubled `/`). `PgBundleStore.link` and `AppCatalog.createVersion` both call it, and it throws `InvalidFilesError`, which the owner routes answer as `422 invalid_files`. If a bad path still reaches the database, `appCatalogCode` maps the primary-key and path-check violations on `app_blob_refs` to the same `invalid_files` instead of a 500 (#1635).

## Catalog readers for the window host and the consent screen

`installRecords` and `versionBackends` in `packages/db/src/appCatalog.ts` read through the account-scoped `app_export_installs()` and `app_export_versions()` functions, so they need no new migration and give `app_user` no table privilege. `installRecords` returns each installed app's install id and entry file, which the window host needs. `versionBackends` returns, per version, whether the manifest declares a backend, the hosts it may reach (`egress`) and the secrets whose own host is also allowed (`egress_from_secret`), so the consent screen shows an owner every host before they approve it (#1643).
