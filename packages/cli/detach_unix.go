//go:build !windows

package main

import "syscall"

// Own process group, so the user's Ctrl-C does not kill the background updater.
func detachAttr() *syscall.SysProcAttr { return &syscall.SysProcAttr{Setpgid: true} }
