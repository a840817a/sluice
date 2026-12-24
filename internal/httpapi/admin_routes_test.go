package httpapi

import (
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
)

// openAdminRoutes are the routes below /admin that answer without the admin
// login. The walk below expects every other one to refuse a request that
// carries no credentials.
var openAdminRoutes = map[string]string{
	"GET /admin/login":     "serves the login form",
	"POST /admin/login":    "takes the login form",
	"POST /admin/logout":   "ends the session that the request carries, if any",
	"GET /admin/admin.css": "the login page's stylesheet",
}

// The values of the admin routes' parameters and wildcard. A route with one
// that is not here fails the test, which names the route and the parameter.
var adminRouteParams = map[string]string{
	"{channelID}": "ch1",
	"{exportID}":  "00000000-0000-4000-8000-000000000001",
	"*":           "index.html",
}

var adminRouteParam = regexp.MustCompile(`\{[^}]*\}|\*`)

// Every route below /admin needs the admin login, the open ones apart, and
// every one that writes refuses a request from another origin, the open ones
// included. The routes are the router's own, walked, so an admin route added
// later is checked here without being listed.
func TestEveryAdminRouteIsGuarded(t *testing.T) {
	f := newFixture(t)
	routes, ok := f.router.(chi.Routes)
	if !ok {
		t.Fatalf("the router is a %T", f.router)
	}

	seen := map[string]bool{}
	loginChecked, originChecked := 0, 0
	err := chi.Walk(routes, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if route != "/admin" && !strings.HasPrefix(route, "/admin/") {
			return nil
		}
		name := method + " " + route
		seen[name] = true
		path := adminRouteParam.ReplaceAllStringFunc(route, func(p string) string {
			v, ok := adminRouteParams[p]
			if !ok {
				t.Errorf("%s: no test value for %s", name, p)
			}
			return v
		})

		if _, open := openAdminRoutes[name]; !open {
			loginChecked++
			w := f.do(httptest.NewRequest(method, path, nil))
			// A browser asking for an admin page is sent to the login page;
			// anything else is answered 401.
			if method == http.MethodGet && !strings.HasPrefix(path, "/admin/api/") {
				if w.Code != http.StatusFound || w.Header().Get("Location") != "/admin/login" {
					t.Errorf("%s without credentials: got %d Location %q, want 302 to /admin/login",
						name, w.Code, w.Header().Get("Location"))
				}
			} else {
				if w.Code != http.StatusUnauthorized {
					t.Errorf("%s without credentials: got %d, want 401", name, w.Code)
				}
				// No challenge: it would make the browser pop its own login
				// dialog over the login page.
				if got := w.Header().Get("WWW-Authenticate"); got != "" {
					t.Errorf("%s: WWW-Authenticate = %q, want none", name, got)
				}
			}
		}

		switch method {
		case http.MethodGet, http.MethodHead, http.MethodOptions:
			return nil
		}
		originChecked++
		// httptest requests carry Host example.com.
		write := func(origin string) *httptest.ResponseRecorder {
			req := httptest.NewRequest(method, path, nil)
			req.SetBasicAuth(testAdminUser, testAdminPass)
			if origin != "" {
				req.Header.Set("Origin", origin)
			}
			return f.do(req)
		}
		if w := write("http://evil.test"); w.Code != http.StatusForbidden ||
			w.Body.String() != "cross-origin request refused\n" {
			t.Errorf("%s from another origin: got %d %q, want 403 cross-origin request refused", name, w.Code, w.Body)
		}
		if w := write(""); w.Code == http.StatusForbidden {
			t.Errorf("%s with no Origin: got 403 %q", name, w.Body)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	for name := range openAdminRoutes {
		if !seen[name] {
			t.Errorf("openAdminRoutes names %q, which is not a route of the router", name)
		}
	}
	// The floors are the numbers of routes checked now. A walk that visits no
	// admin route fails here.
	if loginChecked < 20 {
		t.Errorf("%d routes were checked for the login, want at least 20", loginChecked)
	}
	if originChecked < 14 {
		t.Errorf("%d routes were checked for the origin, want at least 14", originChecked)
	}
	t.Logf("checked %d routes for the login, %d for the origin", loginChecked, originChecked)
}
