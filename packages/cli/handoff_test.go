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

// twoInstances is an old instance that says "this account moved" with the response header and
// hands out a pass, and a new one that trades the pass. Counters record what each was asked.
type twoInstances struct {
	old, new             *httptest.Server
	oldAPI, oldPass      int32 // ordinary API calls / pass requests on the old instance
	newAPI, newTrade     int32 // ordinary API calls / trades on the new instance
	oldAuth, newBody     string
	newAuth              string // bearer the new instance saw on an ordinary call
	hint                 bool   // old instance sends the moved header
	oldStatus, newStatus int
	movedTo              string // what the old one names as the target ("" = the new server)
	body                 string // ordinary response body ("" = {"from":"old"|"new"})
}

func (ti *twoInstances) answer(from string) string {
	if ti.body != "" {
		return ti.body
	}
	return `{"from":"` + from + `"}`
}

func startTwo(t *testing.T) *twoInstances {
	t.Helper()
	ti := &twoInstances{oldStatus: 200, newStatus: 200, hint: true}
	ti.new = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/auth/cli/handoff" && r.Method == "POST" {
			atomic.AddInt32(&ti.newTrade, 1)
			b, _ := io.ReadAll(r.Body)
			ti.newBody = string(b)
			w.WriteHeader(ti.newStatus)
			io.WriteString(w, `{"accessToken":"new_token","apiUrl":"`+ti.new.URL+`"}`)
			return
		}
		atomic.AddInt32(&ti.newAPI, 1)
		ti.newAuth = r.Header.Get("Authorization")
		io.WriteString(w, ti.answer("new"))
	}))
	ti.old = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		to := ti.movedTo
		if to == "" {
			to = ti.new.URL
		}
		if r.URL.Path == "/api/auth/cli/handoff" && r.Method == "GET" {
			atomic.AddInt32(&ti.oldPass, 1)
			ti.oldAuth = r.Header.Get("Authorization")
			w.WriteHeader(ti.oldStatus)
			if ti.oldStatus == 200 {
				io.WriteString(w, `{"movedTo":"`+to+`","handoff":"PASS"}`)
			}
			return
		}
		atomic.AddInt32(&ti.oldAPI, 1)
		if ti.hint {
			w.Header().Set(movedHeader, to)
		}
		io.WriteString(w, ti.answer("old"))
	}))
	t.Cleanup(ti.old.Close)
	t.Cleanup(ti.new.Close)
	return ti
}

func n(v *int32) int32 { return atomic.LoadInt32(v) }

// loggedInTo is a CLI whose saved login is on base, running a command that needs a login.
func loggedInTo(t *testing.T, base string) *client {
	t.Helper()
	setHome(t, t.TempDir())
	t.Setenv("GLANCE_TOKEN", "")
	t.Setenv("GLANCE_API_URL", "")
	if err := writeConfig(Config{ApiUrl: base, Token: "old_token"}); err != nil {
		t.Fatal(err)
	}
	c, _ := newTestClient(base, "old_token")
	c.followMoves = true
	return c
}

// call makes one request the way a command does and returns which instance answered.
func call(t *testing.T, c *client, method, path string) string {
	t.Helper()
	var body io.Reader
	if method != "GET" {
		body = strings.NewReader("{}")
	}
	resp, err := c.authed(method, path, body, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var got struct {
		From string `json:"from"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&got)
	return got.From
}

var t0 = time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)

func setClock(t *testing.T, now time.Time) {
	t.Helper()
	prev := handoffClock
	handoffClock = func() time.Time { return now }
	t.Cleanup(func() { handoffClock = prev })
}

func TestHandoffSwitchesOnTheFirstRead(t *testing.T) {
	ti := startTwo(t)
	c := loggedInTo(t, ti.old.URL)
	var note bytes.Buffer
	c.errOut = &note

	// The command's first read comes back from the NEW instance: the CLI switched in between.
	if from := call(t, c, "GET", "/api/sites/mine"); from != "new" {
		t.Fatalf("first read answered by %q, want the new instance", from)
	}
	cfg := readConfig()
	if cfg == nil || cfg.ApiUrl != ti.new.URL || cfg.Token != "new_token" {
		t.Fatalf("config = %+v, want the new instance and token", cfg)
	}
	if ti.oldAuth != "Bearer old_token" {
		t.Errorf("old instance saw auth %q on the pass request", ti.oldAuth)
	}
	if ti.newAuth != "Bearer new_token" {
		t.Errorf("new instance saw auth %q on the retried read", ti.newAuth)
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
	// The rest of the command stays on the new instance, writes included.
	if from := call(t, c, "POST", "/api/sites/x/y/upload"); from != "new" {
		t.Errorf("later write answered by %q, want the new instance", from)
	}
	if n(&ti.oldAPI) != 1 || n(&ti.oldPass) != 1 || n(&ti.newTrade) != 1 {
		t.Errorf("old api=%d pass=%d, new trade=%d; want 1, 1, 1", n(&ti.oldAPI), n(&ti.oldPass), n(&ti.newTrade))
	}
}

// An instance that does not use this costs nothing: no header, so the CLI never asks.
func TestNoHeaderNoExtraRequest(t *testing.T) {
	ti := startTwo(t)
	ti.hint = false
	c := loggedInTo(t, ti.old.URL)
	for i := 0; i < 3; i++ {
		if from := call(t, c, "GET", "/api/sites/mine"); from != "old" {
			t.Fatalf("answered by %q", from)
		}
	}
	c.finishMove()
	if n(&ti.oldPass) != 0 || n(&ti.newTrade) != 0 || n(&ti.newAPI) != 0 {
		t.Fatalf("extra requests: pass=%d trade=%d new=%d", n(&ti.oldPass), n(&ti.newTrade), n(&ti.newAPI))
	}
	if st := readMoveState(); st.CheckedAt != 0 || st.MovedTo != "" {
		t.Fatalf("state written without a header: %+v", st)
	}
}

// A command that already changed something finishes where it started; the switch comes after.
func TestHandoffWaitsUntilAWriteCommandIsDone(t *testing.T) {
	ti := startTwo(t)
	c := loggedInTo(t, ti.old.URL)
	if from := call(t, c, "POST", "/api/sites/a/b/fork"); from != "old" {
		t.Fatalf("write answered by %q, want the old instance", from)
	}
	// A read later in the same command also stays on the old instance.
	if from := call(t, c, "GET", "/api/sites/a/b"); from != "old" {
		t.Fatalf("read after a write answered by %q, want the old instance", from)
	}
	if cfg := readConfig(); cfg.ApiUrl != ti.old.URL {
		t.Fatalf("config switched mid-command: %+v", cfg)
	}
	if n(&ti.oldPass) != 0 {
		t.Fatalf("asked for a pass mid-command")
	}
	c.finishMove()
	if cfg := readConfig(); cfg.ApiUrl != ti.new.URL || cfg.Token != "new_token" {
		t.Fatalf("config after the command = %+v, want the new instance", cfg)
	}
}

func TestHandoffOnlyOnce(t *testing.T) {
	ti := startTwo(t)
	c := loggedInTo(t, ti.old.URL)
	call(t, c, "GET", "/api/sites/mine")
	// The user later points the CLI back at the old instance on purpose: never moved again.
	_ = writeConfig(Config{ApiUrl: ti.old.URL, Token: "old_again"})
	setClock(t, time.Now().Add(30*24*time.Hour))
	c2, _ := newTestClient(ti.old.URL, "old_again")
	c2.followMoves = true
	if from := call(t, c2, "GET", "/api/sites/mine"); from != "old" {
		t.Fatalf("answered by %q, want the old instance", from)
	}
	c2.finishMove()
	if n(&ti.oldPass) != 1 {
		t.Fatalf("asked for a pass %d times, want 1", n(&ti.oldPass))
	}
	if cfg := readConfig(); cfg.ApiUrl != ti.old.URL {
		t.Fatalf("config moved again: %+v", cfg)
	}
}

// A switch that did not work is tried again at most once a day, and the command still works.
func TestFailedHandoffIsRetriedAtMostOnceADay(t *testing.T) {
	ti := startTwo(t)
	ti.newStatus = 403 // no account on the new instance
	c := loggedInTo(t, ti.old.URL)
	setClock(t, t0)
	if from := call(t, c, "GET", "/api/sites/mine"); from != "old" {
		t.Fatalf("answered by %q, want the old instance", from)
	}
	setClock(t, t0.Add(23*time.Hour))
	call(t, c, "GET", "/api/sites/mine")
	c.finishMove()
	if n(&ti.oldPass) != 1 || n(&ti.newTrade) != 1 {
		t.Fatalf("within a day: pass=%d trade=%d, want 1 and 1", n(&ti.oldPass), n(&ti.newTrade))
	}
	setClock(t, t0.Add(25*time.Hour))
	call(t, c, "GET", "/api/sites/mine")
	if n(&ti.oldPass) != 2 {
		t.Fatalf("after a day: pass=%d, want 2", n(&ti.oldPass))
	}
	if cfg := readConfig(); cfg.ApiUrl != ti.old.URL || cfg.Token != "old_token" {
		t.Fatalf("config changed: %+v", cfg)
	}
}

func TestHandoffNeverWithAnEnvToken(t *testing.T) {
	ti := startTwo(t)
	c := loggedInTo(t, ti.old.URL)
	t.Setenv("GLANCE_TOKEN", "glk_key")
	if from := call(t, c, "GET", "/api/sites/mine"); from != "old" {
		t.Fatalf("answered by %q, want the old instance", from)
	}
	c.finishMove()
	if n(&ti.oldPass) != 0 {
		t.Fatalf("asked for a pass with GLANCE_TOKEN set")
	}
}

func TestHandoffLeavesEverythingOnFailure(t *testing.T) {
	cases := map[string]func(ti *twoInstances){
		"old instance gives no pass": func(ti *twoInstances) { ti.oldStatus = 204 },
		"new instance refuses":       func(ti *twoInstances) { ti.newStatus = 403 },
		"insecure target":            func(ti *twoInstances) { ti.movedTo = "http://team.example.com" },
		"target is itself":           func(ti *twoInstances) { ti.movedTo = ti.old.URL },
		"garbage target":             func(ti *twoInstances) { ti.movedTo = "not a url" },
	}
	for name, tweak := range cases {
		t.Run(name, func(t *testing.T) {
			ti := startTwo(t)
			tweak(ti)
			c := loggedInTo(t, ti.old.URL)
			if from := call(t, c, "GET", "/api/sites/mine"); from != "old" {
				t.Fatalf("answered by %q, want the old instance", from)
			}
			c.finishMove()
			if cfg := readConfig(); cfg.ApiUrl != ti.old.URL || cfg.Token != "old_token" {
				t.Fatalf("config changed: %+v", cfg)
			}
			if st := readMoveState(); st.MovedTo != "" {
				t.Fatalf("recorded a move: %+v", st)
			}
			if c.baseURL != ti.old.URL || c.token != "old_token" {
				t.Fatalf("client switched: %s", c.baseURL)
			}
		})
	}
}

func TestHandoffSkipsATokenNotFromLogin(t *testing.T) {
	ti := startTwo(t)
	loggedInTo(t, ti.old.URL)
	c, _ := newTestClient(ti.old.URL, "SOMETHING-ELSE") // not the saved token
	c.followMoves = true
	call(t, c, "GET", "/api/sites/mine")
	c.finishMove()
	if n(&ti.oldPass) != 0 {
		t.Fatalf("asked for a pass %d times", n(&ti.oldPass))
	}
}

// login, logout and the rest do not follow a move: only the commands that need a login do.
func TestHeaderIgnoredOutsideLoginCommands(t *testing.T) {
	ti := startTwo(t)
	c := loggedInTo(t, ti.old.URL)
	c.followMoves = false
	if from := call(t, c, "GET", "/api/sites/mine"); from != "old" {
		t.Fatalf("answered by %q", from)
	}
	c.finishMove()
	if n(&ti.oldPass) != 0 {
		t.Fatalf("asked for a pass")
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
	call(t, c, "GET", "/api/sites/mine")
	lc, _ := newTestClient("", "")
	_ = lc.logout()
	if st := readMoveState(); st.MovedTo == "" {
		t.Fatal("logout removed the move record")
	}
}

// The saved login belongs to another instance: GLANCE_API_URL points this command somewhere else
// and the saved token goes along (as it always has). A moved header from there must not replace
// the saved login.
func TestHandoffNeverReplacesAnotherInstancesLogin(t *testing.T) {
	ti := startTwo(t)
	setHome(t, t.TempDir())
	t.Setenv("GLANCE_TOKEN", "")
	t.Setenv("GLANCE_API_URL", ti.old.URL)
	if err := writeConfig(Config{ApiUrl: "https://first.example.com", Token: "first_token"}); err != nil {
		t.Fatal(err)
	}
	c, _ := newTestClient(apiBase(), apiToken())
	c.followMoves = true
	if from := call(t, c, "GET", "/api/sites/mine"); from != "old" {
		t.Fatalf("answered by %q", from)
	}
	c.finishMove()
	if n(&ti.oldPass) != 0 || n(&ti.newTrade) != 0 {
		t.Fatalf("tried to move: pass=%d trade=%d", n(&ti.oldPass), n(&ti.newTrade))
	}
	if cfg := readConfig(); cfg.ApiUrl != "https://first.example.com" || cfg.Token != "first_token" {
		t.Fatalf("saved login replaced: %+v", cfg)
	}
}

// A refused move says so, with the command that switches by hand; that login then completes the
// move, so a shell setting that still names the old instance keeps working.
func TestRefusedMoveSaysSoAndALoginCompletesIt(t *testing.T) {
	for _, status := range []int{403, 410} {
		ti := startTwo(t)
		ti.newStatus = status
		c := loggedInTo(t, ti.old.URL)
		var note bytes.Buffer
		c.errOut = &note
		if from := call(t, c, "GET", "/api/sites/mine"); from != "old" {
			t.Fatalf("%d: answered by %q, want the old instance", status, from)
		}
		want := "GLANCE_API_URL=" + ti.new.URL + " glance login"
		if !strings.Contains(note.String(), want) || !strings.Contains(note.String(), "still using "+ti.old.URL) {
			t.Fatalf("%d: note = %q, want it to contain %q", status, note.String(), want)
		}
		if st := readMoveState(); st.MovedTo != "" || st.RefusedTo != ti.new.URL || st.RefusedFrom != ti.old.URL {
			t.Fatalf("%d: state = %+v", status, st)
		}
		// Said once a day, not on every command.
		note.Reset()
		call(t, c, "GET", "/api/sites/mine")
		c.finishMove()
		if note.Len() != 0 {
			t.Fatalf("%d: note repeated: %q", status, note.String())
		}

		// A login somewhere else changes nothing.
		completeRefusedMove("https://elsewhere.example.com", t0)
		if st := readMoveState(); st.MovedTo != "" {
			t.Fatalf("%d: unrelated login recorded a move: %+v", status, st)
		}
		// The login the note asked for completes the move.
		_ = writeConfig(Config{ApiUrl: ti.new.URL, Token: "by_hand"})
		completeRefusedMove(ti.new.URL, t0)
		if st := readMoveState(); st.MovedTo != ti.new.URL || st.MovedFrom != ti.old.URL {
			t.Fatalf("%d: state after login = %+v", status, st)
		}
		t.Setenv("GLANCE_API_URL", ti.old.URL)
		if got := apiBase(); got != ti.new.URL {
			t.Fatalf("%d: apiBase() = %q, want the new instance for the old env URL", status, got)
		}
		t.Setenv("GLANCE_API_URL", "")
	}
}

// A problem that is not a refusal (the new instance is down, or does not know the feature) stays
// silent: there is nothing the person should do.
func TestUnreachableTargetPrintsNothing(t *testing.T) {
	for _, status := range []int{404, 500, 503} {
		ti := startTwo(t)
		ti.newStatus = status
		c := loggedInTo(t, ti.old.URL)
		var note bytes.Buffer
		c.errOut = &note
		call(t, c, "GET", "/api/sites/mine")
		if note.Len() != 0 {
			t.Fatalf("%d: printed %q", status, note.String())
		}
		if st := readMoveState(); st.RefusedTo != "" {
			t.Fatalf("%d: recorded a refusal: %+v", status, st)
		}
	}
}

// dispatch() wiring: these drive real commands, so removing followMoves or finishMove from
// main.go fails them (the tests above call the client directly and would not notice).
func TestDispatchFollowsAMove(t *testing.T) {
	t.Run("a read command switches before it runs", func(t *testing.T) {
		ti := startTwo(t)
		ti.body = "[]"
		loggedInTo(t, ti.old.URL)
		if err := dispatch("list", nil); err != nil {
			t.Fatalf("dispatch(list): %v", err)
		}
		if cfg := readConfig(); cfg.ApiUrl != ti.new.URL || cfg.Token != "new_token" {
			t.Fatalf("config = %+v, want the new instance", cfg)
		}
		if n(&ti.newAPI) != 1 {
			t.Fatalf("the list ran on the new instance %d times, want 1", n(&ti.newAPI))
		}
	})
	t.Run("a write command finishes, then the CLI switches", func(t *testing.T) {
		ti := startTwo(t)
		ti.body = "{}"
		loggedInTo(t, ti.old.URL)
		if err := dispatch("notifications", []string{"--read"}); err != nil {
			t.Fatalf("dispatch(notifications --read): %v", err)
		}
		if n(&ti.oldAPI) != 1 || n(&ti.newAPI) != 0 {
			t.Fatalf("old=%d new=%d, want the write on the old instance only", n(&ti.oldAPI), n(&ti.newAPI))
		}
		if cfg := readConfig(); cfg.ApiUrl != ti.new.URL || cfg.Token != "new_token" {
			t.Fatalf("config = %+v, want the new instance after the command", cfg)
		}
	})
}

// Both login flows complete a refused move: these run the real login(), so deleting the
// completeRefusedMove call in loginout.go or oidc.go fails them.
func TestLoginCompletesARefusedMove(t *testing.T) {
	const oldURL = "https://public.example.com"
	refusedFor := func(t *testing.T, to string) {
		t.Helper()
		setHome(t, t.TempDir())
		t.Setenv("GLANCE_TOKEN", "")
		t.Setenv("GLANCE_API_URL", "")
		writeMoveState(moveState{RefusedFrom: oldURL, RefusedTo: origin(to), CheckedAt: t0.Unix()})
	}
	moved := func(t *testing.T, to string) {
		t.Helper()
		if st := readMoveState(); st.MovedTo != origin(to) || st.MovedFrom != oldURL {
			t.Fatalf("state after login = %+v, want moved to %s", st, to)
		}
		t.Setenv("GLANCE_API_URL", oldURL)
		if got := apiBase(); got != origin(to) {
			t.Fatalf("apiBase() = %q, want the new instance for the old env URL", got)
		}
	}

	t.Run("glance's own login", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/auth/cli/start":
				io.WriteString(w, `{"deviceCode":"DC","userCode":"WXYZ","verificationUri":"https://v","interval":0}`)
			case "/api/auth/cli/poll":
				io.WriteString(w, `{"status":"complete","accessToken":"by_hand"}`)
			default:
				w.WriteHeader(404)
			}
		}))
		defer srv.Close()
		refusedFor(t, srv.URL)
		c, _ := newTestClient(srv.URL, "")
		if err := c.login(); err != nil {
			t.Fatalf("login: %v", err)
		}
		moved(t, srv.URL)
	})

	t.Run("the provider's login", func(t *testing.T) {
		setHome(t, t.TempDir())
		p := newFakeProvider(t, "id")
		refusedFor(t, p.srv.URL)
		c, _ := newTestClient(p.srv.URL, "")
		if err := c.login(); err != nil {
			t.Fatalf("login: %v", err)
		}
		moved(t, p.srv.URL)
	})
}
