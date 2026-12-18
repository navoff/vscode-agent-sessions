package main

import "strconv"

// Set by build.sh and build-darwin.sh through -ldflags -X: when the helper
// was built, in Unix seconds, and from which commit. A window compares the
// time with the one of the helper its own extension brings (build.json next
// to the helper) and replaces an older helper.
var (
	buildStamp  = "0"
	buildCommit = "unknown"
)

// buildNumber is the build time; 0 for a helper built by hand, which every
// packaged one replaces.
func buildNumber() int64 {
	n, err := strconv.ParseInt(buildStamp, 10, 64)
	if err != nil || n < 0 {
		return 0
	}
	return n
}
