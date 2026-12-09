#!/usr/bin/env bash
#
# Refresh the PuterGPT project files in this workspace from GitHub.
#
# Usage:
#   ./update.sh [--websim auto|on|off]
#
# The script downloads a fresh, shallow copy into a temporary directory first.
# Once that succeeds, it copies every runtime file from the repository into the
# directory that contains this script. It also removes repository files that
# were installed by an earlier run but have since been deleted upstream.
#
# Runtime files are "everything in the repository except project metadata,
# documentation and development tooling", so new folders and asset types are
# picked up automatically. The service worker's APP_SHELL is checked against
# the synced set before anything is replaced, so an incomplete site is never
# published.
#
# Websim serves several revisions of a project from one origin, so its service
# worker must not hand out cached HTML/CSS/JS from an older revision. In websim
# mode this updater rewrites sw.js to skip caching those files; in normal mode
# the upstream service worker is copied unchanged. The default is `auto`,
# which selects websim mode when .websim.json or .websim-manifest.json exists
# in this workspace. Force it with --websim=on|off, --no-websim or the
# PUTERGPT_WEBSIM_MODE environment variable.
#
# Files kept locally:
#   - update.sh: this updater must remain available for the next run.
#   - .websim.json and .websim-manifest.json: Websim project metadata.
#   - .putergpt-update-manifest.json: this script's list of previously synced
#     files, used to clean up files removed from the GitHub repository.
#
# Git metadata is never copied into the workspace. The temporary clone, which
# contains its .git directory, is removed automatically when the script exits.

set -Eeuo pipefail

readonly REPOSITORY_URL="https://github.com/noname-isaidnoname/PuterGPT.git"
readonly WORKSPACE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly STATE_FILE="${WORKSPACE_DIR}/.putergpt-update-manifest.json"

WEBSIM_MODE="auto"
while (($#)); do
  case "$1" in
    --websim=*)
      WEBSIM_MODE="${1#--websim=}"
      ;;
    --websim)
      shift || true
      WEBSIM_MODE="${1:-}"
      if [[ -z "$WEBSIM_MODE" ]]; then
        printf 'Error: --websim needs a value (auto, on or off).\n' >&2
        exit 1
      fi
      ;;
    --no-websim)
      WEBSIM_MODE="off"
      ;;
    -h|--help)
      printf 'Usage: ./update.sh [--websim auto|on|off]\n'
      printf 'Set PUTERGPT_WEBSIM_MODE to override the default (auto).\n'
      exit 0
      ;;
    *)
      printf 'Error: unknown argument: %s\n' "$1" >&2
      exit 1
      ;;
  esac
  shift
done

WEBSIM_MODE="${PUTERGPT_WEBSIM_MODE:-$WEBSIM_MODE}"
if [[ "$WEBSIM_MODE" == "auto" ]]; then
  if [[ -f "${WORKSPACE_DIR}/.websim.json" || -f "${WORKSPACE_DIR}/.websim-manifest.json" ]]; then
    WEBSIM_MODE="on"
  else
    WEBSIM_MODE="off"
  fi
fi
case "$WEBSIM_MODE" in
  on|off) ;;
  *)
    printf 'Error: invalid websim mode %q (expected auto, on or off).\n' "$WEBSIM_MODE" >&2
    exit 1
    ;;
esac

if ! command -v git >/dev/null 2>&1; then
  printf 'Error: git is required but was not found in PATH.\n' >&2
  exit 1
fi

# Keep the clone outside the workspace. This prevents an interrupted download
# from leaving a half-cloned repository among the files served by the project.
TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/putergpt-update.XXXXXXXX")"
cleanup() {
  rm -rf -- "$TEMP_DIR"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

CLONE_DIR="${TEMP_DIR}/repository"
printf 'Downloading the latest PuterGPT files...\n'
git clone --depth 1 --quiet "$REPOSITORY_URL" "$CLONE_DIR"

# Mirror the site's runtime files while preserving this updater and Websim's
# project metadata. The Python standard library handles paths safely (including
# spaces) and avoids relying on rsync being installed.
python3 - "$CLONE_DIR" "$WORKSPACE_DIR" "$STATE_FILE" "$WEBSIM_MODE" <<'PY'
import filecmp
import json
import os
from pathlib import Path
import re
import shutil
import sys

source = Path(sys.argv[1]).resolve()
workspace = Path(sys.argv[2]).resolve()
state_file = Path(sys.argv[3])
websim_mode = sys.argv[4]

protected = {
    "update.sh",
    ".websim.json",
    ".websim-manifest.json",
    ".putergpt-update-manifest.json",
}

# Top-level paths that belong to development, not to the served site.
excluded_top_dirs = {
    ".git", ".github", ".githooks", ".fallow", ".plans",
    "tools", "screenshots", "node_modules",
}
excluded_dir_names = {".git", "node_modules", "__pycache__"}
required_root_files = {"index.html", "manifest.json", "sw.js"}

def is_runtime_file(relative):
    path = Path(relative)
    parts = path.parts
    if relative in protected:
        return False
    if parts[0] in excluded_top_dirs:
        return False
    if any(part in excluded_dir_names for part in parts[1:]):
        return False
    if path.suffix.lower() == ".md":
        return False
    # Ignore repository dotfiles, but keep GitHub Pages' .nojekyll if present.
    if parts[0].startswith(".") and parts[0] != ".nojekyll":
        return False
    return True

# Enumerate the checked-out repository, skipping its metadata and dev folders.
current_files = []
for root, dirs, files in os.walk(source, topdown=True, followlinks=False):
    root_path = Path(root)
    dirs[:] = [
        name for name in dirs
        if not (
            name in excluded_dir_names
            or (
                root_path == source
                and (
                    name in excluded_top_dirs
                    or (name.startswith(".") and name != ".nojekyll")
                )
            )
        )
    ]
    for name in files:
        relative = (root_path / name).relative_to(source).as_posix()
        if is_runtime_file(relative):
            current_files.append(relative)

for required in required_root_files:
    if required not in current_files:
        raise SystemExit(f"Required site file is missing upstream: {required}")

previous_files = []
if state_file.exists():
    try:
        previous_files = json.loads(state_file.read_text(encoding="utf-8"))
        if not isinstance(previous_files, list) or not all(
            isinstance(item, str) for item in previous_files
        ):
            raise ValueError("manifest must be a list of file paths")
    except (OSError, json.JSONDecodeError, ValueError) as error:
        raise SystemExit(f"Cannot read updater state {state_file}: {error}")

current_set = set(current_files)

# The service worker names every local runtime asset. Catch a new upstream
# asset type before replacing the existing site with an incomplete copy.
worker_source = (source / "sw.js").read_text(encoding="utf-8")
shell_match = re.search(r"const APP_SHELL = \[(.*?)\];", worker_source, re.S)
if not shell_match:
    raise SystemExit("Cannot read the upstream service worker's app shell")
shell_files = {
    path.removeprefix("./")
    for path in re.findall(r"'([^']+)'", shell_match.group(1))
    if path != "./"
}
missing_files = sorted(shell_files - current_set)
if missing_files:
    raise SystemExit(f"Site files excluded by updater: {', '.join(missing_files)}")

if websim_mode == "on":
    # Websim revisions share an origin. Keep offline assets, but always fetch
    # pages, scripts, and styles from the active revision.
    install_line = "await cache.addAll(APP_SHELL);"
    cdn_install_line = "await Promise.allSettled(CDN_ASSETS.map(url => cache.add(url)));"
    fetch_line = "    const cleanUrl = new URL(url.href);"
    if any(line not in worker_source for line in (install_line, cdn_install_line, fetch_line)):
        raise SystemExit("Upstream service worker changed; review its caching before updating")
    worker_source = worker_source.replace(
        install_line,
        "await cache.addAll(APP_SHELL.filter(path => path !== './' && !/\\.(?:html|css|js)$/.test(path)));",
        1,
    )
    worker_source = worker_source.replace(
        cdn_install_line,
        "// Scripts and styles must come from the active revision or CDN.",
        1,
    )
    worker_source = worker_source.replace(
        fetch_line,
        "    if (request.mode === 'navigate' || ['document', 'script', 'style'].includes(request.destination) "
        "|| /\\.(?:html|css|js)$/.test(url.pathname) || url.hostname === 'fonts.googleapis.com') return;\n"
        + fetch_line,
        1,
    )
    (source / "sw.js").write_text(worker_source, encoding="utf-8")
else:
    print("Normal mode: copying the upstream service worker unchanged.")

def destination_for(relative):
    # Reject absolute paths and parent traversal before touching the workspace.
    relative_path = Path(relative)
    if relative_path.is_absolute() or ".." in relative_path.parts:
        raise SystemExit(f"Unsafe path in updater manifest: {relative!r}")
    destination = (workspace / relative_path).resolve(strict=False)
    if destination != workspace and workspace not in destination.parents:
        raise SystemExit(f"Path escapes workspace: {relative!r}")
    return workspace / relative_path

# Remove only files this updater installed on a previous run and that have
# disappeared upstream. Locally created, unrelated files are left untouched.
removed_count = 0
for relative in previous_files:
    if relative in current_set or relative in protected:
        continue
    destination = destination_for(relative)
    if destination.is_symlink() or destination.is_file():
        destination.unlink()
        removed_count += 1
    # Remove now-empty parent folders, stopping at the workspace boundary.
    parent = destination.parent
    while parent != workspace:
        try:
            parent.rmdir()
        except OSError:
            break
        parent = parent.parent

# Compare file contents, including the Websim-adjusted service worker, before
# replacing anything. This preserves local timestamps for unchanged files.
updated_count = 0
for relative in sorted(current_files):
    src = source / relative
    dst = destination_for(relative)
    if src.is_symlink() and dst.is_symlink():
        if os.readlink(src) == os.readlink(dst):
            continue
    elif (not src.is_symlink() and src.is_file()
          and not dst.is_symlink() and dst.is_file()
          and filecmp.cmp(src, dst, shallow=False)):
        continue
    if dst.is_dir() and not dst.is_symlink():
        shutil.rmtree(dst)
    elif dst.exists() or dst.is_symlink():
        dst.unlink()
    dst.parent.mkdir(parents=True, exist_ok=True)
    if src.is_symlink():
        os.symlink(os.readlink(src), dst)
    else:
        shutil.copy2(src, dst)
    updated_count += 1

# Record exactly which paths this update owns so the next run can remove
# upstream-deleted files without deleting anything else in the workspace.
state = json.dumps(sorted(current_set), indent=2) + "\n"
if not state_file.exists() or state_file.read_text(encoding="utf-8") != state:
    state_file.write_text(state, encoding="utf-8")
print(f"Updated {updated_count} files; removed {removed_count} files deleted upstream; "
      f"left {len(current_set) - updated_count} unchanged")
PY

printf 'Update complete. No Git metadata was added to the workspace.\n'
