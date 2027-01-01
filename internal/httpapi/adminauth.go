package httpapi

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"html/template"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/a840817a/sluice/internal/errkind"
)

const (
	// sessionCookieName names the cookie that carries an admin session.
	sessionCookieName = "sluice_admin"
	// sessionLifetime is how long a login lasts. Using the admin page does not
	// extend it: the page polls every two seconds, so a sliding window would
	// never expire while a tab stays open.
	sessionLifetime = 7 * 24 * time.Hour
	// loginFailDelay slows each failed login so that guessing the password
	// through the form costs at least this long per attempt.
	loginFailDelay = time.Second
)

// adminAuth guards the admin page and API. It accepts either a session cookie
// set by the login page or HTTP Basic credentials, the latter so that scripts
// and curl keep working. Sessions live in memory: restarting the gateway logs
// everyone out, which is also how a changed password takes effect.
type adminAuth struct {
	username, password string

	now       func() time.Time
	failDelay time.Duration
	// loginScript is UI.LoginScript; empty, the login page carries no script.
	loginScript string

	mu       sync.Mutex
	sessions map[string]time.Time // token → expiry
}

func newAdminAuth(username, password string) *adminAuth {
	return &adminAuth{
		username:  username,
		password:  password,
		now:       time.Now,
		failDelay: loginFailDelay,
		sessions:  make(map[string]time.Time),
	}
}

func (a *adminAuth) credentialsMatch(user, pass string) bool {
	u := subtle.ConstantTimeCompare([]byte(user), []byte(a.username))
	p := subtle.ConstantTimeCompare([]byte(pass), []byte(a.password))
	return u&p == 1
}

// newSession records a new session and returns its token.
func (a *adminAuth) newSession() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	token := base64.RawURLEncoding.EncodeToString(b)

	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	// Sessions are only created here, so pruning here keeps the map bounded
	// by the logins of the last sessionLifetime.
	for t, exp := range a.sessions {
		if !now.Before(exp) {
			delete(a.sessions, t)
		}
	}
	a.sessions[token] = now.Add(sessionLifetime)
	return token, nil
}

// hasSession reports whether r carries a session cookie that is still valid.
func (a *adminAuth) hasSession(r *http.Request) bool {
	c, err := r.Cookie(sessionCookieName)
	if err != nil {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	exp, ok := a.sessions[c.Value]
	if !ok {
		return false
	}
	if !a.now().Before(exp) {
		delete(a.sessions, c.Value)
		return false
	}
	return true
}

func (a *adminAuth) endSession(r *http.Request) {
	if c, err := r.Cookie(sessionCookieName); err == nil {
		a.mu.Lock()
		delete(a.sessions, c.Value)
		a.mu.Unlock()
	}
}

// refuse records a failed credential guess from r and waits failDelay, so
// guessing the password is slow. It holds no lock while it waits.
func (a *adminAuth) refuse(r *http.Request, user string) {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		ip = r.RemoteAddr
	}
	slog.Warn("admin login failed", "remote", ip, "username", user)
	time.Sleep(a.failDelay)
}

// crossOriginWrite reports whether r changes state and was sent by a page on
// another origin. The session cookie is SameSite=Strict, which already keeps
// it off cross-site requests; this also covers a browser that still holds
// Basic credentials, and other origins on the same site. A request without an
// Origin header (curl, scripts) is not a cross-origin browser request.
func crossOriginWrite(r *http.Request) bool {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return true // includes "null"
	}
	return !strings.EqualFold(u.Host, r.Host)
}

// refuseCrossOriginWrites answers 403 to a request that crossOriginWrite
// reports, and hands every other one to next.
func refuseCrossOriginWrites(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if crossOriginWrite(r) {
			http.Error(w, "cross-origin request refused", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// middleware lets authenticated requests through. Anything else is sent to
// the login page if it is a browser asking for an admin page, and answered 401
// otherwise. The 401 carries no WWW-Authenticate challenge, which would make
// the browser pop its own login dialog.
func (a *adminAuth) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, pass, hasBasic := r.BasicAuth()
		if (hasBasic && a.credentialsMatch(user, pass)) || a.hasSession(r) {
			next.ServeHTTP(w, r)
			return
		}
		if hasBasic {
			a.refuse(r, user)
			writeError(w, errkind.New(errkind.Unauthorized, "unauthorized", "unauthorized"))
			return
		}
		if r.Method == http.MethodGet && !strings.HasPrefix(r.URL.Path, "/admin/api/") {
			http.Redirect(w, r, "/admin/login", http.StatusFound)
			return
		}
		writeError(w, errkind.New(errkind.Unauthorized, "unauthorized", "unauthorized"))
	})
}

// handleLoginPage serves the login form, or sends an already logged-in
// browser back to the admin page.
func (a *adminAuth) handleLoginPage(w http.ResponseWriter, r *http.Request) {
	if a.hasSession(r) {
		http.Redirect(w, r, "/admin/", http.StatusFound)
		return
	}
	a.renderLoginPage(w, http.StatusOK, "", false)
}

// handleLogin checks the submitted credentials. On success it starts a
// session and returns the browser to the admin page; on failure it logs the
// attempt, waits failDelay, and shows the form again.
func (a *adminAuth) handleLogin(w http.ResponseWriter, r *http.Request) {
	user := r.PostFormValue("username")
	pass := r.PostFormValue("password")
	if !a.credentialsMatch(user, pass) {
		a.refuse(r, user)
		a.renderLoginPage(w, http.StatusUnauthorized, user, true)
		return
	}
	token, err := a.newSession()
	if err != nil {
		slog.Error("admin session creation failed", "err", err)
		http.Error(w, "internal server error", http.StatusInternalServerError)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    token,
		Path:     "/admin",
		MaxAge:   int(sessionLifetime / time.Second),
		HttpOnly: true,
		Secure:   r.TLS != nil,
		SameSite: http.SameSiteStrictMode,
	})
	http.Redirect(w, r, "/admin/", http.StatusSeeOther)
}

// handleLogout ends this browser's session only.
func (a *adminAuth) handleLogout(w http.ResponseWriter, r *http.Request) {
	a.endSession(r)
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/admin",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   r.TLS != nil,
		SameSite: http.SameSiteStrictMode,
	})
	http.Redirect(w, r, "/admin/login", http.StatusSeeOther)
}

// loginWords is every piece of text on the login page in one language. The
// JSON names are the keys that the page's elements carry in data-t.
type loginWords struct {
	Title    string `json:"title"`
	Heading  string `json:"heading"`
	Username string `json:"username"`
	Password string `json:"password"`
	Button   string `json:"button"`
	// Error is left out of the words of a page that shows no error.
	Error string `json:"error,omitempty"`
}

// loginPageLanguage is the language the login page is sent in, which is what a
// client without script sees.
const loginPageLanguage = "zh-Hant"

// loginTexts holds the page's words per language, keyed by the codes lang.mjs
// uses. They live here and not with the admin page's words, because the page
// carries its own: it is readable without script and loads no script file.
var loginTexts = map[string]loginWords{
	loginPageLanguage: {"Sluice — 登入", "後台登入", "帳號", "密碼", "登入", "帳號或密碼錯誤"},
	"en":              {"Sluice — Log in", "Admin login", "Username", "Password", "Log in", "Wrong username or password"},
	"ja":              {"Sluice — ログイン", "管理画面ログイン", "ユーザー名", "パスワード", "ログイン", "ユーザー名またはパスワードが違います"},
}

func (a *adminAuth) renderLoginPage(w http.ResponseWriter, status int, username string, failed bool) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	others := make(map[string]loginWords, len(loginTexts))
	for code, words := range loginTexts {
		if code == loginPageLanguage {
			continue
		}
		if !failed {
			words.Error = ""
		}
		others[code] = words
	}
	page := struct {
		Lang, Username string
		Failed         bool
		Text           loginWords
		Script         template.JS
		Words          map[string]loginWords
	}{
		Lang: loginPageLanguage, Username: username, Failed: failed,
		Text: loginTexts[loginPageLanguage],
		// The script is the gateway's own code, never anything a request sent.
		Script: template.JS(a.loginScript),
		Words:  others,
	}
	if err := loginTmpl.Execute(w, page); err != nil {
		slog.Error("login page render failed", "err", err)
	}
}

// loginTmpl is the login page. The script at its end is a function
// (UI.LoginScript) called with the words of the other languages: it shows the
// page in the language the admin page would pick, by replacing the text of each
// element that carries data-t, the title among them, and <html lang>. It
// stores nothing and touches no form field. It collects every text before it
// writes any, inside one try/catch, so a text it lacks leaves the page as
// sent. It is inline because it has to run before the page is first shown and
// must not add a request before login.
var loginTmpl = template.Must(template.New("login").Parse(`<!DOCTYPE html>
<html lang="{{.Lang}}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title data-t="title">{{.Text.Title}}</title>
<link rel="icon" type="image/png" sizes="32x32" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAp0lEQVR42u2XwQ2AIAxFO4BHB+HorozgDJ4YglW8YTWtQeIBE+Br5PAOGuN/0kooTctKCYaxjGdCIby806R58cUgD4XKWMm6COw3XINwxamECtiG4fFKkNY8gDCorz9XgQp3++O/g4DhBzkCMzPe7BdFyBGoFv4ZAXgJ4E3YBbpAF6guUItRNjGYgEr8VyC7BPAmhB/J4IdS+LEcPpi8YjSDD6ew8XwDqWS+Q5Q76kcAAAAASUVORK5CYII=">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cstyle%3Epath%7Bfill:%230284c7%7D@media(prefers-color-scheme:dark)%7Bpath%7Bfill:%2338bdf8%7D%7D%3C/style%3E%3Cpath fill-rule='evenodd' d='M6 0h12a6 6 0 0 1 6 6v12a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6V6a6 6 0 0 1 6-6zM24 6H7.5a1.5 1.5 0 0 0 0 3H24zM0 15h16.5a1.5 1.5 0 0 1 0 3H0z'/%3E%3C/svg%3E">
<link rel="stylesheet" href="/admin/admin.css">
</head>
<body>
<main class="login-wrap">
  <form class="login-card" method="post" action="/admin/login">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true">
        <svg width="28" height="28" viewBox="0 0 24 24"><path fill="currentColor" fill-rule="evenodd" d="M6 0h12a6 6 0 0 1 6 6v12a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6V6a6 6 0 0 1 6-6zM24 6H7.5a1.5 1.5 0 0 0 0 3H24zM0 15h16.5a1.5 1.5 0 0 1 0 3H0z"/></svg>
      </span>
      <span class="brand-name">SLUICE</span>
    </div>
    <h1 data-t="heading">{{.Text.Heading}}</h1>
    {{if .Failed}}<p class="note err" role="alert" data-t="error">{{.Text.Error}}</p>{{end}}
    <div class="field">
      <label for="username" data-t="username">{{.Text.Username}}</label>
      <input id="username" name="username" autocomplete="username" required value="{{.Username}}"{{if not .Username}} autofocus{{end}}>
    </div>
    <div class="field">
      <label for="password" data-t="password">{{.Text.Password}}</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required{{if .Username}} autofocus{{end}}>
    </div>
    <button class="btn btn-primary btn-lg" type="submit" data-t="button">{{.Text.Button}}</button>
  </form>
</main>
{{if .Script}}<script>{{.Script}}({{.Words}});</script>
{{end}}</body>
</html>
`))
