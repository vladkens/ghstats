#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

dir=assets/vendor
mkdir -p "$dir"

# swiftplot ships only ES modules: jsDelivr bundles them into one file; 0.x minors break the API
curl -fsSL https://cdn.jsdelivr.net/npm/swiftplot@0.13/+esm | grep -v '^//# sourceMappingURL=' >"$dir/swiftplot.js"
curl -fsSL -o "$dir/htmx.min.js" https://unpkg.com/htmx.org@2/dist/htmx.min.js

ls -lh "$dir"
