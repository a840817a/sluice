package web

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"image"
	"image/color"
	"image/png"
	"io/fs"
	"mime"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"testing"
)

const (
	immutableAdmin  = "max-age=31536000, immutable"
	immutablePlayer = "public, max-age=31536000, immutable"
	vendorScript    = "/player-assets/vendor/shaka-player.5.3.7.compiled.js"
	staleVersion    = "~000000000000"
)

// A served site as the tests see it: where it is mounted, the files of its
// page, and what its handler is.
type siteCase struct {
	name      string
	mount     string // "/admin"
	root      string // "admin/"
	bundle    string // "admin/"
	pageName  string // "admin/index.html"
	pageURL   string // a URL that serves the page
	immutable string // Cache-Control of a current versioned file
	handler   http.Handler
	version   func() string
}

func siteCases() []siteCase {
	return []siteCase{
		{"admin", "/admin", "admin/", "admin/", "admin/index.html", "/admin/", immutableAdmin, AdminHandler(), func() string { return admin.version }},
		{"player", "/player-assets", "", "player/", "player.html", "/player/example", immutablePlayer, PlayerAssetsHandler(), func() string { return player.version }},
	}
}

func (c siteCase) pageHandler() http.Handler {
	if c.name == "admin" {
		return AdminHandler()
	}
	return PlayerHandler()
}

// versioned is the versioned URL of a file below static/ ("admin/js/main.js").
func (c siteCase) versioned(name string) string { return c.mount + "/~" + c.version() + "/" + name }

// plain is the unversioned URL of a file below the site's root.
func (c siteCase) plain(name string) string { return c.mount + "/" + strings.TrimPrefix(name, c.root) }

func do(h http.Handler, method, target string, header ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// handlerFor picks the handler that serves a URL the pages refer to.
func handlerFor(t *testing.T, url string) http.Handler {
	t.Helper()
	switch {
	case strings.HasPrefix(url, "/admin/"):
		return AdminHandler()
	case strings.HasPrefix(url, "/player-assets/"):
		return PlayerAssetsHandler()
	}
	t.Fatalf("no handler for %s", url)
	return nil
}

func isJS(contentType string) bool {
	mediaType, _, err := mime.ParseMediaType(contentType)
	return err == nil && (mediaType == "text/javascript" || mediaType == "application/javascript")
}

func pageBody(t *testing.T, c siteCase) string {
	t.Helper()
	rec := do(c.pageHandler(), http.MethodGet, c.pageURL)
	if rec.Code != http.StatusOK {
		t.Fatalf("%s page status = %d", c.name, rec.Code)
	}
	return rec.Body.String()
}

var refAttr = regexp.MustCompile(`\b(?:src|href)="([^"]*)"`)

// references lists the URLs below /admin/ and /player-assets/ a page names.
func references(page string) []string {
	var urls []string
	for _, m := range refAttr.FindAllStringSubmatch(page, -1) {
		if strings.HasPrefix(m[1], "/admin/") || strings.HasPrefix(m[1], "/player-assets/") {
			urls = append(urls, m[1])
		}
	}
	return urls
}

func preloads(page string) []string {
	var urls []string
	for _, m := range regexp.MustCompile(`<link rel="modulepreload" href="([^"]*)">`).FindAllStringSubmatch(page, -1) {
		urls = append(urls, m[1])
	}
	return urls
}

// ownScripts walks the embedded tree for the .js/.mjs files of a site's page,
// those of shared/ among them.
func ownScripts(t *testing.T, c siteCase) []string {
	t.Helper()
	var names []string
	err := fs.WalkDir(staticFiles, "static", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		name := strings.TrimPrefix(p, "static/")
		if (strings.HasPrefix(name, c.bundle) || strings.HasPrefix(name, "shared/")) && name != c.pageName && (strings.HasSuffix(name, ".js") || strings.HasSuffix(name, ".mjs")) {
			names = append(names, name)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(names)
	return names
}

func sorted(s []string) []string {
	out := append([]string(nil), s...)
	sort.Strings(out)
	return out
}

func equal(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestPlayerLoadsEmbeddedPageScript(t *testing.T) {
	page := httptest.NewRecorder()
	PlayerHandler().ServeHTTP(page, httptest.NewRequest(http.MethodGet, "/player/example", nil))
	if page.Code != http.StatusOK {
		t.Fatalf("player status = %d", page.Code)
	}
	pagePath := "/player-assets/~" + player.version + "/player/page.js"
	if !strings.Contains(page.Body.String(), `src="`+pagePath+`"`) {
		t.Fatal("player does not load the page script")
	}
	servedModule := func(path string) string {
		t.Helper()
		asset := httptest.NewRecorder()
		PlayerAssetsHandler().ServeHTTP(asset, httptest.NewRequest(http.MethodGet, path, nil))
		if asset.Code != http.StatusOK {
			t.Fatalf("%s status = %d", path, asset.Code)
		}
		if !isJS(asset.Header().Get("Content-Type")) {
			t.Fatalf("%s cannot be imported: Content-Type = %q", path, asset.Header().Get("Content-Type"))
		}
		return asset.Body.String()
	}
	if !strings.Contains(servedModule(pagePath), "from './playback.mjs'") {
		t.Fatal("page script does not import the playback module")
	}
	if !strings.Contains(servedModule("/player-assets/~"+player.version+"/player/playback.mjs"), "export function createPlayback") {
		t.Fatal("embedded asset does not contain the playback module")
	}
}

func TestAdminServesItemViewModule(t *testing.T) {
	assetPath := "/admin/~" + admin.version + "/admin/js/item-view.mjs"
	asset := httptest.NewRecorder()
	AdminHandler().ServeHTTP(asset, httptest.NewRequest(http.MethodGet, assetPath, nil))
	if asset.Code != http.StatusOK {
		t.Fatalf("item view module status = %d", asset.Code)
	}
	if !isJS(asset.Header().Get("Content-Type")) {
		t.Fatalf("item view module cannot be imported: Content-Type = %q", asset.Header().Get("Content-Type"))
	}
	if !strings.Contains(asset.Body.String(), "export function itemView") {
		t.Fatal("embedded asset does not contain the item view module")
	}
}

func TestPagesRevalidateAndAnswer304(t *testing.T) {
	for _, c := range siteCases() {
		t.Run(c.name, func(t *testing.T) {
			rec := do(c.pageHandler(), http.MethodGet, c.pageURL)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d", rec.Code)
			}
			if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
				t.Errorf("Content-Type = %q", ct)
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
				t.Errorf("Cache-Control = %q, want no-cache", cc)
			}
			etag := rec.Header().Get("ETag")
			if etag == "" || !strings.HasPrefix(etag, `"`) || strings.HasPrefix(etag, "W/") {
				t.Fatalf("ETag = %q, want a strong validator", etag)
			}
			again := do(c.pageHandler(), http.MethodGet, c.pageURL, "If-None-Match", etag)
			if again.Code != http.StatusNotModified || again.Body.Len() != 0 {
				t.Errorf("matching validator: status = %d, body = %d bytes", again.Code, again.Body.Len())
			}
			wrong := do(c.pageHandler(), http.MethodGet, c.pageURL, "If-None-Match", `"nope"`)
			if wrong.Code != http.StatusOK || !bytes.Equal(wrong.Body.Bytes(), rec.Body.Bytes()) {
				t.Errorf("wrong validator: status = %d", wrong.Code)
			}
		})
	}
}

// The validator is made from the content: a strong quoted hash of the bytes served.
func TestETagIsAHashOfTheBody(t *testing.T) {
	for _, u := range []string{"/admin/", "/admin/js/main.js", "/admin/admin.css"} {
		rec := do(AdminHandler(), http.MethodGet, u)
		sum := sha256.Sum256(rec.Body.Bytes())
		if want := `"` + hex.EncodeToString(sum[:16]) + `"`; rec.Header().Get("ETag") != want {
			t.Errorf("%s: ETag = %q, want %q", u, rec.Header().Get("ETag"), want)
		}
	}
	a := do(AdminHandler(), http.MethodGet, "/admin/js/main.js").Header().Get("ETag")
	b := do(AdminHandler(), http.MethodGet, "/admin/js/api.js").Header().Get("ETag")
	if a == b {
		t.Error("different files share an ETag")
	}
}

// The player page is the same whatever channel its path names.
func TestPlayerPageIsTheSameForEveryChannel(t *testing.T) {
	a := do(PlayerHandler(), http.MethodGet, "/player/one")
	b := do(PlayerHandler(), http.MethodGet, "/player/two/extra")
	if a.Code != http.StatusOK || b.Code != http.StatusOK || a.Body.String() != b.Body.String() || a.Header().Get("ETag") != b.Header().Get("ETag") {
		t.Fatalf("pages differ: %d %d", a.Code, b.Code)
	}
}

func TestEveryReferenceOfThePagesIsServedWithItsCachePolicy(t *testing.T) {
	for _, c := range siteCases() {
		t.Run(c.name, func(t *testing.T) {
			urls := references(pageBody(t, c))
			if len(urls) == 0 {
				t.Fatal("page refers to nothing")
			}
			sawVendor := false
			for _, u := range urls {
				rec := do(handlerFor(t, u), http.MethodGet, u)
				if rec.Code != http.StatusOK {
					t.Errorf("%s status = %d", u, rec.Code)
					continue
				}
				if rec.Header().Get("ETag") == "" {
					t.Errorf("%s has no ETag", u)
				}
				if strings.HasPrefix(u, "/player-assets/vendor/") {
					sawVendor = true
					if u != vendorScript {
						t.Errorf("vendor reference %s is not the plain URL %s", u, vendorScript)
					}
					if cc := rec.Header().Get("Cache-Control"); cc != immutablePlayer {
						t.Errorf("%s Cache-Control = %q", u, cc)
					}
					continue
				}
				if !strings.HasPrefix(u, c.mount+"/~"+c.version()+"/") {
					t.Errorf("%s does not carry the version %s", u, c.version())
				}
				if cc := rec.Header().Get("Cache-Control"); cc != c.immutable {
					t.Errorf("%s Cache-Control = %q, want %q", u, cc, c.immutable)
				}
			}
			if c.name == "player" && !sawVendor {
				t.Error("player page does not name the vendor script")
			}
		})
	}
}

func TestSameFileByVersionedPlainAndStaleURL(t *testing.T) {
	cases := []struct {
		c    siteCase
		file string
	}{
		{siteCases()[0], "admin/js/main.js"},
		{siteCases()[0], "admin/admin.css"},
		{siteCases()[0], "admin/js/item-view.mjs"},
		{siteCases()[1], "player/page.js"},
		{siteCases()[1], "player/playback.mjs"},
	}
	for _, tc := range cases {
		c := tc.c
		t.Run(c.name+"/"+tc.file, func(t *testing.T) {
			cur := do(c.handler, http.MethodGet, c.versioned(tc.file))
			if cur.Code != http.StatusOK || cur.Header().Get("Cache-Control") != c.immutable {
				t.Fatalf("versioned: status = %d, Cache-Control = %q", cur.Code, cur.Header().Get("Cache-Control"))
			}
			for label, u := range map[string]string{
				"plain": c.plain(tc.file),
				"stale": c.mount + "/" + staleVersion + "/" + tc.file,
			} {
				rec := do(c.handler, http.MethodGet, u)
				if rec.Code != http.StatusOK {
					t.Errorf("%s: status = %d", label, rec.Code)
					continue
				}
				if !bytes.Equal(rec.Body.Bytes(), cur.Body.Bytes()) {
					t.Errorf("%s: body differs", label)
				}
				if rec.Header().Get("ETag") != cur.Header().Get("ETag") || rec.Header().Get("ETag") == "" {
					t.Errorf("%s: ETag %q != %q", label, rec.Header().Get("ETag"), cur.Header().Get("ETag"))
				}
				if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
					t.Errorf("%s: Cache-Control = %q, want no-cache", label, cc)
				}
				if rec.Header().Get("Content-Type") != cur.Header().Get("Content-Type") {
					t.Errorf("%s: Content-Type differs", label)
				}
			}
		})
	}
}

// Below a version a path is relative to static/, so under the admin mount it
// can name the admin page, which is in the site's bundle and is not one of its
// own files. It is to be asked for again even under the current version.
func TestCurrentVersionKeepsOnlyOwnFilesForGood(t *testing.T) {
	c := siteCases()[0]
	rec := do(c.handler, http.MethodGet, c.versioned(c.pageName))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("Cache-Control = %q, want no-cache", cc)
	}
}

// A mount serves the files of its site's bundle, of shared/ and of vendor/.
// A path that names another embedded file, the other site's or the player's
// page, is not found: by the current version, by a stale one, or by none.
func TestAMountServesItsBundleSharedAndVendorOnly(t *testing.T) {
	adminCase, playerCase := siteCases()[0], siteCases()[1]
	for _, tc := range []struct {
		h    http.Handler
		path string
		want int
	}{
		{adminCase.handler, adminCase.versioned("player/page.js"), http.StatusNotFound},
		{adminCase.handler, adminCase.versioned("player.html"), http.StatusNotFound},
		{adminCase.handler, "/admin/" + staleVersion + "/player/page.js", http.StatusNotFound},
		{playerCase.handler, playerCase.versioned("admin/js/main.js"), http.StatusNotFound},
		{playerCase.handler, playerCase.versioned("admin/index.html"), http.StatusNotFound},
		{playerCase.handler, playerCase.versioned("admin/admin.css"), http.StatusNotFound},
		{playerCase.handler, playerCase.versioned("player.html"), http.StatusNotFound},
		{playerCase.handler, "/player-assets/" + staleVersion + "/admin/js/main.js", http.StatusNotFound},
		{playerCase.handler, "/player-assets/admin/js/main.js", http.StatusNotFound},
		{playerCase.handler, "/player-assets/player.html", http.StatusNotFound},
		{adminCase.handler, adminCase.versioned("admin/js/main.js"), http.StatusOK},
		{adminCase.handler, adminCase.versioned("shared/lang.mjs"), http.StatusOK},
		{adminCase.handler, adminCase.versioned(strings.TrimPrefix(vendorScript, "/player-assets/")), http.StatusOK},
		{playerCase.handler, playerCase.versioned("player/page.js"), http.StatusOK},
		{playerCase.handler, playerCase.versioned("shared/lang.mjs"), http.StatusOK},
		{playerCase.handler, vendorScript, http.StatusOK},
	} {
		if rec := do(tc.h, http.MethodGet, tc.path); rec.Code != tc.want {
			t.Errorf("%s: status = %d, want %d", tc.path, rec.Code, tc.want)
		}
	}
}

// The login page links /admin/admin.css, with no version.
func TestAdminStylesheetByPlainURL(t *testing.T) {
	rec := do(AdminHandler(), http.MethodGet, "/admin/admin.css")
	if rec.Code != http.StatusOK || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/css") || rec.Body.Len() == 0 {
		t.Fatalf("status = %d, Content-Type = %q, %d bytes", rec.Code, rec.Header().Get("Content-Type"), rec.Body.Len())
	}
	if rec.Header().Get("Cache-Control") != "no-cache" {
		t.Errorf("Cache-Control = %q", rec.Header().Get("Cache-Control"))
	}
}

// A conditional request for a file by its plain URL gets 304 too.
func TestFileValidatorGives304(t *testing.T) {
	first := do(AdminHandler(), http.MethodGet, "/admin/js/main.js")
	rec := do(AdminHandler(), http.MethodGet, "/admin/js/main.js", "If-None-Match", first.Header().Get("ETag"))
	if rec.Code != http.StatusNotModified || rec.Body.Len() != 0 {
		t.Fatalf("status = %d, %d bytes", rec.Code, rec.Body.Len())
	}
}

func TestPagePreloadsEveryOwnModule(t *testing.T) {
	for _, c := range siteCases() {
		t.Run(c.name, func(t *testing.T) {
			page := pageBody(t, c)
			var want []string
			for _, name := range ownScripts(t, c) {
				want = append(want, c.versioned(name))
			}
			got := preloads(page)
			if !equal(sorted(got), sorted(want)) {
				t.Fatalf("preloads\n got %v\nwant %v", sorted(got), sorted(want))
			}
			if len(want) == 0 {
				t.Fatal("no modules")
			}
			seen := map[string]bool{}
			for _, u := range got {
				if seen[u] {
					t.Errorf("%s preloaded twice", u)
				}
				seen[u] = true
				rec := do(c.handler, http.MethodGet, u)
				if rec.Code != http.StatusOK || !isJS(rec.Header().Get("Content-Type")) {
					t.Errorf("%s: status = %d, Content-Type = %q", u, rec.Code, rec.Header().Get("Content-Type"))
				}
			}
			head, _, _ := strings.Cut(page, "</head>")
			if n := strings.Count(head, `rel="modulepreload"`); n != len(want) {
				t.Errorf("%d preload links before </head>, want %d", n, len(want))
			}
		})
	}
}

var (
	importFrom   = regexp.MustCompile(`\bfrom\s*'(\.{1,2}/[^']+)'`)
	importBare   = regexp.MustCompile(`\bimport\s*'(\.{1,2}/[^']+)'`)
	importDyn    = regexp.MustCompile(`\bimport\(\s*'(\.{1,2}/[^']+)'`)
	moduleScript = regexp.MustCompile(`<script type="module" src="([^"]*)"`)
)

// Every relative import is followed from the page's module scripts, resolved
// against the importing module's URL as a browser does: each must reach a file
// the site serves at a versioned URL, and what is reached is what is preloaded.
func TestPreloadedModulesAreTheOnesThePageLoads(t *testing.T) {
	for _, c := range siteCases() {
		t.Run(c.name, func(t *testing.T) {
			page := pageBody(t, c)
			prefix := c.versioned("")
			reached := map[string]bool{}
			var visit func(u *url.URL, from string)
			visit = func(u *url.URL, from string) {
				if reached[u.Path] {
					return
				}
				reached[u.Path] = true
				if !strings.HasPrefix(u.Path, prefix) {
					t.Errorf("%s loads %s, which is not below %s", from, u.Path, prefix)
					return
				}
				rec := do(c.handler, http.MethodGet, u.Path)
				if rec.Code != http.StatusOK || !isJS(rec.Header().Get("Content-Type")) {
					t.Errorf("%s loads %s: status = %d, Content-Type = %q", from, u.Path, rec.Code, rec.Header().Get("Content-Type"))
					return
				}
				for _, re := range []*regexp.Regexp{importFrom, importBare, importDyn} {
					for _, m := range re.FindAllStringSubmatch(rec.Body.String(), -1) {
						ref, err := url.Parse(m[1])
						if err != nil {
							t.Fatal(err)
						}
						visit(u.ResolveReference(ref), u.Path)
					}
				}
			}
			entries := moduleScript.FindAllStringSubmatch(page, -1)
			if len(entries) == 0 {
				t.Fatal("page has no module script")
			}
			for _, m := range entries {
				u, err := url.Parse(m[1])
				if err != nil {
					t.Fatal(err)
				}
				visit(u, c.pageName)
			}
			var loaded []string
			for u := range reached {
				loaded = append(loaded, u)
			}
			if preloaded := preloads(page); !equal(sorted(loaded), sorted(preloaded)) {
				t.Fatalf("loaded by the page: %v\npreloaded: %v", sorted(loaded), sorted(preloaded))
			}
		})
	}
}

func TestBothSitesServeTheSharedModules(t *testing.T) {
	for _, c := range siteCases() {
		for name, export := range map[string]string{
			"shared/lang.mjs": "export function pickLanguage",
			"shared/i18n.mjs": "export function createI18n",
		} {
			t.Run(c.name+"/"+name, func(t *testing.T) {
				cur := do(c.handler, http.MethodGet, c.versioned(name))
				if cur.Code != http.StatusOK || !isJS(cur.Header().Get("Content-Type")) || !strings.Contains(cur.Body.String(), export) {
					t.Fatalf("status = %d, Content-Type = %q", cur.Code, cur.Header().Get("Content-Type"))
				}
				if cc := cur.Header().Get("Cache-Control"); cc != c.immutable {
					t.Errorf("Cache-Control = %q, want %q", cc, c.immutable)
				}
				stale := do(c.handler, http.MethodGet, c.mount+"/"+staleVersion+"/"+name)
				if stale.Code != http.StatusOK || stale.Header().Get("Cache-Control") != "no-cache" {
					t.Errorf("stale: status = %d, Cache-Control = %q", stale.Code, stale.Header().Get("Cache-Control"))
				}
				if !strings.Contains(pageBody(t, c), `<link rel="modulepreload" href="`+c.versioned(name)+`">`) {
					t.Error("the page does not preload it")
				}
			})
		}
	}
}

func TestSharedFilesCountInBothVersions(t *testing.T) {
	// The versions of two sites over one tree, and the first one's page.
	build := func(change string) (a, b, page string) {
		bodies := map[string][]byte{
			"a/index.html": []byte("<html><head></head></html>"),
			"a/x.js":       []byte("a"),
			"b/index.html": []byte("<html><head></head></html>"),
			"b/y.js":       []byte("b"),
			"shared/s.mjs": []byte("s"),
		}
		if change != "" {
			bodies[change] = append(bodies[change], " changed"...)
		}
		names := []string{"a/index.html", "a/x.js", "b/index.html", "b/y.js", "shared/s.mjs"}
		one := &site{mount: "/a", root: "a/", bundle: "a/", page: "a/index.html"}
		two := &site{mount: "/b", root: "b/", bundle: "b/", page: "b/index.html"}
		page = string(one.pointAtVersion(names, bodies))
		two.pointAtVersion(names, bodies)
		return one.version, two.version, page
	}
	a, b, page := build("")
	if want := `<link rel="modulepreload" href="/a/~` + a + `/shared/s.mjs">`; !strings.Contains(page, want) {
		t.Errorf("page lacks %s\n%s", want, page)
	}
	for _, tc := range []struct {
		change     string
		aNew, bNew bool
	}{
		{"shared/s.mjs", true, true},
		{"a/x.js", true, false},
		{"b/y.js", false, true},
	} {
		gotA, gotB, _ := build(tc.change)
		if (gotA != a) != tc.aNew || (gotB != b) != tc.bNew {
			t.Errorf("%s changed: first site's version changed = %t, second's = %t", tc.change, gotA != a, gotB != b)
		}
	}
}

func TestVersionsOfTheTwoPages(t *testing.T) {
	hex12 := regexp.MustCompile(`^[0-9a-f]{12}$`)
	if !hex12.MatchString(admin.version) || !hex12.MatchString(player.version) {
		t.Fatalf("versions = %q, %q", admin.version, player.version)
	}
	if admin.version == player.version {
		t.Fatal("both pages have the same version")
	}
}

func TestVersionFollowsOnlyTheOwnFiles(t *testing.T) {
	bodies := func() map[string][]byte {
		return map[string][]byte{
			"m/index.html": []byte("<html><head></head><body>one</body></html>"),
			"m/js/a.js":    []byte("a"),
			"m/js/b.mjs":   []byte("b"),
			"m/x.css":      []byte("x"),
			"n/index.html": []byte("<html><head></head></html>"),
			"n/js/c.js":    []byte("c"),
		}
	}
	version := func(b map[string][]byte) string {
		names := make([]string, 0, len(b))
		for n := range b {
			names = append(names, n)
		}
		sort.Strings(names)
		s := &site{mount: "/m", root: "m/", bundle: "m/", page: "m/index.html"}
		s.pointAtVersion(names, b)
		return s.version
	}
	base := version(bodies())
	if !regexp.MustCompile(`^[0-9a-f]{12}$`).MatchString(base) {
		t.Fatalf("version = %q", base)
	}
	if version(bodies()) != base {
		t.Error("version is not stable")
	}
	changed := func(mutate func(map[string][]byte)) string {
		b := bodies()
		mutate(b)
		return version(b)
	}
	if v := changed(func(b map[string][]byte) { b["m/js/a.js"] = []byte("a changed") }); v == base {
		t.Error("version did not change with a js file")
	}
	if v := changed(func(b map[string][]byte) { b["m/x.css"] = []byte("y") }); v == base {
		t.Error("version did not change with the stylesheet")
	}
	if v := changed(func(b map[string][]byte) { b["m/js/new.js"] = []byte("a") }); v == base {
		t.Error("version did not change with an added file")
	}
	if v := changed(func(b map[string][]byte) { b["m/js/z.js"] = b["m/js/a.js"]; delete(b, "m/js/a.js") }); v == base {
		t.Error("version did not change when a file was renamed")
	}
	if v := changed(func(b map[string][]byte) { b["m/js/c.mjs"] = b["m/js/b.mjs"]; delete(b, "m/js/b.mjs") }); v == base {
		t.Error("version did not change when the last file was renamed")
	}
	if v := changed(func(b map[string][]byte) { b["n/js/c.js"] = []byte("other page") }); v != base {
		t.Error("version changed with the other page's file")
	}
	if v := changed(func(b map[string][]byte) { b["m/index.html"] = []byte("<head></head>another page") }); v != base {
		t.Error("version changed with the page's own HTML")
	}
}

func TestPointAtVersionRewritesOnlyOwnFiles(t *testing.T) {
	const page = `<html><head>
<link rel="stylesheet" href="/m/js/a.css">
<script src="/m/js/a.js"></script>
<script src="/m/js/missing.js"></script>
<script src="/m/other.js"></script>
<script src="/m/vendor/v.js"></script>
<script src="/n/js/c.js"></script>
<script src="https://cdn.example/m/js/a.js"></script>
<a href="/m/index.html">self</a>
</head><body></body></html>`
	bodies := map[string][]byte{
		"m/index.html":  []byte(page),
		"m/js/a.js":     []byte("a"),
		"m/js/a.css":    []byte("c"),
		"m/other.js":    []byte("o"),
		"m/vendor/v.js": []byte("v"),
		"n/js/c.js":     []byte("n"),
	}
	names := []string{"m/index.html", "m/js/a.css", "m/js/a.js", "m/other.js", "m/vendor/v.js", "n/js/c.js"}
	s := &site{mount: "/m", root: "m/", bundle: "m/js/", page: "m/index.html"}
	out := string(s.pointAtVersion(names, bodies))
	pre := "/m/~" + s.version + "/"
	for _, want := range []string{
		`<link rel="stylesheet" href="` + pre + `m/js/a.css">`,
		`<script src="` + pre + `m/js/a.js"></script>`,
		`<script src="/m/js/missing.js"></script>`,
		`<script src="/m/other.js"></script>`,
		`<script src="/m/vendor/v.js"></script>`,
		`<script src="/n/js/c.js"></script>`,
		`<script src="https://cdn.example/m/js/a.js"></script>`,
		`<a href="/m/index.html">self</a>`,
		`<link rel="modulepreload" href="` + pre + `m/js/a.js">` + "\n</head>",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %s\n%s", want, out)
		}
	}
	if n := strings.Count(out, "modulepreload"); n != 1 {
		t.Errorf("%d preload links, want 1 (only a.js is an own module)", n)
	}
	if strings.Contains(out, pre+"m/js/missing") || strings.Contains(out, pre+"m/other") || strings.Contains(out, pre+"m/vendor") || strings.Contains(out, pre+"m/index") || strings.Contains(out, pre+"n/") {
		t.Errorf("a file that is not an own file was rewritten\n%s", out)
	}
}

// markPath is the mark on a grid of 24: a square with corners of radius 6, a
// slot of height 3 from the right edge below the top 6 and one from the left
// edge above the bottom 6.
const markPath = "M6 0h12a6 6 0 0 1 6 6v12a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6V6a6 6 0 0 1 6-6zM24 6H7.5a1.5 1.5 0 0 0 0 3H24zM0 15h16.5a1.5 1.5 0 0 1 0 3H0z"

var (
	iconLink  = regexp.MustCompile(`<link rel="icon"[^>]*>`)
	iconPNG   = regexp.MustCompile(`^<link rel="icon" type="image/png" sizes="32x32" href="data:image/png;base64,([^"]+)">$`)
	iconSVG   = regexp.MustCompile(`^<link rel="icon" type="image/svg\+xml" href="data:image/svg\+xml,([^"]+)">$`)
	iconPath  = regexp.MustCompile(`<path fill-rule='evenodd' d='([^']+)'/>`)
	brandMark = regexp.MustCompile(`<span class="brand-mark" aria-hidden="true">\s*<svg width="28" height="28" viewBox="0 0 24 24"><path fill="currentColor" fill-rule="evenodd" d="([^"]+)"/></svg>`)
)

// The head of the admin page and of the player holds the same two icon
// links: a PNG of 32 by 32 pixels, then an SVG. The PNG is opaque in the
// accent colour at a point of each bar and of each side of the mark, and
// transparent at a point of each slot and at two corners. The SVG's path and
// the one the admin page draws in its top bar are markPath.
func TestPagesDeclareTheMarkAsTheirIcon(t *testing.T) {
	var links []string
	for _, c := range siteCases() {
		head, _, found := strings.Cut(pageBody(t, c), "</head>")
		got := iconLink.FindAllString(head, -1)
		if !found || len(got) != 2 {
			t.Fatalf("%s: the page's head holds %d icon links, want 2", c.name, len(got))
		}
		if links == nil {
			links = got
		} else if got[0] != links[0] || got[1] != links[1] {
			t.Errorf("%s: the icon links differ from the admin page's", c.name)
		}
	}

	m := iconPNG.FindStringSubmatch(links[0])
	if m == nil {
		t.Fatalf("the first icon link is not the PNG: %s", links[0])
	}
	raw, err := base64.StdEncoding.DecodeString(m[1])
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	if b := img.Bounds(); b.Dx() != 32 || b.Dy() != 32 {
		t.Fatalf("the PNG is %d by %d", b.Dx(), b.Dy())
	}
	accent := color.NRGBA{R: 0x38, G: 0xbd, B: 0xf8, A: 0xff}
	for _, p := range []image.Point{{16, 4}, {4, 10}, {16, 16}, {28, 22}, {16, 28}} {
		if got := color.NRGBAModel.Convert(img.At(p.X, p.Y)); got != accent {
			t.Errorf("PNG at %v = %v, want the accent colour", p, got)
		}
	}
	for _, p := range []image.Point{{24, 10}, {8, 22}, {0, 0}, {31, 31}} {
		if _, _, _, a := img.At(p.X, p.Y).RGBA(); a != 0 {
			t.Errorf("PNG at %v has alpha %d, want 0", p, a)
		}
	}

	m = iconSVG.FindStringSubmatch(links[1])
	if m == nil {
		t.Fatalf("the second icon link is not the SVG: %s", links[1])
	}
	svg, err := url.PathUnescape(m[1])
	if err != nil {
		t.Fatal(err)
	}
	inIcon := iconPath.FindStringSubmatch(svg)
	inBar := brandMark.FindStringSubmatch(pageBody(t, siteCases()[0]))
	if inIcon == nil || inBar == nil || inIcon[1] != markPath || inBar[1] != markPath {
		t.Errorf("the icon's path or the top bar's is not markPath:\n%v\n%v", inIcon, inBar)
	}
}

func TestPathsThatNameNoFileAreNotFound(t *testing.T) {
	for _, tc := range []struct {
		h    http.Handler
		path string
	}{
		{AdminHandler(), "/admin/js/"},
		{AdminHandler(), "/admin/nope.js"},
		{AdminHandler(), "/admin/~" + admin.version + "/"},
		{AdminHandler(), "/admin/~" + admin.version + "/nope.js"},
		{AdminHandler(), "/admin/" + staleVersion + "/nope.js"},
		{AdminHandler(), "/admin/~" + admin.version + "/admin/js/"},
		{PlayerAssetsHandler(), "/player-assets/"},
		{PlayerAssetsHandler(), "/player-assets"},
		{PlayerAssetsHandler(), "/player-assets/~" + player.version + "/"},
		{PlayerAssetsHandler(), "/player-assets/~" + player.version + "/player/nope.mjs"},
		{PlayerAssetsHandler(), "/player-assets/player/"},
		{PlayerAssetsHandler(), "/player-assets/nope.js"},
	} {
		if rec := do(tc.h, http.MethodGet, tc.path); rec.Code != http.StatusNotFound {
			t.Errorf("%s: status = %d, want 404", tc.path, rec.Code)
		}
	}
}

func TestRangeAndHeadStillWork(t *testing.T) {
	for _, c := range siteCases() {
		u := c.versioned("admin/js/main.js")
		if c.name == "player" {
			u = c.versioned("player/page.js")
		}
		t.Run(c.name, func(t *testing.T) {
			full := do(c.handler, http.MethodGet, u)
			if full.Code != http.StatusOK || full.Body.Len() < 10 {
				t.Fatalf("full: status = %d", full.Code)
			}
			part := do(c.handler, http.MethodGet, u, "Range", "bytes=0-9")
			if part.Code != http.StatusPartialContent || part.Body.Len() != 10 || !bytes.Equal(part.Body.Bytes(), full.Body.Bytes()[:10]) {
				t.Errorf("range: status = %d, %d bytes", part.Code, part.Body.Len())
			}
			head := do(c.handler, http.MethodHead, u)
			if head.Code != http.StatusOK || head.Body.Len() != 0 {
				t.Errorf("head: status = %d, %d bytes of body", head.Code, head.Body.Len())
			}
			if head.Header().Get("ETag") != full.Header().Get("ETag") || head.Header().Get("Cache-Control") != c.immutable {
				t.Errorf("head headers: ETag %q, Cache-Control %q", head.Header().Get("ETag"), head.Header().Get("Cache-Control"))
			}
			if head.Header().Get("Content-Length") == "" {
				t.Error("head has no Content-Length")
			}
		})
	}
}
