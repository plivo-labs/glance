package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// CLI handoff: when the instance this CLI signed in to has moved its people to another instance,
// follow them there without a new `glance login`. The old instance hands out a short-lived pass
// (GET /api/auth/cli/handoff); the new one trades it for its own token (POST, same path).
//
// Rules:
//   - Asked at most once a day, before an authed command, so the command itself already runs on
//     the new instance.
//   - Never with GLANCE_TOKEN set: an API key on the command line is how someone publishes to the
//     old instance on purpose (the server also never gives a key a pass).
//   - Once only. After a move the CLI never asks again, so a later, deliberate switch back sticks.
//     The record lives in ~/.glance/moved.json, which `glance logout` keeps.
//   - A GLANCE_API_URL that names the old instance is read as the new one (see apiBase), unless
//     GLANCE_TOKEN is set too.

const handoffCheckEvery = 24 * time.Hour

type moveState struct {
	MovedFrom string `json:"movedFrom,omitempty"`
	MovedTo   string `json:"movedTo,omitempty"`
	MovedAt   string `json:"movedAt,omitempty"`
	CheckedAt int64  `json:"checkedAt,omitempty"` // unix seconds of the last ask
}

func movePath() string { return filepath.Join(configDir(), "moved.json") }

func readMoveState() moveState {
	var s moveState
	if data, err := os.ReadFile(movePath()); err == nil {
		_ = json.Unmarshal(data, &s)
	}
	return s
}

func writeMoveState(s moveState) {
	if err := os.MkdirAll(configDir(), 0o755); err != nil {
		return
	}
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return
	}
	_ = os.WriteFile(movePath(), data, 0o600)
}

// origin returns scheme://host of an http(s) URL, lowercased, or "" when it is not one.
func origin(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return ""
	}
	return strings.ToLower(u.Scheme + "://" + u.Host)
}

// A move target must be https; plain http only for a local instance.
func validMoveTarget(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return false
	}
	if u.Scheme == "https" {
		return true
	}
	h := u.Hostname()
	return u.Scheme == "http" && (h == "localhost" || h == "127.0.0.1")
}

func envTokenSet() bool { return strings.TrimSpace(os.Getenv("GLANCE_TOKEN")) != "" }

// maybeHandoff asks the instance whether this account moved, and if so switches the saved config
// to the new instance. It never fails the command: any problem leaves everything as it was.
func (c *client) maybeHandoff(now time.Time) {
	if c.token == "" || envTokenSet() {
		return
	}
	st := readMoveState()
	if st.MovedTo != "" {
		return
	}
	if st.CheckedAt != 0 && now.Sub(time.Unix(st.CheckedAt, 0)) < handoffCheckEvery {
		return
	}
	cfg := readConfig()
	if cfg == nil || cfg.Oidc != nil || cfg.Token != c.token {
		return // only a token saved by `glance login`
	}
	st.CheckedAt = now.Unix()
	writeMoveState(st)

	from := origin(c.baseURL)
	hc := &http.Client{Timeout: 5 * time.Second}
	req, err := http.NewRequest("GET", c.baseURL+"/api/auth/cli/handoff", nil)
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("User-Agent", userAgent())
	resp, err := hc.Do(req)
	if err != nil {
		return
	}
	var pass struct {
		MovedTo string `json:"movedTo"`
		Handoff string `json:"handoff"`
	}
	status := resp.StatusCode
	_ = json.NewDecoder(resp.Body).Decode(&pass)
	resp.Body.Close()
	to := origin(pass.MovedTo)
	if status != 200 || pass.Handoff == "" || to == "" || to == from || !validMoveTarget(to) {
		return
	}

	body, _ := json.Marshal(map[string]string{"handoff": pass.Handoff})
	req, err = http.NewRequest("POST", to+"/api/auth/cli/handoff", bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", userAgent())
	resp, err = hc.Do(req)
	if err != nil {
		return
	}
	var got struct {
		AccessToken string `json:"accessToken"`
	}
	status = resp.StatusCode
	_ = json.NewDecoder(resp.Body).Decode(&got)
	resp.Body.Close()
	if status != 200 || got.AccessToken == "" {
		return
	}
	if err := writeConfig(Config{ApiUrl: to, Token: got.AccessToken}); err != nil {
		return
	}
	writeMoveState(moveState{MovedFrom: from, MovedTo: to, MovedAt: now.UTC().Format(time.RFC3339), CheckedAt: now.Unix()})
	fmt.Fprintf(c.errOut, "note: your Glance account moved to %s, so this CLI now uses it.\n", to)
	// The key is read from a file: typed into the command it would stay in the shell history.
	fmt.Fprintf(c.errOut, "      To publish on %s on purpose, save an API key from %s/settings/keys in a file, then:\n", from, from)
	fmt.Fprintf(c.errOut, "      GLANCE_API_URL=%s GLANCE_TOKEN=\"$(cat <key-file>)\" glance deploy <path>\n", from)
}

// movedBase maps a GLANCE_API_URL that names the instance this CLI moved away from to the one it
// moved to, while the saved login is still the one the move gave it. Not when GLANCE_TOKEN is set
// (the caller targets that instance on purpose), and not after a `glance login` back to the old
// instance (the saved token is for it).
func movedBase(envURL string) string {
	if envTokenSet() {
		return envURL
	}
	st := readMoveState()
	if st.MovedTo == "" || st.MovedFrom == "" || origin(envURL) != st.MovedFrom {
		return envURL
	}
	if cfg := readConfig(); cfg == nil || origin(cfg.ApiUrl) != origin(st.MovedTo) {
		return envURL
	}
	return st.MovedTo
}
