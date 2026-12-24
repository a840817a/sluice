package httpapi

import (
	"bytes"
	"crypto/tls"
	"encoding/json"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/config"
)

// These tests drive the admin login through the real router, except where a
// test needs to move the clock or shorten the failure delay; those build an
// adminAuth directly.

func loginReq(user, pass string) *http.Request {
	form := url.Values{"username": {user}, "password": {pass}}
	req := httptest.NewRequest(http.MethodPost, "/admin/login", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	return req
}

// login posts the correct credentials and returns the session cookie.
func login(t *testing.T, h http.Handler) *http.Cookie {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, loginReq(testAdminUser, testAdminPass))
	if w.Code != http.StatusSeeOther {
		t.Fatalf("login: got %d, want 303 (body %q)", w.Code, w.Body.String())
	}
	for _, c := range w.Result().Cookies() {
		if c.Name == sessionCookieName {
			return c
		}
	}
	t.Fatalf("login set no %s cookie", sessionCookieName)
	return nil
}

func withCookie(req *http.Request, c *http.Cookie) *http.Request {
	req.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
	return req
}

func TestLoginPageIsPublic(t *testing.T) {
	f := newFixture(t)

	w := f.do(httptest.NewRequest(http.MethodGet, "/admin/login", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("GET /admin/login: got %d, want 200", w.Code)
	}
	body := w.Body.String()
	for _, want := range []string{`action="/admin/login"`, `name="username"`, `name="password"`, `/admin/admin.css`} {
		if !strings.Contains(body, want) {
			t.Errorf("login page lacks %q", want)
		}
	}

	// The page's stylesheet must load before login. The zero UI answers with
	// its placeholder, which proves the request reached the UI handler rather
	// than a redirect to the login page.
	w = f.do(httptest.NewRequest(http.MethodGet, "/admin/admin.css", nil))
	if !strings.Contains(w.Body.String(), "admin UI not loaded") {
		t.Errorf("GET /admin/admin.css without login: got %d %q, want the UI handler", w.Code, w.Body.String())
	}
}

func TestLoginSetsSessionCookie(t *testing.T) {
	f := newFixture(t)

	w := f.do(loginReq(testAdminUser, testAdminPass))
	if w.Code != http.StatusSeeOther {
		t.Fatalf("login: got %d, want 303", w.Code)
	}
	if loc := w.Header().Get("Location"); loc != "/admin/" {
		t.Errorf("Location = %q, want /admin/", loc)
	}
	var c *http.Cookie
	for _, x := range w.Result().Cookies() {
		if x.Name == sessionCookieName {
			c = x
		}
	}
	if c == nil {
		t.Fatal("no session cookie")
	}
	if !c.HttpOnly {
		t.Error("cookie is not HttpOnly")
	}
	if c.SameSite != http.SameSiteStrictMode {
		t.Errorf("SameSite = %v, want Strict", c.SameSite)
	}
	if c.Path != "/admin" {
		t.Errorf("Path = %q, want /admin", c.Path)
	}
	if c.Secure {
		t.Error("cookie is Secure on a plain-HTTP request")
	}
	if c.MaxAge != int(sessionLifetime/time.Second) {
		t.Errorf("MaxAge = %d, want %d", c.MaxAge, int(sessionLifetime/time.Second))
	}

	// The cookie authenticates the API.
	w = f.do(withCookie(httptest.NewRequest(http.MethodGet, "/admin/api/channels", nil), c))
	if w.Code != http.StatusOK {
		t.Fatalf("GET /admin/api/channels with session: got %d, want 200", w.Code)
	}
	// And the admin pages.
	w = f.do(withCookie(httptest.NewRequest(http.MethodGet, "/admin/", nil), c))
	if !strings.Contains(w.Body.String(), "admin UI not loaded") {
		t.Errorf("GET /admin/ with session: got %d %q, want the UI handler", w.Code, w.Body.String())
	}
}

func TestLoginCookieSecureOverTLS(t *testing.T) {
	f := newFixture(t)

	req := loginReq(testAdminUser, testAdminPass)
	req.TLS = &tls.ConnectionState{}
	w := f.do(req)
	for _, c := range w.Result().Cookies() {
		if c.Name == sessionCookieName && !c.Secure {
			t.Error("cookie set over TLS is not Secure")
		}
	}
}

func TestLoginRejectsWrongCredentials(t *testing.T) {
	f := newFixture(t)

	w := f.do(loginReq(testAdminUser, "nope"))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("wrong password: got %d, want 401", w.Code)
	}
	if !strings.Contains(w.Body.String(), "帳號或密碼錯誤") {
		t.Errorf("wrong password: page lacks the error message")
	}
	if !strings.Contains(w.Body.String(), `name="password"`) {
		t.Errorf("wrong password: response is not the login form")
	}
	for _, c := range w.Result().Cookies() {
		if c.Name == sessionCookieName && c.MaxAge >= 0 && c.Value != "" {
			t.Errorf("wrong password set a session cookie")
		}
	}
}

func TestLoginFailureIsDelayedAndLogged(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	a := newAdminAuth(testAdminUser, testAdminPass)
	a.failDelay = 80 * time.Millisecond

	req := loginReq("mallory", "nope")
	req.RemoteAddr = "203.0.113.9:4444"
	start := time.Now()
	w := httptest.NewRecorder()
	a.handleLogin(w, req)
	if elapsed := time.Since(start); elapsed < a.failDelay {
		t.Errorf("failed login answered after %v, want at least %v", elapsed, a.failDelay)
	}
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("got %d, want 401", w.Code)
	}
	logged := buf.String()
	for _, want := range []string{"level=WARN", "203.0.113.9", "mallory"} {
		if !strings.Contains(logged, want) {
			t.Errorf("log %q lacks %q", logged, want)
		}
	}
	if strings.Contains(logged, "nope") {
		t.Errorf("log %q contains the attempted password", logged)
	}

	// A correct login is not delayed.
	start = time.Now()
	a.handleLogin(httptest.NewRecorder(), loginReq(testAdminUser, testAdminPass))
	if elapsed := time.Since(start); elapsed >= a.failDelay {
		t.Errorf("correct login took %v, want no delay", elapsed)
	}
}

// lockedBuffer is a log sink that background goroutines of a running gateway
// may write to while a test reads it.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestWrongBasicCredentialsAreDelayedAndLogged(t *testing.T) {
	f := newFixture(t)
	var logs lockedBuffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	req := httptest.NewRequest(http.MethodGet, "/admin/api/channels", nil)
	req.SetBasicAuth(testAdminUser, "wrong")
	req.RemoteAddr = "203.0.113.9:4444"
	start := time.Now()
	w := f.do(req)
	if elapsed := time.Since(start); elapsed < loginFailDelay {
		t.Errorf("wrong Basic password answered after %v, want at least %v", elapsed, loginFailDelay)
	}
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("got %d, want 401", w.Code)
	}
	if got := w.Header().Get("WWW-Authenticate"); got != "" {
		t.Errorf("401 carries WWW-Authenticate %q", got)
	}
	logged := logs.String()
	for _, want := range []string{"level=WARN", "203.0.113.9", testAdminUser} {
		if !strings.Contains(logged, want) {
			t.Errorf("log %q lacks %q", logged, want)
		}
	}
	if strings.Contains(logged, "wrong") {
		t.Errorf("log %q contains the attempted password", logged)
	}
}

func TestBasicAuthWithoutAGuessIsNotDelayed(t *testing.T) {
	f := newFixture(t)

	start := time.Now()
	w := f.do(httptest.NewRequest(http.MethodGet, "/admin/api/channels", nil))
	if elapsed := time.Since(start); elapsed >= loginFailDelay/2 {
		t.Errorf("request without credentials took %v, want no delay", elapsed)
	}
	if w.Code != http.StatusUnauthorized {
		t.Errorf("no credentials: got %d, want 401", w.Code)
	}

	req := httptest.NewRequest(http.MethodGet, "/admin/api/channels", nil)
	req.SetBasicAuth(testAdminUser, testAdminPass)
	start = time.Now()
	w = f.do(req)
	if elapsed := time.Since(start); elapsed >= loginFailDelay/2 {
		t.Errorf("correct Basic credentials took %v, want no delay", elapsed)
	}
	if w.Code != http.StatusOK {
		t.Errorf("correct Basic credentials: got %d, want 200", w.Code)
	}
}

func TestUnauthenticatedAdminRequests(t *testing.T) {
	f := newFixture(t)

	for _, p := range []string{"/admin", "/admin/", "/admin/index.html"} {
		w := f.do(httptest.NewRequest(http.MethodGet, p, nil))
		if w.Code != http.StatusFound {
			t.Errorf("GET %s: got %d, want 302", p, w.Code)
		}
		if loc := w.Header().Get("Location"); loc != "/admin/login" {
			t.Errorf("GET %s: Location = %q, want /admin/login", p, loc)
		}
	}

	// A bogus cookie is no session.
	req := httptest.NewRequest(http.MethodGet, "/admin/api/channels", nil)
	req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: "forged"})
	if w := f.do(req); w.Code != http.StatusUnauthorized {
		t.Errorf("forged cookie: got %d, want 401", w.Code)
	}
}

func TestLoggedInLoginPageRedirects(t *testing.T) {
	f := newFixture(t)
	c := login(t, f.router)

	w := f.do(withCookie(httptest.NewRequest(http.MethodGet, "/admin/login", nil), c))
	if w.Code != http.StatusFound {
		t.Fatalf("GET /admin/login while logged in: got %d, want 302", w.Code)
	}
	if loc := w.Header().Get("Location"); loc != "/admin/" {
		t.Errorf("Location = %q, want /admin/", loc)
	}
}

func TestLogout(t *testing.T) {
	f := newFixture(t)
	c := login(t, f.router)
	other := login(t, f.router)

	w := f.do(withCookie(httptest.NewRequest(http.MethodPost, "/admin/logout", nil), c))
	if w.Code != http.StatusSeeOther {
		t.Fatalf("logout: got %d, want 303", w.Code)
	}
	if loc := w.Header().Get("Location"); loc != "/admin/login" {
		t.Errorf("Location = %q, want /admin/login", loc)
	}
	cleared := false
	for _, x := range w.Result().Cookies() {
		if x.Name == sessionCookieName && x.MaxAge < 0 {
			cleared = true
		}
	}
	if !cleared {
		t.Error("logout did not clear the cookie")
	}

	// The server forgot the session, so replaying the old cookie fails.
	w = f.do(withCookie(httptest.NewRequest(http.MethodGet, "/admin/api/channels", nil), c))
	if w.Code != http.StatusUnauthorized {
		t.Errorf("old cookie after logout: got %d, want 401", w.Code)
	}
	// Another browser's session survives.
	w = f.do(withCookie(httptest.NewRequest(http.MethodGet, "/admin/api/channels", nil), other))
	if w.Code != http.StatusOK {
		t.Errorf("other session after logout: got %d, want 200", w.Code)
	}
}

func TestSessionExpiresAfterLifetimeEvenWhenUsed(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	a := newAdminAuth(testAdminUser, testAdminPass)
	a.now = func() time.Time { return now }
	h := a.middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	c := login(t, http.HandlerFunc(a.handleLogin))
	get := func() int {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, withCookie(httptest.NewRequest(http.MethodGet, "/admin/api/channels", nil), c))
		return w.Code
	}

	now = now.Add(sessionLifetime - time.Hour)
	if code := get(); code != http.StatusOK {
		t.Fatalf("just before expiry: got %d, want 200", code)
	}
	now = now.Add(2 * time.Hour)
	if code := get(); code != http.StatusUnauthorized {
		t.Fatalf("after expiry despite recent use: got %d, want 401", code)
	}
}

func TestCrossOriginWritesRejected(t *testing.T) {
	f := newFixture(t)
	c := login(t, f.router)

	// httptest requests carry Host example.com.
	post := func(path, origin string, cookie *http.Cookie, basic bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader("{}"))
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if cookie != nil {
			withCookie(req, cookie)
		}
		if basic {
			req.SetBasicAuth(testAdminUser, testAdminPass)
		}
		return f.do(req)
	}

	if w := post("/admin/api/channels", "http://evil.test", c, false); w.Code != http.StatusForbidden {
		t.Errorf("cookie write from foreign origin: got %d, want 403", w.Code)
	}
	if w := post("/admin/api/channels", "null", c, false); w.Code != http.StatusForbidden {
		t.Errorf("cookie write from null origin: got %d, want 403", w.Code)
	}
	if w := post("/admin/api/channels", "http://evil.test", nil, true); w.Code != http.StatusForbidden {
		t.Errorf("basic-auth write from foreign origin: got %d, want 403", w.Code)
	}
	// Same origin, and no Origin at all (curl), reach the handler.
	if w := post("/admin/api/channels", "http://example.com", c, false); w.Code == http.StatusForbidden || w.Code == http.StatusUnauthorized {
		t.Errorf("same-origin write: got %d, want the handler", w.Code)
	}
	if w := post("/admin/api/channels", "", nil, true); w.Code == http.StatusForbidden || w.Code == http.StatusUnauthorized {
		t.Errorf("curl-style write: got %d, want the handler", w.Code)
	}

	// Login and logout are writes too.
	req := loginReq(testAdminUser, testAdminPass)
	req.Header.Set("Origin", "http://evil.test")
	if w := f.do(req); w.Code != http.StatusForbidden {
		t.Errorf("login from foreign origin: got %d, want 403", w.Code)
	}
	if w := post("/admin/logout", "http://evil.test", c, false); w.Code != http.StatusForbidden {
		t.Errorf("logout from foreign origin: got %d, want 403", w.Code)
	}
	w := f.do(withCookie(httptest.NewRequest(http.MethodGet, "/admin/api/channels", nil), c))
	if w.Code != http.StatusOK {
		t.Errorf("session after rejected cross-origin logout: got %d, want 200", w.Code)
	}
}

// A write from another origin is refused before its credentials are looked
// at: a wrong password there is answered 403, not logged and not delayed.
func TestCrossOriginWriteIsRefusedBeforeTheCredentials(t *testing.T) {
	f := newFixture(t)
	var logs lockedBuffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	basic := httptest.NewRequest(http.MethodPost, "/admin/api/channels", nil)
	basic.SetBasicAuth(testAdminUser, "wrong")
	for _, req := range []*http.Request{basic, loginReq(testAdminUser, "wrong")} {
		req.Header.Set("Origin", "http://evil.test")
		start := time.Now()
		w := f.do(req)
		if elapsed := time.Since(start); elapsed >= loginFailDelay/2 {
			t.Errorf("%s: answered after %v, want no delay", req.URL.Path, elapsed)
		}
		if w.Code != http.StatusForbidden {
			t.Errorf("%s: got %d, want 403", req.URL.Path, w.Code)
		}
	}
	if logged := logs.String(); strings.Contains(logged, "admin login failed") {
		t.Errorf("a refused cross-origin write logged a failed login: %q", logged)
	}
}

// The login page is sent in Traditional Chinese, so it works without script.
// Each text is in an element that carries its key; the other languages' words
// are handed to the script at the end of the page, once each.
func TestLoginPageCarriesThreeLanguages(t *testing.T) {
	h := NewRouter(config.Config{}, &Server{}, &AdminServer{}, UI{LoginScript: "(function () {})"})
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/admin/login", nil))
	body := w.Body.String()
	if !strings.Contains(body, `<html lang="zh-Hant">`) {
		t.Errorf("login page is not sent as zh-Hant")
	}
	// element, its key, the text it shows as sent, then its English and Japanese.
	for _, c := range []struct{ open, key, zh, en, ja string }{
		{"<title", "title", "Sluice — 登入", "Sluice — Log in", "Sluice — ログイン"},
		{"<h1", "heading", "後台登入", "Admin login", "管理画面ログイン"},
		{`<label for="username"`, "username", "帳號", "Username", "ユーザー名"},
		{`<label for="password"`, "password", "密碼", "Password", "パスワード"},
		{`<button`, "button", "登入", "Log in", "ログイン"},
	} {
		checkLoginElement(t, body, c.open, c.key, c.zh)
		// Quoted, as the words hold it: "Log in" is also part of the title.
		for _, word := range []string{c.en, c.ja} {
			if n := strings.Count(body, `"`+word+`"`); n != 1 {
				t.Errorf("%q is in the page %d times, want once", word, n)
			}
		}
	}
	for _, absent := range []string{`role="alert"`, `data-t="error"`, `"error"`, "帳號或密碼錯誤",
		"Wrong username or password", "ユーザー名またはパスワードが違います"} {
		if strings.Contains(body, absent) {
			t.Errorf("a fresh login page holds %q", absent)
		}
	}
}

// checkLoginElement fails unless the element that starts with open carries key
// and shows text.
func checkLoginElement(t *testing.T, body, open, key, text string) {
	t.Helper()
	i := strings.Index(body, open)
	if i < 0 {
		t.Errorf("login page lacks %s", open)
		return
	}
	tag := body[i : i+strings.Index(body[i:], "</")]
	if !strings.Contains(tag, ` data-t="`+key+`"`) || !strings.HasSuffix(tag, ">"+text) {
		t.Errorf("%s ... lacks the key %q or the text %q: %s", open, key, text, tag)
	}
}

func TestLoginFailureCarriesTheErrorInThreeLanguages(t *testing.T) {
	h := NewRouter(config.Config{}, &Server{}, &AdminServer{}, UI{LoginScript: "(function () {})"})
	w := httptest.NewRecorder()
	h.ServeHTTP(w, loginReq(testAdminUser, "nope"))
	body := w.Body.String()
	// The stylesheet colours a message box by these classes.
	checkLoginElement(t, body, `<p class="note err" role="alert"`, "error", "帳號或密碼錯誤")
	for _, word := range []string{"Wrong username or password", "ユーザー名またはパスワードが違います"} {
		if n := strings.Count(body, `"`+word+`"`); n != 1 {
			t.Errorf("%q is in the page %d times, want once", word, n)
		}
	}
}

// The page ends with the script it was given, called with the words; given
// none, it has no script.
func TestLoginPageScript(t *testing.T) {
	const script = `(function (words) { "a <b> && c"; })`
	page := func(ui UI) string {
		h := NewRouter(config.Config{}, &Server{}, &AdminServer{}, ui)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/admin/login", nil))
		return w.Body.String()
	}

	body := page(UI{LoginScript: script})
	// As it is: not escaped, not quoted, and followed by the words.
	if !strings.Contains(body, "<script>"+script+`({"en":{`) {
		t.Errorf("the page does not call the script with the words:\n%s", body)
	}
	if !strings.HasSuffix(body, "});</script>\n</body>\n</html>\n") {
		t.Errorf("the page does not end with the script:\n%s", body)
	}
	if n := strings.Count(body, "<script"); n != 1 {
		t.Errorf("page has %d <script> elements, want one", n)
	}

	if body := page(UI{}); strings.Contains(body, "<script") {
		t.Errorf("a page given no script has one:\n%s", body)
	}
}

// loginPageWords renders a failed login's page and returns the words that the
// script is called with.
func loginPageWords(t *testing.T) map[string]map[string]string {
	t.Helper()
	a := newAdminAuth(testAdminUser, testAdminPass)
	a.loginScript = "(script)"
	w := httptest.NewRecorder()
	a.renderLoginPage(w, http.StatusUnauthorized, "", true)
	_, rest, called := strings.Cut(w.Body.String(), "<script>(script)(")
	data, _, closed := strings.Cut(rest, ");</script>")
	if !called || !closed {
		t.Fatalf("no call of the script:\n%s", w.Body.String())
	}
	var words map[string]map[string]string
	if err := json.Unmarshal([]byte(data), &words); err != nil {
		t.Fatalf("the words are not an object of texts per language: %v\n%s", err, data)
	}
	return words
}

// What the form echoes back after a failed login is the user's text: it is
// escaped, in the value and nowhere else.
func TestLoginFailureEscapesTheUsername(t *testing.T) {
	h := NewRouter(config.Config{}, &Server{}, &AdminServer{}, UI{LoginScript: "(function () {})"})
	w := httptest.NewRecorder()
	h.ServeHTTP(w, loginReq(`"><script>alert(1)</script>`, "nope"))
	body := w.Body.String()
	if strings.Contains(body, `<script>alert(1)`) || strings.Contains(body, `"><script>`) {
		t.Errorf("the username came back unescaped:\n%s", body)
	}
	if !strings.Contains(body, `value="&#34;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"`) {
		t.Errorf("the username is not echoed escaped in the value")
	}
	if n := strings.Count(body, "<script"); n != 1 {
		t.Errorf("page has %d <script> elements, want only its own one", n)
	}
}

// Every key that an element carries has a word in every language, every word
// has an element, and the script is handed each language's words.
func TestLoginTextsAreFilledInEveryLanguage(t *testing.T) {
	for _, code := range []string{"zh-Hant", "en", "ja"} {
		if _, ok := loginTexts[code]; !ok {
			t.Errorf("no login words for %s", code)
		}
	}
	if len(loginTexts) != 3 {
		t.Errorf("login words for %d languages, want 3", len(loginTexts))
	}

	a := newAdminAuth(testAdminUser, testAdminPass)
	w := httptest.NewRecorder()
	a.renderLoginPage(w, http.StatusUnauthorized, "", true)
	var keys []string
	for _, m := range regexp.MustCompile(` data-t="([^"]*)"`).FindAllStringSubmatch(w.Body.String(), -1) {
		keys = append(keys, m[1])
	}
	slices.Sort(keys)

	words := loginPageWords(t)
	if len(words) != len(loginTexts)-1 {
		t.Errorf("the page hands the script %d languages, want every one it was not sent in", len(words))
	}
	for code, texts := range loginTexts {
		data, err := json.Marshal(texts)
		if err != nil {
			t.Fatal(err)
		}
		var want map[string]string
		if err := json.Unmarshal(data, &want); err != nil {
			t.Fatal(err)
		}
		if got := slices.Sorted(maps.Keys(want)); !slices.Equal(got, keys) {
			t.Errorf("%s: words for %v, elements carry %v", code, got, keys)
		}
		for key, text := range want {
			if strings.TrimSpace(text) == "" {
				t.Errorf("%s: %s is empty", code, key)
			}
		}
		if code != loginPageLanguage && !maps.Equal(words[code], want) {
			t.Errorf("%s: the script is handed %v, want %v", code, words[code], want)
		}
	}
}

// A language is added by a row of loginTexts and nothing else.
func TestLoginPageCarriesEveryLanguageOfTheTable(t *testing.T) {
	loginTexts["xx"] = loginWords{"t", "h", "u", "p", "b", "e"}
	t.Cleanup(func() { delete(loginTexts, "xx") })
	want := map[string]string{"title": "t", "heading": "h", "username": "u", "password": "p", "button": "b", "error": "e"}
	if got := loginPageWords(t)["xx"]; !maps.Equal(got, want) {
		t.Errorf("words of a new language: got %v, want %v", got, want)
	}
}
