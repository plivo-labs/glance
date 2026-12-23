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
//   - The CLI never asks on its own. The old instance says so with a response header
//     (X-Glance-Moved-To) on a call the command makes anyway, so an instance that does not use
//     this costs no request at all.
//   - If the header arrives on a command's first read, before anything was changed, the CLI
//     switches right there and the command runs on the new instance (a deploy publishes there).
//     If the command already changed something, it finishes where it started and the CLI
//     switches afterwards.
//   - A switch that did not work is tried again at most once a day. If the new instance refused
//     it (an admin, or no account there yet), the CLI says so and prints the `glance login`
//     command for the new address; that login completes the move.
//   - Only the saved login for the instance that sent the header is ever replaced.
//   - Never with GLANCE_TOKEN set: an API key on the command line is how someone publishes to the
//     old instance on purpose (the server also never gives a key a pass).
//   - Once only. After a move the CLI never asks again, so a later, deliberate switch back sticks.
//     The record lives in ~/.glance/moved.json, which `glance logout` keeps.
//   - A GLANCE_API_URL that names the old instance is read as the new one (see apiBase), unless
//     GLANCE_TOKEN is set too.

const handoffCheckEvery = 24 * time.Hour

// movedHeader is set by the instance on responses to a `glance login` token whose account moved.
const movedHeader = "X-Glance-Moved-To"

// handoffClock is the time source for the once-a-day retry limit (tests replace it).
var handoffClock = time.Now

type moveState struct {
	MovedFrom string `json:"movedFrom,omitempty"`
	MovedTo   string `json:"movedTo,omitempty"`
	MovedAt   string `json:"movedAt,omitempty"`
	CheckedAt int64  `json:"checkedAt,omitempty"` // unix seconds of the last ask
	// A move the new instance refused (an admin, or no account there yet): where from and where
	// to. A later `glance login` to RefusedTo completes the move (completeRefusedMove).
	RefusedFrom string `json:"refusedFrom,omitempty"`
	RefusedTo   string `json:"refusedTo,omitempty"`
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

// canFollowMove reports whether this CLI may act on a moved header: a token saved by `glance
// login` (not GLANCE_TOKEN, not a provider token), not moved before, and no failed try today.
func (c *client) canFollowMove() bool {
	if c.token == "" || envTokenSet() {
		return false
	}
	st := readMoveState()
	if st.MovedTo != "" {
		return false
	}
	if st.CheckedAt != 0 && handoffClock().Sub(time.Unix(st.CheckedAt, 0)) < handoffCheckEvery {
		return false
	}
	// Only the saved login for THIS instance may be replaced. With GLANCE_API_URL pointing
	// somewhere else, the saved token belongs to another instance and must be left alone.
	cfg := readConfig()
	return cfg != nil && cfg.Oidc == nil && cfg.Token == c.token &&
		origin(cfg.ApiUrl) != "" && origin(cfg.ApiUrl) == origin(c.baseURL)
}

// finishMove runs after a command: if the instance said this account moved but the command had
// already changed something there, switch now so the next command runs on the new instance.
func (c *client) finishMove() {
	if c.moveHint != "" && c.canFollowMove() {
		c.handoff(handoffClock())
	}
}

// handoff gets a pass from this instance and trades it on the new one, then switches the saved
// config and this client to it. It reports whether the switch happened, and never fails the
// command: any problem leaves everything as it was.
func (c *client) handoff(now time.Time) bool {
	if !c.canFollowMove() {
		return false
	}
	st := readMoveState()
	st.CheckedAt = now.Unix()
	writeMoveState(st)

	from := origin(c.baseURL)
	hc := &http.Client{Timeout: 5 * time.Second}
	req, err := http.NewRequest("GET", c.baseURL+"/api/auth/cli/handoff", nil)
	if err != nil {
		return false
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("User-Agent", userAgent())
	resp, err := hc.Do(req)
	if err != nil {
		return false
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
		return false
	}

	body, _ := json.Marshal(map[string]string{"handoff": pass.Handoff})
	req, err = http.NewRequest("POST", to+"/api/auth/cli/handoff", bytes.NewReader(body))
	if err != nil {
		return false
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", userAgent())
	resp, err = hc.Do(req)
	if err != nil {
		return false
	}
	var got struct {
		AccessToken string `json:"accessToken"`
	}
	status = resp.StatusCode
	_ = json.NewDecoder(resp.Body).Decode(&got)
	resp.Body.Close()
	if status == 403 || status == 410 {
		// The new instance will not take this account from a pass (an admin, no account there
		// yet, or it signs CLIs in another way). Say so, or the person keeps publishing here
		// without knowing; and remember it, so the login below completes the move.
		st.RefusedFrom, st.RefusedTo = from, to
		writeMoveState(st)
		fmt.Fprintf(c.errOut, "note: your Glance account moved to %s, but this CLI could not switch on its own,\n", to)
		fmt.Fprintf(c.errOut, "      so it is still using %s. To switch, run this once:\n", from)
		fmt.Fprintf(c.errOut, "      GLANCE_API_URL=%s glance login\n", to)
		return false
	}
	if status != 200 || got.AccessToken == "" {
		return false
	}
	if err := writeConfig(Config{ApiUrl: to, Token: got.AccessToken}); err != nil {
		return false
	}
	writeMoveState(moveState{MovedFrom: from, MovedTo: to, MovedAt: now.UTC().Format(time.RFC3339), CheckedAt: now.Unix()})
	fmt.Fprintf(c.errOut, "note: your Glance account moved to %s, so this CLI now uses it.\n", to)
	// The key is read from a file: typed into the command it would stay in the shell history.
	fmt.Fprintf(c.errOut, "      To publish on %s on purpose, save an API key from %s/settings/keys in a file, then:\n", from, from)
	fmt.Fprintf(c.errOut, "      GLANCE_API_URL=%s GLANCE_TOKEN=\"$(cat <key-file>)\" glance deploy <path>\n", from)
	c.baseURL, c.token, c.moveHint = to, got.AccessToken, ""
	return true
}

// completeRefusedMove runs after a successful `glance login` to api. If that is the instance an
// earlier move was refused for, the move is now done by hand: record it, so a GLANCE_API_URL that
// still names the old instance is read as the new one, exactly as after an automatic move.
func completeRefusedMove(api string, now time.Time) {
	st := readMoveState()
	if st.MovedTo != "" || st.RefusedTo == "" || origin(api) != st.RefusedTo {
		return
	}
	writeMoveState(moveState{MovedFrom: st.RefusedFrom, MovedTo: st.RefusedTo, MovedAt: now.UTC().Format(time.RFC3339), CheckedAt: now.Unix()})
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
