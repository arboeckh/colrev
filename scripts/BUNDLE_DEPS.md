# Bundle dependencies

The packaged app (mac + Windows) ships a self-contained Python env built by
`build_python_bundle.sh`. Its dependencies come **only** from the committed
`requirements.txt`, which the bundle installs with `--no-deps`.

`requirements.txt` is compiled from two sources:

- `pyproject.toml` — colrev core deps.
- `scripts/bundle-extra-requirements.in` — extra deps needed by internal
  packages under `colrev/packages/*/`. These are **not** in the root pyproject,
  so without this file they never reach the bundle (cause of past
  `ModuleNotFoundError: No module named 'pyalex' / 'bs4'`).

## Adding a dependency

When the packaged app raises `ModuleNotFoundError: No module named 'X'`:

1. Add X's PyPI distribution name (e.g. `bs4` → `beautifulsoup4`) to
   `scripts/bundle-extra-requirements.in`.
2. Recompile and commit `requirements.txt`:
   ```bash
   uv pip compile --universal pyproject.toml scripts/bundle-extra-requirements.in -o requirements.txt
   ```
   (uv resolves transitive deps automatically.)
3. Rebuild: `pnpm run release:mac:unsigned` (or the win build).

Keep the `.in` list minimal — only what the app uses — to avoid bloating the
bundle.

## ASReview

The prescreen's ranking worker imports ASReview's model code
(`asreview.learner.ActiveLearningCycle`). `asreview` cannot be listed in the
`.in` file: `uv pip compile` would resolve its declared dependencies, and
`datahugger` → `scitree` → `gitignorefile` has no wheel, so neither bundle could
be installed from wheels (it would also bring in Flask, gevent and waitress,
which the app does not use). Instead:

- `scripts/bundle-extra-requirements.in` lists the dependencies its model code
  imports (`scikit-learn`, `sqlalchemy`, `rispy`, `jsonschema`, `filelock`,
  `synergy_dataset`), so they are compiled into `requirements.txt`.
- `scripts/bundle-asreview-requirements.txt` pins `asreview` itself, which
  `build_python_bundle.sh` installs `--no-deps` after `requirements.txt`.
- The build loads ELAS u5 in the mac bundle as a smoke test, and the Windows
  workflow does the same, so an ASReview upgrade that imports something new
  fails the build rather than the app. To upgrade, bump the pin, add what the
  new version's model code imports to the `.in` file, recompile and rebuild.
- The dev machine installs the same set (`scripts/agentixxx/install-asreview.sh`).

Importing `asreview` installs a process-wide `requests_cache` and writes
`synergy_cache.sqlite` into the working directory: only the ranking worker
imports it, never the JSON-RPC backend process.

## CI / Windows

The `electron-win-build` workflow does **not** run `uv pip compile`; it consumes
the committed `requirements.txt` and cross-installs it with
`--platform win_amd64 --only-binary=:all:`. So:

- Always commit the regenerated `requirements.txt` (it's the source of truth for
  both platforms).
- Any dep you add must have a `win_amd64` (or pure-Python `py3-none-any`) wheel,
  or the Windows cross-install fails. Verify with:
  ```bash
  pip download --no-deps --only-binary=:all: --platform win_amd64 \
      --python-version 3.12 -d /tmp/check <distribution>
  ```

pip evaluates environment markers (`sys_platform == 'win32'`) against the
interpreter that runs it, not against `--platform`. So that a Windows bundle
built on macOS or Linux still gets `colorama`, `jinxed` and the other
Windows-only requirements, `build_python_bundle.sh` first resolves the markers
for Windows with `scripts/win_requirements.py filter`, and after the install
fails the build (`win_requirements.py verify`) if a requirement that applies to
Windows has no `*.dist-info` in the bundle.

## Wheel cache

`~/.cache/colrev-build/wheels` (in CI: the cached `.cache/colrev-build`) holds
the colrev wheel, rebuilt into an emptied directory on every run, and the
internal-package wheels, each in a directory named after the hash of its
`pyproject.toml`. Changing a package's entry points rebuilds its wheel; a
version bump of colrev never leaves an old wheel behind for pip to trip over.
