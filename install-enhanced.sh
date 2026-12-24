#!/usr/bin/env bash
# 1. Updates the terminal opencode in ~/.opencode/bin.
# 2. Builds OpenCode Enhanced from this repo as a release build and installs it for this user.
# No sudo. The official desktop app is left in place.
#   bash install-enhanced.sh             both steps
#   bash install-enhanced.sh --cli-only  only the terminal opencode
#   bash install-enhanced.sh --from-github  both, with the newest app built on GitHub (needs the gh command, signed in)
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
desktop="$repo/packages/desktop"
cli="$HOME/.opencode/bin/opencode"
prefix="$HOME/.local/opt/opencode-enhanced"
launcher="$HOME/.local/bin/opencode-enhanced"
entry="$HOME/.local/share/applications/opencode-enhanced.desktop"
profile="$HOME/.local/share/rune-opencode.stable"
say() { printf '\n==> %s\n' "$*"; }

say "Updating terminal opencode (now: $("$cli" --version 2>/dev/null || echo none))"
bash "$repo/install"
say "Terminal opencode is now $("$cli" --version)"
first=$(command -v opencode || true)
if [ -n "$first" ] && [ "$(realpath "$first")" != "$(realpath "$cli")" ]; then
  echo "WARNING: your shell runs $first, not $cli. Remove it or put ~/.opencode/bin first in PATH."
fi

if [ "${1:-}" != "--cli-only" ]; then
  cd "$desktop"
  export OPENCODE_RUNE_BUILD_CHANNEL=stable

  if [ "${1:-}" = "--from-github" ]; then
    fork="wavedevgit/opencode"
    run=$(gh run list -R "$fork" -w build-enhanced.yml -b dev -s success -L 1 --json databaseId,headSha -q '.[] | "\(.databaseId) \(.headSha)"')
    [ -n "$run" ] || { echo "No finished build on GitHub yet: https://github.com/$fork/actions" >&2; exit 1; }
    say "Downloading the app built from ${run#* }"
    download=$(mktemp -d)
    trap 'rm -rf "${download:?}"' EXIT
    gh run download "${run%% *}" -R "$fork" -n opencode-enhanced-linux-x64 -D "$download"
    (cd "$download" && sha256sum --check --quiet SHA256SUMS)
    bin="$download/opencode-enhanced"
    chmod 755 "$bin"
  else
    # Release builds only trust browser/office engines whose checksums are built in.
    pins=""
    for ch in latest dev; do
      if pins=$(OPENCODE_CHANNEL=$ch bash "$repo/.github/release/engine-feed.sh" --resolve-linux-pins x64); then break; fi
      pins=""
    done
    if [ -n "$pins" ]; then
      pin() { sed -n "s/^$1=//p" <<< "$pins"; }
      export OPENCODE_BROWSER_ENGINE_TRUST="sha256:$(pin browser_wrapper_sha256)"
      export OPENCODE_BROWSER_CEF_TRUST="sha256:$(pin browser_cef_sha256)"
      export OPENCODE_OFFICE_ENGINE_TRUST="sha256:$(pin office_sha256)"
    else
      echo "WARNING: could not get the engine checksums; the browser and Office panes may not work."
    fi

    say "Building the release app (slow, uses about 10 GB of RAM)"
    cargo build --release -p opencode-desktop
    bin="${CARGO_TARGET_DIR:-target}/release/opencode-desktop"
  fi
  built=$("$bin" --version)
  case $built in
    *"(stable)"*) echo "Built: $built" ;;
    *) echo "Unexpected build: $built. Nothing was installed." >&2; exit 1 ;;
  esac

  say "Installing to $prefix"
  mkdir -p "$prefix/bin" "$prefix/share/opencode" "$(dirname "$launcher")" "$(dirname "$entry")"
  bash scripts/guardrails/run-js.sh scripts/fetch-cli.mjs \
    --target linux-x64 --dest "$prefix/share/opencode" --channel stable
  install -m755 "$bin" "$prefix/bin/.new"
  mv -f "$prefix/bin/.new" "$prefix/bin/opencode-enhanced"
  install -m644 apps/desktop/assets/icon-prod/art-512.png "$prefix/icon.png"

  # The stable update feed ships the official app, which would replace this build.
  cat > "$launcher" <<LAUNCH
#!/usr/bin/env bash
export OPENCODE_DISABLE_AUTOUPDATE=1
exec "$prefix/bin/opencode-enhanced" "\$@"
LAUNCH
  chmod 755 "$launcher"
  cat > "$entry" <<DESK
[Desktop Entry]
Type=Application
Name=OpenCode Enhanced
Exec="$launcher" %u
Icon=$prefix/icon.png
StartupWMClass=ai.opencode.desktop
Categories=Development;
Terminal=false
DESK

  if ls "$profile"/opencode.sqlite* >/dev/null 2>&1; then
    backup="$profile.backup-$(date +%Y%m%d-%H%M%S)"
    mkdir -p "$backup"
    cp -p "$profile"/opencode.sqlite* "$backup/"
    echo "Settings backup: $backup"
  fi
fi

say "Restarting the opencode background service"
"$cli" service restart || echo "WARNING: restart failed; run: opencode service restart"
say "Done. Terminal: $("$cli" --version)"
[ "${1:-}" = "--cli-only" ] || echo "Open \"OpenCode Enhanced\" from the app menu, or run: $launcher"
