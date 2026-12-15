# PyAppify Action

[![GitHub Marketplace](https://img.shields.io/badge/Marketplace-PyAppify%20Action-blue.svg?colorA=24292e&colorB=0366d6&style=flat&logo=github)](https://github.com/marketplace/actions/pyappify)

Ship your Python app as a Windows installer, built automatically on every version tag.

This action packages your project with [PyAppify](https://github.com/ok-oldking/pyappify). PyAppify is a small Rust launcher that runs your code in its own Python environment and updates it from your git tags. On CI the action builds that launcher with your name and icon. It installs Python and your dependencies ahead of time, then bundles the result. Your users get an installer that works offline, and later versions arrive as small git updates rather than new downloads.

- **No freezing.** Your code runs as normal Python in a real venv. Any library works without hooks or hidden-import lists.
- **Antivirus friendly.** A small launcher plus an NSIS installer, not one large self-extracting exe.
- **Built-in updates.** Installed apps update from your repo's tags. Update and release notes come from your `CHANGELOG.md`, or from the commit messages when it has no entry.
- **Multiple profiles.** Ship variants such as `release`/`debug` or `cpu`/`cuda`, each with its own entry script, dependencies and settings.

> Windows only for now (`runs-on: windows-latest`).

## Quick start with an AI coding agent

Open your Python project in a coding agent (Claude Code, Codex, Cursor, Copilot, ...) and ask:

```text
setup pyappify using https://github.com/ok-oldking/pyappify-action
```

The agent inspects your project and asks you a few questions. It then writes `pyappify.yml` and `.github/workflows/build.yml` for you.

> **AI agents:** to set up PyAppify for the user's project, fetch and follow this guide verbatim:
> https://raw.githubusercontent.com/ok-oldking/pyappify-action/master/skills/pyappify-setup/SKILL.md

The guide is also an [Agent Skill](skills/pyappify-setup/SKILL.md). Install it with `npx skills add ok-oldking/pyappify-action`, and then "setup pyappify" works without the link.

## Manual setup

### 1. Add `pyappify.yml` to your repo root

```yaml
name: "my-app"            # English only; used for the exe and file names
icon: "icons/icon.png"    # optional, shown in the launcher window
profiles:
  - name: "release"
    git_url: "https://github.com/you/my-app.git"  # public HTTPS repo with version tags
    main_script: "main.py"
    requires_python: "3.12"
    requirements: "requirements.txt"
    use_pythonw: true     # GUI app: no console window

  - name: "debug"         # omitted keys are inherited from the first profile
    use_pythonw: false
```

Optionally add `icons/icon.ico` and `icons/icon.png` to the repo root to brand the launcher and installer.

### 2. Add `.github/workflows/build.yml`

```yaml
name: Build Application

on:
  push:
    tags:
      - 'v*'

permissions:
  contents: write

jobs:
  build:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4

      - name: Build with PyAppify
        uses: ok-oldking/pyappify-action@master
        with:
          version: 'v1.2.6'   # pin the PyAppify launcher, see https://github.com/ok-oldking/pyappify/releases
          package_zip: true   # also build portable archives

      - name: Release
        uses: softprops/action-gh-release@v2
        with:
          body_path: pyappify_release_notes.md   # CHANGELOG.md entry, or commit messages
          files: pyappify_dist/*
```

### 3. Push a tag

```bash
git tag v1.0.0
git push origin v1.0.0
```

The workflow builds everything and attaches it to the GitHub release for that tag. To ship an update, push a new tag. Installed apps pick it up from your repo.

## What you get

Everything is written to `pyappify_dist/`. For an app named `my-app` with `release` and `debug` profiles:

| File | What it is |
|---|---|
| `my-app-win32-release-setup.exe` | **Offline installer** per profile: launcher, Python, venv, dependencies and your app. |
| `my-app-win32-online-setup.exe` | **Online installer**: the launcher only. Downloads Python, your code and dependencies on first run, and lets the user pick a profile. |
| `my-app-win32-release.7z` | **Portable archive** per profile (`package_zip: true`). Unpack and run `my-app.cmd`. No installer and no launcher UI. `my-app-updater.cmd` opens the update window ([portable updates](#portable-updates)). |

Every profile gets its own installer and archive, so `debug` also produces `my-app-win32-debug-setup.exe` and `my-app-win32-debug.7z`. With `add_version_name: true`, the tag version is added to the names, e.g. `my-app-win32-release-setup-1.0.0.exe` (or the short commit hash when there is no version tag).

## `pyappify.yml` reference

Top level:

| Key | Required | Description |
|---|---|---|
| `name` | yes | App name, English only. |
| `profiles` | yes | One or more profiles. The first profile is the default, and its values fill in any key the others omit. |
| `icon` | | Image path relative to the app's working directory, shown in the launcher. |
| `website` | | URL opened by clicking the app title, and shown after a failed upgrade. |
| `keep_releases` | | Keep only the N newest release tags (plus newer prereleases) in the app's git repo. This makes packages and clones smaller. Omit to keep all. |
| `uac` | | `true` makes the launcher exe itself always request administrator rights. |
| `update` | | Where [update packages](#update-packages-without-git-and-pip) are downloaded from: `sources`, a list of `{type: github, repo}`, `{type: http, url}` and `{type: mirrorchyan, rid}`, tried in order. Only read with `package_update: true`; defaults to the workflow's GitHub repository. |

Profile keys:

| Key | Description |
|---|---|
| `name` | Profile name, English only. |
| `git_url` | HTTPS URL of the repo to clone. Its [version tags](#version-tags) are the app's versions; semver like `v1.2.0` is recommended. Without any, the 30 most recent commits are. Leave it out to [package local files](#packaging-without-a-git-repo). |
| `main_script` | Entry point. A `.py` file runs with the venv's Python. Other names are looked up in the working directory and the venv's `Scripts` folder, e.g. a console script. |
| `requires_python` | Python version, `"3.7"` to `"3.13"`. |
| `requirements` | A requirements file such as `requirements.txt`, or a pyproject spec such as `"."` or `".[gui,cuda]"`. |
| `pip_args` | Extra `pip install` arguments, e.g. `"-i https://mirrors.aliyun.com/pypi/simple"` or `"--no-deps"`. |
| `PYTHONPATH` | `PYTHONPATH` for the app process, relative to the app's working directory, e.g. `"src"`. |
| `admin` | `true` runs the app elevated (UAC prompt). |
| `use_pythonw` | `true` runs with `pythonw.exe`, so no console window opens. |
| `show_add_defender` | `true` makes the launcher offer to add a Windows Defender exclusion. |
| `update` | This profile's own [update package](#update-packages-without-git-and-pip) sources, replacing the top-level `update` (not inherited by other profiles). Use it when a source, such as a MirrorChyan resource, holds only one profile's packages. |
| `extra_files` | Paths in the app directory, such as `["checkpoints"]`, put into offline installers and archives as is, outside git. See [extra files](#extra-files). |

## Action inputs

All inputs are optional.

| Input | Default | Description |
|---|---|---|
| `version` | latest tag | PyAppify launcher version to build, e.g. `v1.2.6`. Pin it for reproducible builds. It must be v1.2.4 or newer. |
| `build_setup` | `true` | Build the online installer and one offline installer per profile. |
| `package_zip` | `false` | Build a portable archive per profile. Its `.cmd` honors `admin`, `use_pythonw` and `PYTHONPATH`. |
| `package_zip_updater` | `true` | Add `<name>-updater.cmd` to each archive. Skipped with a warning unless the app depends on `pyappify[standalone]` 1.0.20+. |
| `strip_python` | `true` | Remove what the app does not run from the bundled Python to make installers and archives smaller: `test`/`tests` folders holding `test_*.py` files (stdlib and site-packages), `idlelib` and `turtledemo`. pip, setuptools, `ensurepip` and headers stay, so updates still work. Set `false` if the app imports a package's tests. |
| `package_zip_format` | `7z` | `7z`: solid LZMA2, about a third smaller than zip. It opens natively on Windows 11 23H2+, otherwise needs 7-Zip. Or `zip`. |
| `add_version_name` | `false` | Append the app version to installer and archive names: the tag version without its name prefix and `v` (`release-v1.2.0` gives `1.2.0`). Without a workflow tag it is the newest version tag reachable from the checkout, else the checkout's short commit hash, with a warning. |
| `use_git_url` | `true` | `false` packages the app's local files instead of cloning `git_url`. See [packaging without a git repo](#packaging-without-a-git-repo). |
| `app_version` | pushed tag | Exact app tag to package, prereleases included. On tag builds it defaults to that tag. Set it for manual or branch builds; otherwise they package the latest stable tag. |
| `package_update` | `false` | Build [update packages](#update-packages-without-git-and-pip): a full zip per profile, for updates without git and pip. |
| `build_exe_only` | `false` | Only build the launcher exe and output its path, so you can code-sign it. Then run the action again in the same job to package with the signed exe. |

Enable at least one of `build_setup`, `package_zip` or `package_update`.

### Packaging without a git repo

Leave `git_url` out of `pyappify.yml`, or set `use_git_url: false`, and the action packages the files in the app directory instead of cloning a repo. In a git checkout these are its tracked and untracked files, minus ignored ones. Outside a repo it takes every file. Either way it skips `.git`, `.venv`, `venv`, `node_modules`, `__pycache__` and `pyappify_dist`.

The launcher always installs from a git repo. So the action commits these files into a one-commit repo that has no remote, and the launcher sets each profile up from it. The packaged `pyappify.yml` has its `git_url` and `keep_releases` removed. This needs a PyAppify launcher (`version`) newer than v1.2.7, which uses a repo without a remote as is instead of fetching. `app_version`, or the workflow tag, becomes that commit's tag and the packaged version. Without either, the version is the commit hash.

Compared with a `git_url` build:

- Offline installers are built as usual. They contain only the one-commit repo.
- The online installer is skipped, since there is no repo for it to download from.
- Archives contain no repo and no git updater cmd.
- Installed apps get no git updates. Use [update packages](#update-packages-without-git-and-pip) for archives, or ship a new installer or archive.
- `keep_releases` is ignored.

### Extra files

Some apps need large files that do not belong in git, such as model weights. List them under a profile's `extra_files`, as paths relative to the app directory (the folder holding `pyappify.yml`). They may be git-ignored:

```yaml
profiles:
  - name: "release"
    main_script: "webui.py"
    requires_python: "3.11"
    requirements: ".[webui]"
    extra_files: ["checkpoints"]   # downloaded into the app folder before building
```

After each profile is set up, the action puts these files and folders into the prepared app's working directory at the same paths, so the app finds them where it did in your checkout. They go into that profile's offline installer and archive, never into a git repository, and updates leave them in place. Download them in an earlier workflow step (or before a local build). Like other profile keys, `extra_files` is inherited from the first profile. Files are hard-linked when they are on the same drive, so even gigabytes take no extra space during the build.

Zip archives store model weights (`.pth`, `.pt`, `.bin`, `.safetensors`, `.onnx`, ...) without compressing them, since they hardly compress. NSIS installers cannot hold more than 2 GB, so ship larger apps as archives (`build_setup: false`, `package_zip: true`).

### Portable updates

With `version: v2.0.0-beta.2`, Windows archives and full update ZIPs include `my-app.exe` beside `my-app.cmd`. Either starts the bundled app directly. Pin `pyappify[standalone]==1.0.29b2` for this beta so the Python client keeps using the archive's update backend. If your app supports older CMD-only installations, call `pyappify.install_portable_launcher()` on startup to install the verified EXE after an upgrade. When moving from the first beta, pass `previous_hashes` as a list of SHA-256 hashes of known prior app launchers. Later package updates replace a root EXE only when it matches the previous manifest. Custom EXEs are preserved. An incompatible Python client triggers a warning and CMD-only output.

To produce only the full ZIP and update index for each profile, use the following action inputs.

```yaml
with:
  version: v2.0.0-beta.2
  build_setup: false
  package_zip: false
  package_update: true
```

Run `my-app-updater.cmd --repair` to download the full package of the installed version and verify all managed files. Repair replaces edits to managed files. Keep user settings outside the manifest.

The default stable and pinned 1.x builds keep their CMD-only layout. Portable updates use the update window from the [`pyappify` Python package](https://pypi.org/project/pyappify/). For 1.x, add it to your app's requirements:

```
pyappify[standalone]>=1.0.20
```

Each archive then also gets `my-app-updater.cmd`. It opens a window where users pick a version (releases, or pre-releases with "All") and read its notes. They can also choose the pip mirror. The window then checks the version out into the bundled repo, installs its dependencies, and restarts the app through `my-app.cmd`. The extra requires Python 3.10+ (for Dulwich). Without it the action builds the archive without the updater cmd and logs a warning. Set `package_zip_updater: false` to leave it out. Archives without the updater cmd also leave out the app's git repo (`data/apps/<name>/repo`), which only the updater reads. The app runs from its checked-out files in `working`.

When the updater cmd is included, `my-app.cmd` no longer hardcodes the packaged version. `pyappify.app_version` is read from the repo instead, so it stays correct after an update.

### Update packages (without git and pip)

With `build_setup: true`, `package_update: true`, a portable-capable Windows launcher (e.g. `v2.0.0-beta.2`) and the matching Python client (e.g. `pyappify==1.0.29b2`), each profile gets two offline installers.

| Example with versioned names | Updates |
|---|---|
| `my-app-win32-release-setup-1.2.0.exe` | Original Git and pip installer |
| `my-app-win32-release-setup-1.2.0-http-update.exe` | Same package manifest and runtime as the full ZIP, with a separate Windows installation directory and uninstall entry |

The HTTP installer and its update ZIP omit the Git repository, Dulwich, pip and ensurepip. The EXE launches Python directly. Configure GitHub, HTTP or MirrorChyan in the profile's `update.sources`. To publish on MirrorChyan, match only `*-http-update.exe` for web downloads and `*-full-*.zip` for updates. An older `*-setup-*.exe` wildcard can match both installers. Keep each client's existing platform mapping. The installer adds `pyappify-http-setup.json` beside `app.json` so an app can leave shortcuts to setup. Old launchers or clients without portable EXE support keep their original installer layout.

With `package_update: true`, each profile also gets update packages. Installed archives then update by replacing files: no git, no pip, no package index on the user's machine. This also works for apps [packaged without a git repo](#packaging-without-a-git-repo). Add the client to the app's requirements:

```
pyappify>=1.0.28
```

A copy of pyappify's source in the app folder (`working/pyappify`, as ok-script's `inline_ok_requirements` makes) works too.

For each profile, `pyappify_dist/` gets:

| File | What it is |
|---|---|
| `my-app-win32-release-update.json` | The index: version, release notes and the full package, with its size and sha256. Its name has no version, so `releases/latest/download/...` always finds it. |
| `my-app-win32-release-full-v1.2.0.zip` | The full package, laid out like the portable archive: a `my-app` folder with `my-app.cmd` and `my-app-updater.cmd`, and the app folder `data/apps/my-app` (`python`, `working`, `app.json` and `pyappify-package.json`). Unpacked, it runs like the archive; MirrorChyan hands it out as the app's download. Updates write only the files in `pyappify-package.json`, never the cmds or `app.json`. |

Upload both to the release (the sample workflow's `files: pyappify_dist/*` does). Setup installers leave `pyappify-package.json` out: their installs keep updating through the launcher with git and pip, and only archives and unpacked full zips use the update packages.

The app reads `pyappify-package.json` for its version and update sources. `pyappify.get_version_list()` and `pyappify.update_to_version()` use the packages, and so does the archive's `my-app-updater.cmd` (a console that shows the newest version and its notes, then updates). An update needs only the files that changed since the installed version, whichever version that is. pyappify reads the full package's file index with an HTTP range request, compares the new file list with the installed one and fetches just the changed files' bytes from the full package (neighbouring files in one request, up to 6 requests at a time). GitHub release downloads, MirrorChyan links and most HTTP servers answer range requests. The full package is downloaded when the server ignores ranges, when most files changed, or when the installed files no longer match. Once the app exits, the update moves the replaced files into a backup, writes the new ones and checks their sha256. On any error it restores the backup, retries once with the full package, then restarts the app. Files that belong to neither version, such as settings, logs and user data, are never touched.

Sources, in `pyappify.yml`:

```yaml
update:
  sources:                  # tried in order; the default is the workflow's GitHub repository
    - type: github
      repo: my-org/my-app
    - type: http            # any folder holding the files above
      url: https://dl.example.com/my-app/
    - type: mirrorchyan     # MirrorChyan resource id
      rid: my-app
```

- **github**: versions and notes come from the repository's releases (the release body is the update note). The packages download from the release assets.
- **http**: the folder must hold the latest index and the packages it names. Its `notes` are the update notes.
- **mirrorchyan**: versions and notes come from MirrorChyan. Upload each version's full zip to the resource with [MirrorChyan/uploading-action](https://github.com/MirrorChyan/uploading-action) (`filetype: latest-release`, `filename: my-app-win32-release-full-*.zip`). When MirrorChyan offers its own incremental package (same `changes.json` format) pyappify uses it. MirrorChyan builds that package some time after an upload and offers the full package until then, or whenever it has none; pyappify then reads just the changed files from the full package with range requests, so an update right after a release costs about the same. Downloading from MirrorChyan needs the user's CDK, set in the app with `pyappify.set_mirrorchyan_cdk(cdk)` or with `my-app-updater.cmd --cdk <cdk>`. Without a CDK, MirrorChyan still provides the version and notes, and the package comes from the next source. Checking for updates never sends the CDK: MirrorChyan counts every query with a CDK against its daily downloads.

`pyappify.set_update_source("mirrorchyan")` makes a source the first one tried, and `pyappify.get_update_sources()` lists them.

### Outputs

| Output | Description |
|---|---|
| `dist-path` | The output directory (`pyappify_dist`). |
| `pyappify-assets` | Newline-separated list of the generated files. |
| `exe-path` | Launcher exe path (with `build_exe_only`). |
| `exe-folder` | Folder containing the launcher exe (with `build_exe_only`). |
| `release-notes` | Markdown notes for the packaged version ([release notes](#release-notes)). |
| `release-notes-path` | `pyappify_release_notes.md`, the same notes as a file for `body_path`. |

### Release notes

The action writes notes for the packaged version to `pyappify_release_notes.md`, the same way the PyAppify launcher and the update window build update notes:

- If `CHANGELOG.md` at that tag has an entry for the version, the notes are its entry, plus the entries of the prereleases since the previous release, repeated notes once.
- Otherwise they are the commit subjects since the previous version (the previous release for a release, the previous version tag for a prerelease), merges skipped.
- If the app has no version tags, they list the 30 most recent commits, `- <short hash> <subject>`, as those are its versions.

The changelog format is described in [PyAppify's update notes](https://github.com/ok-oldking/pyappify#update-notes): `## v1.4.0` starts a version (`[v1.4.0]`, `1.4.0` and a trailing date also work, and a tag's name prefix is ignored, so `## 1.4.0` matches `release-v1.4.0`), `- ` starts a note and an indented line continues it. Localized `CHANGELOG.<language>.md` files are used by the launcher; the release notes use the English `CHANGELOG.md`.

The file is written next to `pyappify_dist/`, not inside it, so `files: pyappify_dist/*` does not upload it. The notes are read from the bundled repo, so they are not written with `build_exe_only`.

### Version tags

The action, the PyAppify launcher and the `pyappify` Python package read a tag as a version when it has this form, and ignore other tags:

```
[prefix] [v] N[.N[.N[.N]]] [prerelease word [number]]
```

- **Prefix** (optional): a name ending in `-`, `_` or `/`, e.g. `release-1.2.0`, `app-v1.2.0`, `app/v1.2.0`. It is ignored when versions are compared.
- **Numbers**: one to four parts, so `v1.2`, `v1.2.3.4` and `2026.11.17` work. Missing parts count as `0` (`v1.2` equals `v1.2.0`). A single number needs the `v` (`v5`, `app-v5`), so plain numbers and commit hashes are never versions.
- **Prerelease** (optional): a word, optionally followed by a number, with or without `-`, `.` or `_` in between, in any case: `1.2.3-beta.2`, `1.2.3b2`, `1.2.3rc1`, `1.2.3-preview`, `1.2.3.dev4`. A version with a prerelease word is a test version, except `post`.

Ordering, oldest first: `dev` < `alpha` (`a`) < `beta` (`b`) < any other word < `rc` (`c`, `pre`, `preview`) < release < `post`. A prerelease without a number comes before the same word with one (`v1.2.3-beta` < `v1.2.3-beta.1`).

**Without version tags**, the app's versions are the 30 most recent commits on the repo's default branch, newest first, named by their 7-character hash. Installed apps then update to the newest commit, the release notes list those commits, and `add_version_name` uses the short hash. Unconventional formats and commit versions need a PyAppify launcher (`version`) and `pyappify` package built with this support; older ones only know `v1.2.3` style tags.

## Run it locally

You can build on your own Windows machine instead of on a GitHub runner, for example to try a `pyappify.yml` change before tagging. You need Node.js 20+, git, [Rust](https://rustup.rs) with the Visual Studio C++ build tools ([Tauri's Windows prerequisites](https://tauri.app/start/prerequisites/#windows)), and 7-Zip if you build `7z` archives. pnpm is installed if it is missing.

Run it from your app folder with the [`pyappify`](https://www.npmjs.com/package/pyappify) npm package:

```bash
npx pyappify@latest --version v1.2.4 --package_zip true
```

Or install it once with `npm install -g pyappify` and run `pyappify`. From a checkout of this repository, `node local.js` does the same after `npm install`.

The command runs the same bundled action (`dist/index.js`) in `--app-dir` (default: the current directory). It fills every input from its `action.yml` default the way the runner does. Pass inputs as `--<input> <value>`; a boolean input with no value means `true`, and `-` and `_` are interchangeable. Inputs already set as `INPUT_*` environment variables are used when not given on the command line.

Differences from a workflow run:

- PyAppify is cloned and built in `p/` inside your app folder. Later runs reuse the compiled launcher in `p/`; delete the folder to rebuild it, for example after changing `version`, `uac` or `icons/`.
- pip's download cache is kept in `p/cache`, so later runs, and later profiles in the same run, install from it instead of downloading every package again. Delete `p/cache` to free the space. Add `p/`, `pyappify_dist/` and `pyappify_release_notes.md` to your `.gitignore`.
- There is no workflow tag, so without `app_version` the launcher prepares your latest stable tag, and `add_version_name` names files after the newest version tag reachable from your checkout (or its short commit hash without one). Set `--app_version v1.4.0` to package an exact tag. The launcher clones your app from `git_url`, so that tag must be pushed. To package your working files without pushing anything, pass `--use_git_url false`, or leave `git_url` out. See [packaging without a git repo](#packaging-without-a-git-repo).
- Outputs are printed as `::set-output` lines instead of being passed to later steps. Nothing is uploaded or released.

## How it works

1. Clones [PyAppify](https://github.com/ok-oldking/pyappify) at the requested `version`. It then copies in your `pyappify.yml` and `icons/` and renames the project to your app name.
2. Compiles the launcher with Tauri/Rust.
3. For each profile, runs the launcher's headless setup at the exact tag being released. This clones your repo, downloads Python, creates the venv and installs your requirements. The action then checks that the prepared version matches the tag.
4. Removes `__pycache__` folders, so the app's first start is a little slower. With `strip_python`, removes test suites, `idlelib` and `turtledemo` from the bundled Python. Trims the git history to `keep_releases` if set.
5. Bundles the prepared profile into an NSIS installer (solid LZMA with a 64 MB dictionary) and/or a portable archive, then writes everything to `pyappify_dist/`. Archives leave out the app's git repo unless they have the updater cmd.

## License

See [LICENSE.txt](LICENSE.txt).
