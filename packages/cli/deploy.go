package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io/fs"
	"mime/multipart"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type deployEntry struct {
	abs string
	rel string // POSIX in-site path
}

// walk lists regular files under dir recursively. It always skips VCS/build noise (.git,
// node_modules, .DS_Store) and NEVER follows symlinks - a symlink could point outside the deploy
// root (e.g. /etc/passwd or ~/.ssh) and leak its target. Unless includeHidden is set it also skips
// dotfiles/dot-dirs (.env, .npmrc, .netrc, …) so secrets aren't uploaded by accident.
func walk(dir string, includeHidden bool) ([]string, error) {
	var out []string
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == dir {
			return nil
		}
		name := d.Name()
		// .glance holds the pull.json round-trip marker — internal bookkeeping, never site content.
		skip := name == ".git" || name == "node_modules" || name == ".DS_Store" || name == pullMarkerDir ||
			(!includeHidden && strings.HasPrefix(name, "."))
		if skip {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return nil // don't follow symlinks (target may escape the deploy root)
		}
		if !d.IsDir() {
			out = append(out, path)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// personalSpace resolves the caller's personal space - the default target when --space is omitted.
func (c *client) personalSpace() (string, error) {
	resp, err := c.authed("GET", "/api/spaces/mine", nil, nil)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if !ok(resp) {
		return "", fmt.Errorf("Could not resolve your space (%d). Pass --space <slug>.", resp.StatusCode)
	}
	var spaces []struct {
		Slug string `json:"slug"`
		Type string `json:"type"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&spaces); err != nil {
		return "", err
	}
	if len(spaces) == 0 {
		return "", fmt.Errorf("No space found for your account. Pass --space <slug>.")
	}
	for _, s := range spaces {
		if s.Type == "personal" {
			return s.Slug, nil
		}
	}
	return spaces[0].Slug, nil
}

func (c *client) deploy(argv []string) error {
	positional, flags := parseArgs(argv, map[string]bool{"include-hidden": true})
	path := ""
	if len(positional) > 0 {
		path = positional[0]
	}
	includeHidden := flags["include-hidden"] == true

	visibility := "team"
	visibilitySet := false
	if raw, present := flags["visibility"]; present {
		visibility = raw.(string)
		visibilitySet = true
	}
	// `group` was renamed to `members`; keep old commands working (server normalizes too).
	if visibility == "group" {
		fmt.Fprintln(c.errOut, "note: --visibility group is now 'members' (this space's people) — using members.")
		visibility = "members"
	}
	// `public` goes to the server as asked. An instance with a public tier stores it for an account
	// that may publish (anyone with the link, no sign-in); every other instance or account gets the
	// broadest signed-in tier instead. Which of the two happened is reported after the upload, from
	// the tier the server says it stored.
	askedPublic := visibilitySet && visibility == "public"
	// Optional design theme. Sent explicit-only (the visibility idiom below): absent on replace →
	// server keeps the current theme. `--theme default` (or `none`) resets to the page's own
	// design — the server treats both as clear.
	theme := ""
	themeSet := false
	if raw, present := flags["theme"]; present {
		theme = raw.(string)
		themeSet = true
	}
	// Optional expiry (`30m`, `12h`, `7d`, `2w`, `2026-12-31`, or `none` to clear). Explicit-only like
	// the theme: absent on replace → the server keeps the current expiry. The server resolves it
	// against its own clock and validates it, so this passes the text through untouched, except a
	// blank value (`--expires` with nothing after it): only `none` clears, so that is a usage error.
	expires := ""
	expiresSet := false
	if raw, present := flags["expires"]; present {
		expires = raw.(string)
		expiresSet = true
	}
	if expiresSet && strings.TrimSpace(expires) == "" {
		return fmt.Errorf("--expires needs a value, e.g. 7d, 2026-12-31, or none to clear it.")
	}
	if path == "" {
		return fmt.Errorf("Usage: glance deploy <path> [--space <slug>] [--name <slug>] [--visibility team|private|members|public] [--theme <slug>|default] [--expires 7d|<date>|none] [--include-hidden]")
	}
	if err := c.requireAuth(); err != nil {
		return err
	}

	root, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	info, err := os.Stat(root)
	if err != nil {
		return fmt.Errorf("No such file or directory: %s", root)
	}

	// A tree produced by `read --pull` carries a .glance/pull.json marker: redeploy it to the SAME
	// site, pass the pulled contentVersion as the CAS token (editor replaces require it), and
	// re-include dotfiles (they were pulled, so they're part of the source). The .glance/ dir itself
	// is excluded from the walk above.
	var marker *pullMarker
	if info.IsDir() {
		if m, ok := readPullMarker(root); ok {
			marker = m
			includeHidden = true
		}
	}

	// Accept a single file OR a folder. A lone file uploads under its own name and is served at
	// the site root (the content worker falls back to the only file).
	var entries []deployEntry
	var derived string
	if info.IsDir() {
		files, err := walk(root, includeHidden)
		if err != nil {
			return err
		}
		for _, abs := range files {
			rel, _ := filepath.Rel(root, abs)
			entries = append(entries, deployEntry{abs: abs, rel: filepath.ToSlash(rel)})
		}
		derived = filepath.Base(root)
	} else {
		base := filepath.Base(root)
		entries = []deployEntry{{abs: root, rel: base}}
		derived = strings.TrimSuffix(base, filepath.Ext(base)) // default name = file name, sans extension
	}
	if len(entries) == 0 {
		return fmt.Errorf("No files to upload.")
	}

	// Name/space default from the pull marker (redeploy targets the same site) before falling back to
	// the derived name / the caller's personal space — an editor's personal space is NOT where the
	// owner's site lives, so a pulled redeploy must reuse the recorded target.
	name := ""
	if raw, present := flags["name"]; present {
		name = raw.(string)
	} else if marker != nil {
		name = marker.Name
	} else {
		name = slugify(derived)
	}
	if !isValidSlug(name) {
		return fmt.Errorf("Couldn't derive a valid name from %q. Pass --name <slug> (lowercase, 3–40 chars).", filepath.Base(root))
	}

	space := ""
	if raw, present := flags["space"]; present {
		space = raw.(string)
	} else if marker != nil {
		space = marker.Space
	} else {
		s, err := c.personalSpace()
		if err != nil {
			return err
		}
		space = s
	}

	// Replace prompt if the site already exists and the caller owns it. Don't treat a failed check
	// as "does not exist": a non-2xx status or an undecodable body must abort, not silently upload
	// (which could clobber a site or race an unexpected server state).
	exResp, err := c.authed("GET", "/api/sites/"+space+"/"+name+"/exists", nil, nil)
	if err != nil {
		return err
	}
	if !ok(exResp) {
		code := exResp.StatusCode
		exResp.Body.Close()
		return fmt.Errorf("Could not check whether %s/%s already exists (%d).", space, name, code)
	}
	var ex struct {
		Exists     bool `json:"exists"`
		Owned      bool `json:"owned"`
		CanReplace bool `json:"canReplace"`
	}
	decErr := json.NewDecoder(exResp.Body).Decode(&ex)
	exResp.Body.Close()
	if decErr != nil {
		return fmt.Errorf("Could not read the existence check for %s/%s: %w", space, name, decErr)
	}
	replace := false
	if ex.Exists {
		// Replace is gated on canReplace (owner / superadmin / editor) — an editor doesn't own the
		// site but may redeploy its content. `|| Owned` keeps a newer CLI working against an older
		// server that predates the canReplace field.
		if !(ex.CanReplace || ex.Owned) {
			return fmt.Errorf("%s/%s is taken by another user.", space, name)
		}
		ans := c.prompt(fmt.Sprintf("Site exists at %s/%s. Replace? (y/N) ", space, name))
		if strings.ToLower(ans) != "y" {
			return fmt.Errorf("Cancelled: %s/%s already exists and was not replaced.", space, name)
		}
		replace = true
	}

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	// Send visibility on create, but on replace only when --visibility was explicitly passed. The
	// default is "team", so unconditionally sending it would silently re-tier an existing (e.g.
	// private) site to team on a routine content update. Absent on replace → server keeps the tier.
	if visibilitySet || !replace {
		_ = mw.WriteField("visibility", visibility)
	}
	// Theme is strictly explicit-only (no create default): the server leaves an absent field alone
	// on replace and creates unthemed, so this writes the field only when --theme was passed.
	if themeSet {
		_ = mw.WriteField("theme", theme)
	}
	if expiresSet {
		_ = mw.WriteField("expires", expires)
	}
	// Pulled redeploy: send the version we pulled as the CAS token. The server REQUIRES it for an
	// editor replace (409 on a stale one) and treats it as advisory for an owner.
	if replace && marker != nil {
		_ = mw.WriteField("expectedVersion", strconv.Itoa(marker.ContentVersion))
	}
	for _, e := range entries {
		data, err := os.ReadFile(e.abs)
		if err != nil {
			return err
		}
		fw, err := mw.CreateFormFile("files", e.rel)
		if err != nil {
			return err
		}
		if _, err := fw.Write(data); err != nil {
			return err
		}
	}
	if err := mw.Close(); err != nil {
		return err
	}

	fmt.Fprintf(c.out, "Uploading %d file(s) to %s/%s…\n", len(entries), space, name)
	for _, e := range entries {
		fmt.Fprintf(c.out, "  %s\n", e.rel) // surface the exact set so the user isn't blind to what ships
	}
	uploadPath := "/api/upload/" + space + "/" + name
	if replace {
		uploadPath += "?replace=true"
	}
	resp, err := c.authed("POST", uploadPath, &body, map[string]string{"Content-Type": mw.FormDataContentType()})
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if !ok(resp) {
		return fmt.Errorf("Upload failed (%d): %s", resp.StatusCode, bodySlice(resp))
	}
	var out struct {
		URL       string  `json:"url"`
		ExpiresAt *string `json:"expiresAt"`
		// The tier the server stored. Absent from servers that predate the field.
		Visibility string `json:"visibility"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return err
	}
	fmt.Fprintf(c.out, "✓ Deployed → %s\n", out.URL)
	// Going public is the one tier that reaches people without an account, so the outcome is always
	// spelled out: either it is public, or it is not and the link still needs a sign-in.
	if out.Visibility == "public" {
		fmt.Fprintln(c.out, "  Public: anyone with the link can open it, without signing in.")
	} else if askedPublic {
		stored := out.Visibility
		if stored == "" {
			stored = "a signed-in tier"
		}
		fmt.Fprintf(c.errOut, "note: this page is NOT public (stored as %s). Public pages are not enabled on this instance, or not for this account; viewers need to sign in.\n", stored)
	}
	if out.ExpiresAt != nil {
		fmt.Fprintf(c.out, "  Expires %s\n", *out.ExpiresAt)
	}
	return nil
}
