# Desktop installation and GitHub builds

Installable desktop builds are produced by **Desktop Installers** in this repository's
GitHub Actions. Released installers are on the
[latest release](https://github.com/hyperdimensionalcomputingai/DataProbe/releases/latest).

## Download and install

| System | Download | Installation |
|---|---|---|
| macOS 11+ Apple Silicon | `DataProbe-<version>-macos-arm64.dmg` | Open the DMG and drag DataProbe into Applications. |
| Windows 10/11 x64 | `DataProbe-<version>-windows-x64-setup.exe` | Run the NSIS installer for the current user. It installs WebView2 if needed. |
| Linux x64 | `DataProbe-<version>-linux-x64.deb` | On Ubuntu 22.04+ / compatible Debian systems, use `sudo apt install ./<download>.deb`. |
| Linux x64 | `DataProbe-<version>-linux-x64.AppImage` | Mark executable with `chmod +x <download>.AppImage`, then run it. FUSE 2 may be required; `--appimage-extract-and-run` is an alternative. |

Download the ZIP for your target from a successful Actions run and extract it, or
use the matching asset from a versioned GitHub Release. These repositories are
private: HDC Labs repository access is required. Workflow artifacts expire after
30 days; versioned release assets are retained.

**These are internal builds without verified publisher signing.** macOS packages
use ad-hoc signatures and are not notarized. Gatekeeper may block opening; follow
Apple's per-app Privacy & Security approval only if you trust the download. Windows
may show Unknown Publisher/SmartScreen warnings, and organizational policy can block
installation. Follow your administrator's policy. Linux channel rules vary. Do not
disable system-wide security protections to install a build.

Compare the checksum before installation. The commands below check an extracted
Actions ZIP containing that platform’s checksum file and installers:

```sh
# macOS
shasum -a 256 -c SHA256SUMS.txt
# Linux
sha256sum -c SHA256SUMS.txt
```

A GitHub Release checksum file lists all platforms. If you download only your
installer, run `shasum -a 256 <download>` (macOS) or `sha256sum <download>` (Linux)
and compare its value with the matching line, rather than checking absent files.

On Windows, compare `Get-FileHash .\<download>.exe -Algorithm SHA256` with the
matching entry in `SHA256SUMS.txt`. **Checksums detect changed downloads; they do
not establish a verified publisher.**

DataProbe needs no Docker, Python, Rust, Node or sibling
checkout at runtime. Select an existing local Lance source or create the included
synthetic demo. The Windows installer can
download Microsoft's WebView2 runtime if missing; Linux needs the distribution's
GTK/WebKit runtime libraries.

## Compatibility identifiers

Storage directories, bundle identifiers, environment variables and wire formats are
implementation interfaces: changing them without a migration can lose access to
saved projects or workspace preferences. Configure DataProbe with the documented
`PROBE_*` settings.

## Workspace and updates

DataProbe stores settings, projects and its demo outside the application:

- macOS/Linux: `~/.config/dataprobe/`.
- Windows: `%LOCALAPPDATA%\HDC Labs\DataProbe\`.
- `PROBE_CONFIG` explicitly overrides this directory in either host.

Updates replace the installed application and preserve its workspace settings and
projects. The local Lance sources remain at their selected locations.
Keep only one running copy of the app during an update. A Desktop alias must point at the installed app;
a development shortcut into a checkout's `target/debug` is not a release install.

## Build and publication policy

The pipeline uses native matrices, locked dependencies, artifact inspection,
checksums and validation before publication. It builds three native
Rust targets: Apple Silicon, Windows x64 and Linux x64. Intel Macs are not
supported. Linux produces
both AppImage and DEB. Native binaries have a `--self-test` mode; CI checks the real
bundle/installed package without writing to an existing user workspace.
Compilation and packaging are separate. Packaging retries once only for the known
macOS `hdiutil` Resource busy eject race; validation failures still block publication.
A clean DataProbe release compiles Lance/DataFusion; CI allows up to three hours
per native target and reuses dependency caches for later builds.

- Every pull request and push to `main` runs only the relevant fast Linux workflows
  (**Frontend Tests**, **Rust Tests**, **Style Check**, **Release Metadata**, and
  **Docs**) based on which files changed.
- Pull requests never build the desktop app. Run the **Desktop Installers**
  workflow by hand with `mode=check` to compile and self-test it on every platform.
- A weekly run (Mondays 03:00 UTC), when `main` changed outside the docs and README
  in the last week, and manual `mode=dry_run` build and verify installers without
  publishing a release. They catch packaging failures between releases.
- A `vX.Y.Z` tag matching the npm, npm lock, desktop Cargo and Tauri versions builds
  all installers, verifies them, then publishes the release. A `vX.Y.Z-rc.N` tag
  publishes a prerelease instead, which never becomes the latest release.
- Manual `mode=release` must also run on that matching tag. Existing release assets
  are never overwritten. A failed platform prevents publication.
- When the **Version Bump** workflow tags a release, it publishes the release page at
  once with its notes: the changes since the previous release. The page stays a
  prerelease while the installers build, so the latest release always has installers.
  The tag build then attaches them and makes it the latest release. If a platform fails,
  the page stays a prerelease without installers until a rerun succeeds.

Every successful build writes a summary with its downloads to the workflow run. Weekly
and manual dry runs keep their installers as workflow artifacts for 30 days; tag builds
publish them as a GitHub Release with `SHA256SUMS.txt` and `build-info.json`. No build
commits to `main` or opens a pull request.

The **Version Bump** workflow runs Mondays at 08:00 UTC (or by hand). If any pull
request merged into `main` since the last release, it opens (or refreshes) one PR from
`release/version-bump` that moves every version string to the next minor release, such
as 0.1.0 to 0.2.0, and lists the changes since the last tag. With no merges since the
last release, no PR appears. Merging it tags `vX.Y.Z` on `main` and starts the release build, which
publishes the installers. GitHub starts no checks on a PR opened by its own token, so
the workflow runs the release metadata checks itself before pushing.

The publish job uses only GitHub's temporary token with `contents: write` and
`actions: read`. No publisher credentials or separate PAT are needed.

To release by hand instead, run `python scripts/desktop_release.py bump` (it updates
npm, npm lock, Cargo, Cargo lock, Tauri, the in-app version and the example installer
names together), run the release checks, and merge the change to `main`; the Version Bump
workflow then tags it and CI publishes the release and its notes. Official publisher signing can be added later;
these workflows never describe ad-hoc signing or checksums as publisher verification.

Release tooling needs Python 3.12+, Node 22+, Rust 1.95 and the Tauri native
build prerequisites; these are separate from installed-app requirements.

Local validation:

```sh
npm ci
npm test
npm run build
python3 scripts/desktop_release.py check
python3 scripts/desktop_release_test.py
# On a matching native host, with Rust 1.95 and Tauri prerequisites:
python3 scripts/desktop_release.py build --target aarch64-apple-darwin --mode dry_run
```

The local release command does not launch Docker or modify the existing Desktop
shortcut. Existing development `just start` and debug bundle commands remain available.

## Local development builds and qualification

Use the ordinary checkout commands to rebuild the macOS development shortcut:

```sh
just start desktop --desktop-icon
```

The engine revision is pinned in `crates/dataprobe-core/Cargo.toml` and `Cargo.lock`.
The bound-string-predicate fix is included in Git revision
`0917128514971bf36cd4073e731cd8ee0511a79a`; normal builds require no local engine
worktree or temporary Cargo patch. The earlier parameter worktree instructions
were a local qualification procedure, not the supported build path.

The [usage guide](../USAGE.md) describes the current application, including node
actions, selection, grouping, virtual properties and named appearance styles.
The [interaction demo](../examples/interaction-demo/README.md) generates its real
Lance inputs and seeds these features. Graph mappings and presentation settings
remain separate from read-only source schemas; no persistent CSR index is created.

### Recorded validation

These are historical checks on macOS Apple Silicon and Chrome, not fresh
qualification of every subsequent revision. Fixture provenance remains in
[`fixtures/manifest.json`](../fixtures/manifest.json).

- **October 28:** initial UI/core checks grew from six frontend/three Lance
  integration tests to fourteen frontend/four integration tests as property
  presentation and settings were added. Native Cypher returned the demo's 24-node,
  26-edge KNOWS graph; its single 55 ms query is descriptive only. Both hosts
  checked nested/null values, exact `9007199254740993` identity, schema counts,
  appearance persistence, source isolation and unchanged source checksums.
- **Clean-source startup, `f662f76`:** an isolated archive with empty npm/Cargo
  caches, fresh data and a separate workspace compiled the service in 4 minutes
  10 seconds, generated its demo and passed HTTP smoke tests. Repeat startup
  recognized its process; the desktop launcher reached readiness.
- **Historical engine revision `49db9f7`:** 663 Rust and 316 affected Python tests,
  including the stored IC14 fixture, passed with a temporary Rust-1.94-compatible
  validation lock. App checks covered both anonymous relationship returns,
  direction, same-type endpoints and aggregates. Native/browser queries returned
  131 rows and 36 nodes; the named-path graph contained 66 relationships. This
  does not qualify external LDBC datasets or the current engine revision.
- **October 29 projects and Query Builder:** project CRUD/preferences passed
  fifteen frontend/six Lance integration tests; portability/completion/preview
  isolation increased these to twenty-two/eight. Both hosts checked cross-host
  saved settings and native JSON import/export. Visual multi-hop staging passed
  twenty-three/eight tests with 26 preview rows, 28 nodes and 50 relationships.
  Pan/zoom and mixed-direction pattern follow-ups passed twenty-four/eight tests;
  both hosts staged a 50-row preview with 36 nodes and 33 relationships. HTTP smoke,
  strict Clippy and native builds passed. Browser file-picker automation and a
  comparative planner-performance claim were not established.
- **October 31 workbench:** 31 frontend, six core unit and eleven Lance integration
  tests, real HTTP smoke, cross-app readiness/publication guards and the native
  self-test passed. Query tabs and local output definitions survived reopening.
  Clean-source evidence recorded the
  exact `bd7b1ae` archive, locked npm installation and build; it excludes the
  workstation's then-uncommitted navigation edits. System PDF output was not
  qualified.
- **November 1 interaction revision, `7dff389`:** 42 frontend, seven core unit and
  thirteen Lance integration tests, HTTP smoke with unchanged source checksums,
  clean-archive npm/build checks and the native self-test passed.
  Expanded-group drag follow-ups passed 44 frontend tests and native repeated
  drag/pin-release checks.
- **November 1 parameter experiment:** the unchanged TestQuery and eight seeded
  queries exercised bound text, exact JSON IDs/maps, nulls, booleans and pagination.
  The parameter evidence recorded the
  historical local engine override and platform limits. It is not an instruction
  to restore that override in a normal build.

The October 31 installer attempt
failed before build steps because of GitHub billing/spending restrictions. That is
historical evidence, not a current account-status check or installer success.
Physical Windows/Linux and Intel macOS interaction, broad capacity, hard memory
quotas and system PDF output remain outside these recorded checks. Publisher
signing follows the unsigned internal-build policy above.
