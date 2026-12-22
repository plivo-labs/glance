package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// twoInstances starts an old instance that hands out a pass and a new one that trades it.
// oldStatus/newStatus pick their answers; counters record how often each was asked.
type twoInstances struct {
	old, new             *httptest.Server
	oldHits, newHits     int32
	oldAuth, newBody     string
	oldStatus, newStatus int
	movedTo              string // what the old one names as the target ("" = the new server)
}

func startTwo(t *testing.T) *twoInstances {
	t.Helper()
	ti := &twoInstances{oldStatus: 200, newStatus: 200}
	ti.new = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&ti.newHits, 1)
		if r.Method != "POST" || r.URL.Path != "/api/auth/cli/handoff" {
			w.WriteHeader(404)
			return
		}
		b, _ := io.ReadAll(r.Body)
		ti.newBody = string(b)
		w.WriteHeader(ti.newStatus)
		io.WriteString(w, `{"accessToken":"new_token","apiUrl":"`+ti.new.URL+`"}`)
	}))
	ti.old = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&ti.oldHits, 1)
		if r.Method != "GET" || r.URL.Path != "/api/auth/cli/handoff" {
			w.WriteHeader(404)
			return
		}
		ti.oldAuth = r.Header.Get("Authorization")
		to := ti.movedTo
		if to == "" {
			to = ti.new.URL
		}
		w.WriteHeader(ti.oldStatus)
		if ti.oldStatus == 200 {
			io.WriteString(w, `{"movedTo":"`+to+`","handoff":"PASS"}`)
		}
	}))
	t.Cleanup(ti.old.Close)
	t.Cleanup(ti.new.Close)
	return ti
}

func loggedInTo(t *testing.T, base string) *client {
	t.Helper()
	setHome(t, t.TempDir())
	t.Setenv("GLANCE_TOKEN", "")
	t.Setenv("GLANCE_API_URL", "")
	if err := writeConfig(Config{ApiUrl: base, Token: "old_token"}); err != nil {
		t.Fatal(err)
	}
	c, _ := newTestClient(base, "old_token")
	return c
}

var t0 = time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)

func TestHandoffMovesTheSavedLogin(t *testing.T) {
	ti := startTwo(t)
	c := loggedInTo(t, ti.old.URL)
	var note bytes.Buffer
	c.errOut = &note

	c.maybeHandoff(t0)

	cfg := readConfig()
	if cfg == nil || cfg.ApiUrl != ti.new.URL || cfg.Token != "new_token" {
		t.Fatalf("config = %+v, want the new instance and token", cfg)
	}
	if ti.oldAuth != "Bearer old_token" {
		t.Errorf("old instance saw auth %q", ti.oldAuth)
	}
	var sent map[string]string
	_ = json.Unmarshal([]byte(ti.newBody), &sent)
	if sent["handoff"] != "PASS" {
		t.Errorf("new instance got body %q", ti.newBody)
	}
	st := readMoveState()
	if st.MovedFrom != origin(ti.old.URL) || st.MovedTo != ti.new.URL {
		t.Errorf("moved state = %+v", st)
	}
	if !strings.Contains(note.String(), "moved to "+ti.new.URL) || !strings.Contains(note.String(), "/settings/keys") {
		t.Errorf("note = %q", note.String())
	}
}

func TestHandoffOnlyOnce(t *testing.T) {
	ti := startTwo(t)
	c := loggedInTo(t, ti.old.URL)
	c.maybeHandoff(t0)
	// The user later points the CLI back at the old instance on purpose: never moved again.
	_ = writeConfig(Config{ApiUrl: ti.old.URL, Token: "old_again"})
	c2, _ := newTestClient(ti.old.URL, "old_again")
	c2.maybeHandoff(t0.Add(30 * 24 * time.Hour))
	if hits := atomic.LoadInt32(&ti.oldHits); hits != 1 {
		t.Fatalf("old instance asked %d times, want 1", hits)
	}
	if cfg := readConfig(); cfg.ApiUrl != ti.old.URL {
		t.Fatalf("config moved again: %+v", cfg)
	}
}

func TestHandoffAsksAtMostOnceADay(t *testing.T) {
	ti := startTwo(t)
	ti.oldStatus = 204 // not moved
	c := loggedInTo(t, ti.old.URL)
	c.maybeHandoff(t0)
	c.maybeHandoff(t0.Add(23 * time.Hour))
	if hits := atomic.LoadInt32(&ti.oldHits); hits != 1 {
		t.Fatalf("asked %d times within a day, want 1", hits)
	}
	c.maybeHandoff(t0.Add(25 * time.Hour))
	if hits := atomic.LoadInt32(&ti.oldHits); hits != 2 {
		t.Fatalf("asked %d times after a day, want 2", hits)
	}
	if cfg := readConfig(); cfg.ApiUrl != ti.old.URL || cfg.Token != "old_token" {
		t.Fatalf("config changed: %+v", cfg)
	}
}

func TestHandoffNeverWithAnEnvToken(t *testing.T) {
	ti := startTwo(t)
	c := loggedInTo(t, ti.old.URL)
	t.Setenv("GLANCE_TOKEN", "glk_key")
	c.maybeHandoff(t0)
	if hits := atomic.LoadInt32(&ti.oldHits); hits != 0 {
		t.Fatalf("asked %d times with GLANCE_TOKEN set", hits)
	}
}

func TestHandoffLeavesEverythingOnFailure(t *testing.T) {
	cases := map[string]func(ti *twoInstances){
		"new instance refuses": func(ti *twoInstances) { ti.newStatus = 403 },
		"insecure target":      func(ti *twoInstances) { ti.movedTo = "http://team.example.com" },
		"target is itself":     func(ti *twoInstances) { ti.movedTo = ti.old.URL },
		"garbage target":       func(ti *twoInstances) { ti.movedTo = "not a url" },
	}
	for name, tweak := range cases {
		t.Run(name, func(t *testing.T) {
			ti := startTwo(t)
			tweak(ti)
			c := loggedInTo(t, ti.old.URL)
			c.maybeHandoff(t0)
			if cfg := readConfig(); cfg.ApiUrl != ti.old.URL || cfg.Token != "old_token" {
				t.Fatalf("config changed: %+v", cfg)
			}
			if st := readMoveState(); st.MovedTo != "" {
				t.Fatalf("recorded a move: %+v", st)
			}
		})
	}
}

func TestHandoffSkipsATokenNotFromLogin(t *testing.T) {
	ti := startTwo(t)
	loggedInTo(t, ti.old.URL)
	c, _ := newTestClient(ti.old.URL, "SOMETHING-ELSE") // not the saved token
	c.maybeHandoff(t0)
	if hits := atomic.LoadInt32(&ti.oldHits); hits != 0 {
		t.Fatalf("asked %d times", hits)
	}
}

func TestApiBaseFollowsAMoveForTheOldEnvURL(t *testing.T) {
	setHome(t, t.TempDir())
	writeMoveState(moveState{MovedFrom: "https://public.example.com", MovedTo: "https://team.example.com"})
	_ = writeConfig(Config{ApiUrl: "https://team.example.com", Token: "moved_token"})
	t.Setenv("GLANCE_TOKEN", "")
	t.Setenv("GLANCE_API_URL", "https://Public.example.com/")
	if got := apiBase(); got != "https://team.example.com" {
		t.Errorf("apiBase() = %q, want the new instance", got)
	}
	t.Setenv("GLANCE_API_URL", "https://other.example.com")
	if got := apiBase(); got != "https://other.example.com" {
		t.Errorf("apiBase() = %q, want an unrelated env URL kept", got)
	}
	// With a key on the command line the old instance is meant on purpose.
	t.Setenv("GLANCE_API_URL", "https://public.example.com")
	t.Setenv("GLANCE_TOKEN", "glk_key")
	if got := apiBase(); got != "https://public.example.com" {
		t.Errorf("apiBase() = %q, want the env URL as given", got)
	}
}

// Logging in to the old instance on purpose works, and then sticks: the env URL is no longer
// mapped, because the saved token is for the old instance.
func TestLoginBackToTheOldInstanceSticks(t *testing.T) {
	setHome(t, t.TempDir())
	writeMoveState(moveState{MovedFrom: "https://public.example.com", MovedTo: "https://team.example.com"})
	_ = writeConfig(Config{ApiUrl: "https://team.example.com", Token: "moved_token"})
	t.Setenv("GLANCE_TOKEN", "")
	t.Setenv("GLANCE_API_URL", "https://public.example.com")
	if got := loginBase(); got != "https://public.example.com" {
		t.Fatalf("loginBase() = %q, want the old instance as given", got)
	}
	// After that login the config names the old instance again.
	_ = writeConfig(Config{ApiUrl: "https://public.example.com", Token: "public_again"})
	if got := apiBase(); got != "https://public.example.com" {
		t.Errorf("apiBase() = %q, want the old instance once logged in to it", got)
	}
	t.Setenv("GLANCE_API_URL", "")
	if got := apiBase(); got != "https://public.example.com" {
		t.Errorf("apiBase() without env = %q, want the saved old instance", got)
	}
}

func TestLogoutKeepsTheMoveRecord(t *testing.T) {
	ti := startTwo(t)
	c := loggedInTo(t, ti.old.URL)
	c.maybeHandoff(t0)
	lc, _ := newTestClient("", "")
	_ = lc.logout()
	if st := readMoveState(); st.MovedTo == "" {
		t.Fatal("logout removed the move record")
	}
}
