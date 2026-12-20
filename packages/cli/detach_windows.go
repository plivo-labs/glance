package main

import "syscall"

// Own process group, so the user's Ctrl-C does not kill the background updater.
func detachAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP}
}
