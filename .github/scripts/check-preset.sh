#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf '::error::%s. Wait for build-binaries to pass on main before publishing.\n' "$1" >&2
  exit 1
}

expected=$(sed -nE "s/^export const EXPECTED_BINARY_VERSION = '([^']+)'$/\1/p" src/utils/installer.ts)
[[ "$expected" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.-]+)?$ ]] || fail "Cannot read EXPECTED_BINARY_VERSION"

tag="preset-$expected"
if [[ "${1:-}" == --tag ]]; then
  printf '%s\n' "$tag"
  exit 0
fi
base="https://github.com/GuYu-001/ccg-ros2-workflow/releases/download/$tag"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 2 --max-time 30 --max-filesize 65536 -o "$work/SHA256SUMS" "$base/SHA256SUMS" || fail "Cannot download SHA256SUMS"
[[ $(awk 'END {print NR}' "$work/SHA256SUMS") == 6 ]] || fail "Expected six SHA256SUMS entries"
for os in darwin linux windows; do
  for arch in amd64 arm64; do
    asset="codeagent-wrapper-$os-$arch"
    if [[ $os == windows ]]; then asset+=".exe"; fi
    digest=$(awk -v name="$asset" 'NF == 2 && $2 == name {print $1}' "$work/SHA256SUMS")
    [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || fail "Missing or ambiguous SHA256SUMS entry for $asset"
    curl -fsSL --retry 2 --max-time 120 -o "$work/$asset" "$base/$asset" || fail "Cannot download $tag/$asset"
    actual_digest=$(shasum -a 256 "$work/$asset" | cut -d' ' -f1)
    [[ "$actual_digest" == "$digest" ]] || fail "SHA-256 mismatch for $asset"
    printf '%s verified\n' "$asset"
  done
done
wrapper=$work/codeagent-wrapper-linux-amd64
chmod +x "$wrapper"
output=$("$wrapper" --version) || fail "Preset linux-amd64 wrapper --version failed"
actual=${output#codeagent-wrapper version }
[[ "$actual" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.-]+)?$ ]] || fail "Unrecognized preset wrapper version; expected $expected"
[[ "$actual" == "$expected" ]] || fail "Preset wrapper is $actual; expected $expected"
printf 'Preset linux-amd64 wrapper matches expected version %s\n' "$expected"
