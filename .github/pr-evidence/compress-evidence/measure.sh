#!/bin/zsh
# Repeatable proof: bytes stored in S3 for three kinds of evidence.
# Usage, from any directory (needs bun install and Playwright's Chromium):
#   .github/pr-evidence/compress-evidence/measure.sh <repository checkout>
# Saves and reads back each sample with that checkout's code and prints JSON.
set -euo pipefail
WT=${1:A}; HERE=${0:A:h}; COPIED=
if [[ $HERE != $WT/.github/pr-evidence/compress-evidence ]]; then
  mkdir -p $WT/.github/pr-evidence/compress-evidence
  cp $HERE/sizes.ts $WT/.github/pr-evidence/compress-evidence/
  COPIED=$WT/.github/pr-evidence/compress-evidence
fi
trap '[[ -n $COPIED ]] && rm -rf $COPIED' EXIT
cd $WT
LUX_ENCRYPTION_KEY=$(openssl rand -base64 32) \
  node --no-warnings .github/pr-evidence/compress-evidence/sizes.ts 2>/dev/null | grep -v '^{"_time"'
