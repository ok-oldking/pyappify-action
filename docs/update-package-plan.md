# Plan: update packages (updates without git and pip)

Status: phases 1-3 implemented (action `package_update`, pyappify 1.0.24 `package_update` / `package_apply`, MirrorChyan source). Phase 4 (launcher) is open.

## Goal

Ship app updates as plain file packages instead of `git checkout` + `pip install`:

- An **incremental package** per version, holding only the files that changed (app code
  *and* the bundled Python's site-packages), plus a list of files to delete.
- A **full package** as the fallback whenever no incremental package fits the installed
  version, or applying one fails.
- Downloaded over HTTP: **GitHub Releases** by default, any **other HTTP server**, and
  optionally **MirrorChyan** with the user's CDK.
- Update notes from the **GitHub release body**, or from **MirrorChyan's release note**.
- Built only when the new action input `package_update` is `true` (default `false`).

It also gives apps packaged without git (`use_git_url: false`) an update path, which they
have none of today.

## 1. What gets packaged

The unit of an update is one profile's app folder as the action already prepares it:

```
data/apps/<name>/python/    bundled Python + site-packages (after strip_python)
data/apps/<name>/working/   app files + extra_files
```

`repo/` is never part of it (no git). `__pycache__` is already removed.

### Manifest (`manifest.json`, one per profile and version)

```json
{
  "format": 1,
  "app": "my-app", "profile": "release", "platform": "win32",
  "version": "v1.4.0",
  "python": "3.12.7",
  "files": { "python/python.exe": { "size": 103192, "sha256": "…" },
             "working/main.py":   { "size": 2048,   "sha256": "…" } }
}
```

Paths are relative to `data/apps/<name>/`, forward slashes, sorted. It is written into the
packaged app as `data/apps/<name>/pyappify-package.json` too, so the client knows its own
version and file list without git.

### Full package

`<name>-<platform>-<profile>-full-<version>.zip` (or 7z): every manifest file, rooted like
the app folder, plus `manifest.json`. Use **zip** for MirrorChyan uploads (it diffs zips
itself, see §4); 7z stays available for GitHub/HTTP.

### Incremental package

`<name>-<platform>-<profile>-delta-<from>-<to>.zip`:

- files whose sha256 differs from, or is missing in, the `<from>` manifest;
- `manifest.json` of `<to>` (the full target file list);
- `changes.json`: `{ "from": "v1.3.0", "to": "v1.4.0", "deleted": [...], "modified": [...], "added": [...] }`.

Building a delta needs only the **previous manifest**, not the previous package: the new
files come from the current build. So CI downloads a few KB per base version.

- Deltas are built from the last `update_delta_count` versions (default 3; releases only,
  prereleases also count when the packaged version is a prerelease, as in release-notes.js).
- A delta larger than `update_delta_max_ratio` × full size (default 0.7) is skipped; the
  client then takes the full package.
- A Python version change (manifest `python` differs) still diffs normally; it is just large.

### Index (`<name>-<platform>-<profile>-update.json`)

Fixed name without a version, so `releases/latest/download/<index>` always resolves:

```json
{
  "format": 1, "version": "v1.4.0", "prerelease": false,
  "notes": "…markdown from release-notes…",
  "full":   { "file": "my-app-win32-release-full-v1.4.0.zip", "size": 0, "sha256": "…" },
  "deltas": [ { "from": "v1.3.0", "file": "…-delta-v1.3.0-v1.4.0.zip", "size": 0, "sha256": "…" } ]
}
```

`file` is relative to the index URL, so the same files work on any HTTP host.

### Where the previous manifest comes from (CI)

1. Input `update_base_url` if set (HTTP folder holding older `manifest` files), else
2. GitHub releases of the workflow repo: the previous version tags (sorted with
   `versions.js`), asset `<name>-<platform>-<profile>-manifest-<version>.json`
   (attached as a release asset for exactly this reason), via `GITHUB_TOKEN`.
3. Local builds: `pyappify_dist/` history folder or `--update-base` dir.

No previous manifest → only the full package, with a notice (first release).

## 2. Action changes (this repo)

| Item | Change |
|---|---|
| `action.yml` | `package_update` (bool, default `false`), `update_delta_count` (3), `update_delta_max_ratio` (0.7), `update_base_url` (optional), `update_package_format` (`zip`). |
| `pyappify.yml` | new top-level `update:` block (sources, channel), see §3. Embedded into the launcher and the package like the rest of the config. |
| new `update-package.js` | `buildManifest(appDir)`, `diffManifests(old, new)`, `createFullPackage`, `createDeltaPackage`, `buildIndex`, `fetchPreviousManifests`. With `update-package.test.js`. |
| `index.js` | per profile, after strip/extra_files/trim and before the archive step: write `pyappify-package.json`, then if `package_update` build manifest/full/deltas/index into `pyappify_dist/`. Reuses `create7zPackage` / archiver. Independent of `package_zip` and `build_setup` (but the installer and archive carry `pyappify-package.json`, so they can be updated by package later). |
| `release-notes.js` | reused as-is for `index.notes`. |
| `local.js` | `npx pyappify --package-update [--update-base <dir>]`. |
| Docs | `README.md`, `skills/pyappify-setup/SKILL.md`, `llms.txt` (per AGENTS.md: inputs and `pyappify.yml` options change together). Sample workflow including the MirrorChyan upload step. |
| `dist/` | `npm run build`. |

Validation: `package_update: true` with neither GitHub nor `update_base_url` reachable is
not an error (first release). `update.sources` with `mirrorchyan` but no `rid` is.

## 3. Runtime config (`pyappify.yml`)

```yaml
update:
  method: package            # package | git (default git when git_url is set, else package)
  channel: stable            # stable | beta (prereleases)
  sources:                   # tried in order; the user can pick in the update window
    - type: github           # default when omitted; repo from git_url or GITHUB_REPOSITORY
      repo: owner/name       # optional override
    - type: http
      url: https://dl.example.com/my-app/   # folder holding the index and packages
    - type: mirrorchyan
      rid: my-app            # MirrorChyan resource id; the user enters a CDK in the app
```

The CDK is never in the config or the package: the client asks for it and stores it in the
user's app state (next to the pip mirror choice), and never logs it or puts it in errors
(MirrorChyan takes it as a query parameter).

## 4. Sources

### GitHub (default)

- Check: `GET https://github.com/<repo>/releases/latest/download/<index>` (no API, no rate
  limit). Channel `beta`: `GET api.github.com/repos/<repo>/releases?per_page=10`, first
  release with that index asset.
- Notes: the GitHub **release body** of each version between installed and target (API
  `releases`), falling back to `index.notes` when the API is rate-limited.
- Download: asset URLs from the index, relative to the release download path.

### Other HTTP

- Check: `GET <url>/<index>`; the user uploads `pyappify_dist/` there (or the action
  publishes it in a later step). Notes: `index.notes`, plus older indexes' notes when
  `index.history` (optional, last N versions' notes) is present.
- Same index/package files as GitHub, so a user can mirror releases with `rsync`.

### MirrorChyan (optional)

- Upload (CI): the **full zip** per profile with `MirrorChyan/uploading-action@v1`
  (`filetype: latest-release`, `filename: <name>-win32-<profile>-full-*.zip`), and notes
  with `MirrorChyan/release-note-action@v1`, as ok-script-app already does. MirrorChyan
  computes its own incremental packages from consecutive full zips.
- Check: `GET https://mirrorchyan.com/api/resources/<rid>/latest?current_version=&cdk=&channel=&os=win&arch=x64&user_agent=pyappify`.
  Response gives `version_name`, `release_note`, and with a valid CDK `url`, `sha256`,
  `update_type` (`incremental`/`full`).
- Apply: an incremental MirrorChyan package must be applied with its own delete list
  (`changes.json`). **To verify before building:** the exact layout of MirrorChyan's
  incremental zip and whether it matches ours; if it does, the same applier serves both.
- No/invalid CDK: use MirrorChyan only for version + notes, download from the next source.
  Map MirrorChyan error codes (expired/invalid CDK, quota) to readable messages.
- The download URL is one-shot: request it again right before downloading.

## 5. Client: applying an update

Shared algorithm (written once in pyappify-python, mirrored later in the Rust launcher):

1. **Resolve**: read `pyappify-package.json` (installed version + file list). Ask the
   source for the latest version. Pick the delta whose `from` equals the installed version,
   else the full package.
2. **Download** to `data/apps/<name>/.update/<version>/`, resume-capable, verify sha256.
   A failed delta download falls back to the full package.
3. **Pre-check** (delta only): every `modified`/`deleted` file on disk must match the old
   manifest's hash. Mismatch (user-edited or corrupted install) → full package.
4. **Stop the app** (existing grace-period logic in `standalone_updater.py`).
5. **Apply** with a backup: move each replaced/deleted file to `.update/backup/`, then move
   new files in. Locked files (the running `python.exe`, loaded `.pyd`/DLLs) are renamed
   to `*.pyappify-old` first, which Windows allows, and cleaned on next start.
   Full package: replace manifest files, delete files that were in the old manifest and are
   not in the new one. **Files in neither manifest (user data, configs, logs) are never
   touched.**
6. **Verify** every target-manifest file's hash; on failure restore the backup, then
   retry once with the full package.
7. Write the new `pyappify-package.json`, restart the app with `PYAPPIFY_APP_VERSION`,
   `PYAPPIFY_APP_STARTING_VERSION`, `PYAPPIFY_UPDATE_NOTE` as today, drop `.update/`.

No git, no pip, no network besides the package download. Multi-version jumps without a
matching delta use the full package (no delta chaining in v1).

### Which client

- **pyappify-python** (`pyappify[standalone]`, the archive updater window): add a
  `package` transport beside the Dulwich one in `standalone.py` / `standalone_updater.py`,
  a source picker and CDK field in `_tk_updater.py`, notes from GitHub/MirrorChyan. The
  applier must not import from the files it replaces: it copies itself to `.update/` and
  runs with `python -I`, using only the stdlib (`urllib`, `zipfile`, `hashlib`) so it does
  not depend on site-packages being consistent mid-update.
- **PyAppify launcher (Rust)**: same algorithm for installed apps (`app_service.rs`),
  chosen when `update.method: package`. Later phase.
- The archive's `<name>-updater.cmd` is generated when `package_update` is on even
  without git (today local-source archives get none).

## 6. Phases

1. **Format + CI** (this repo): manifest, full, delta, index, previous-manifest lookup,
   `package_update` input, docs. Tests on fixture folders (added/modified/deleted, large
   delta skipped, no previous release).
2. **pyappify-python client**: package transport, applier, GitHub + HTTP sources, notes.
   Integration test: build v1 and v2 of the sample app here, update v1→v2 by delta and by
   full, and a corrupted v1 that must fall back to full.
3. **MirrorChyan**: source, CDK storage, error codes; verify its incremental zip layout;
   workflow sample with the upload/release-note actions.
4. **Launcher**: package updates for installed apps.

## Open questions

1. Client order: pyappify-python first (archives) or the Rust launcher first (installers)?
   Recommended: pyappify-python first; it already has the update window and job runner.
2. Should `package_update` imply `update.method: package` for git apps, or stay opt-in at
   runtime? Recommended: git apps keep git updates unless `update.method: package`.
3. Signed packages (e.g. minisign/Ed25519 over the index) to protect custom HTTP hosts —
   now or later? Recommended: later; sha256 over HTTPS for v1.
