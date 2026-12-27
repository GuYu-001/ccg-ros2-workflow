#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf '::error::%s. Wait for build-binaries to pass on main before publishing.\n' "$1" >&2
  exit 1
}

expected=$(sed -nE "s/^export const EXPECTED_BINARY_VERSION = '([^']+)'$/\1/p" src/utils/installer.ts)
[[ "$expected" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.-]+)?$ ]] || fail "Cannot read EXPECTED_BINARY_VERSION"

base=https://github.com/GuYu-001/ccg-ros2-workflow/releases/download/preset
asset=codeagent-wrapper-linux-amd64
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
wrapper=$work/$asset
curl -fsSL --retry 2 --max-time 120 -o "$wrapper" "$base/$asset" || fail "Cannot download preset linux-amd64 wrapper"
curl -fsSL --retry 2 --max-time 30 --max-filesize 65536 -o "$work/SHA256SUMS" "$base/SHA256SUMS" || fail "Cannot download SHA256SUMS"
digest=$(awk -v name="$asset" '$2 == name {print $1}' "$work/SHA256SUMS")
[[ "$digest" =~ ^[0-9a-f]{64}$ ]] || fail "Missing or ambiguous SHA256SUMS entry for $asset"
actual_digest=$(shasum -a 256 "$wrapper" | cut -d' ' -f1)
[[ "$actual_digest" == "$digest" ]] || fail "SHA-256 mismatch for $asset"
chmod +x "$wrapper"
output=$("$wrapper" --version) || fail "Preset linux-amd64 wrapper --version failed"
actual=${output#codeagent-wrapper version }
[[ "$actual" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.-]+)?$ ]] || fail "Unrecognized preset wrapper version; expected $expected"
[[ "$actual" == "$expected" ]] || fail "Preset wrapper is $actual; expected $expected"
printf 'Preset linux-amd64 wrapper matches expected version %s\n' "$expected"
