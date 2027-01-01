package httpapi

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The landing page and the login form declare an empty icon in their head,
// as the player and the admin page do, so a browser that shows one of them
// does not ask for /favicon.ico.
func TestLandingAndLoginPagesDeclareAnEmptyIcon(t *testing.T) {
	f := newFixture(t)
	for _, path := range []string{"/", "/admin/login"} {
		w := f.do(httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("%s: status = %d", path, w.Code)
		}
		head, _, found := strings.Cut(w.Body.String(), "</head>")
		if !found || strings.Count(head, `<link rel="icon" href="data:,">`) != 1 {
			t.Errorf("%s: the page's head does not hold the empty icon once", path)
		}
	}
}
