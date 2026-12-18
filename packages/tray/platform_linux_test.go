package main

import "testing"

func TestOSReleaseName(t *testing.T) {
	content := "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 22.04.5 LTS\"\nVERSION_ID=\"22.04\"\n"
	if got := osReleaseName(content); got != "Ubuntu 22.04.5 LTS" {
		t.Fatalf("got %q", got)
	}
	if got := osReleaseName("PRETTY_NAME=Arch Linux\n"); got != "Arch Linux" {
		t.Fatalf("unquoted: %q", got)
	}
	if got := osReleaseName("NAME=x\n"); got != "" {
		t.Fatalf("no pretty name: %q", got)
	}
}
