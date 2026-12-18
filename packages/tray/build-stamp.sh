# Sourced by build.sh and build-darwin.sh from this directory. Sets the
# linker flags that put the build time and the commit into the helper, and
# write_build_json, which records the same two next to the helpers: a window
# compares them with the hello of a running helper and replaces an older one.
build_stamp=$(date +%s)
build_commit=$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)
if [ "$build_commit" != unknown ] && [ -n "$(git status --porcelain 2>/dev/null)" ]; then
  build_commit="$build_commit-dirty"
fi
stamp_ldflags="-X main.buildStamp=$build_stamp -X main.buildCommit=$build_commit"

write_build_json() {
  printf '{"build":%s,"commit":"%s"}\n' "$build_stamp" "$build_commit" > "$1"
}
