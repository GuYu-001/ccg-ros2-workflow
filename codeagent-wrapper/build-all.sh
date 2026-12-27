#!/usr/bin/env bash
# Local builds and the preset release use the same six targets and checksums.
set -euo pipefail

source_dir="$(cd "$(dirname "$0")" && pwd)"
output="${1:-$source_dir/../bin}"
mkdir -p "$output"
output="$(cd "$output" && pwd)"
cd "$source_dir"
stage="$(mktemp -d "$output/.build-XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT

files=()
for os in darwin linux windows; do
  for arch in amd64 arm64; do
    name="codeagent-wrapper-$os-$arch"
    if [[ "$os" == windows ]]; then name+=".exe"; fi
    echo "Building $name"
    CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags="-s -w" -o "$stage/$name" .
    files+=("$name")
  done
done

cd "$stage"
if command -v sha256sum >/dev/null 2>&1; then
  digest=(sha256sum)
else
  digest=(shasum -a 256)
fi
"${digest[@]}" "${files[@]}" > SHA256SUMS
"${digest[@]}" -c SHA256SUMS
for name in "${files[@]}" SHA256SUMS; do mv "$name" "$output/$name"; done
cd "$source_dir"
