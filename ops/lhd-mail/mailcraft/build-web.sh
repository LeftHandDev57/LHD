#!/bin/sh
set -eu

revision=a8c8cfdcdbe334a9291daa9a4e283a3ffda85b05
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
source_dir=$(mktemp -d)
trap 'rm -rf -- "$source_dir"' EXIT

git -C "$source_dir" init -q
git -C "$source_dir" fetch --depth 1 https://github.com/UCSLabs/mailcraft.git "$revision"
git -C "$source_dir" checkout -q --detach FETCH_HEAD
cd "$source_dir/apps/mailcraft-web"
env -u NO_COLOR trunk build --locked --release --dist "$here/dist"
for file in LICENSE-APACHE LICENSE-MIT NOTICE; do
  cp "$source_dir/$file" "$here/dist/$file.txt"
done
gzip -9 -n -k "$here"/dist/*.wasm
