// Package web embeds the admin UI static files into the binary.
//
// It deliberately imports nothing from internal/: the handlers below are
// returned to the caller, which passes them to httpapi.NewRouter. Registering
// them by reaching into the router package would invert the dependency and turn
// the wiring order into a convention nothing enforces.
package web

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"io/fs"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"
)

//go:embed static
var staticFiles embed.FS

// A site is one page with the files it loads, served under one URL prefix.
// Its own files are those of its bundle and of shared/, which both sites load;
// its version covers both.
//
// The page is fetched again on every visit, which costs one small request,
// and names its own files by versioned URLs only, which carry the version of
// their content: /admin/~<version>/admin/js/main.js. A browser keeps those for
// good and asks for nothing on the next visit; after an upgrade the page names
// other URLs. Below the version comes the file's path below static/, for every
// site, so that the relative imports between files resolve to the same files
// in a browser as they do on disk. A vendor file carries its version in its
// name and needs no prefix.
type site struct {
	mount   string // the URL prefix, "/admin"
	root    string // what an unversioned path is relative to below static/, "admin/"
	bundle  string // the directory that, with shared/, holds its own files, "admin/"
	page    string // the HTML that loads them, "admin/index.html"
	public  bool   // whether a shared cache may keep the files
	version string // of the content of its own files
}

type file struct {
	body []byte
	etag string
}

// The embedded tree as it is served, and the two pages in it.
var (
	files  = map[string]file{}
	admin  = &site{mount: "/admin", root: "admin/", bundle: "admin/", page: "admin/index.html"}
	player = &site{mount: "/player-assets", root: "", bundle: "player/", page: "player.html", public: true}
)

const (
	vendorDir = "vendor/"
	// sharedDir holds the modules both pages load.
	sharedDir = "shared/"
	// revalidate has a browser ask on every use whether its copy is current.
	revalidate = "no-cache"
	forGood    = "max-age=31536000, immutable"
)

func init() {
	bodies := map[string][]byte{}
	err := fs.WalkDir(staticFiles, "static", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		body, err := staticFiles.ReadFile(path)
		bodies[strings.TrimPrefix(path, "static/")] = body
		return err
	})
	if err != nil {
		panic("web: reading the embedded files failed: " + err.Error())
	}
	names := make([]string, 0, len(bodies))
	for name := range bodies {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, s := range []*site{admin, player} {
		bodies[s.page] = s.pointAtVersion(names, bodies)
	}
	for name, body := range bodies {
		sum := sha256.Sum256(body)
		files[name] = file{body: body, etag: `"` + hex.EncodeToString(sum[:16]) + `"`}
	}
}

// own reports whether name is one of the files the site's page loads by a
// versioned URL: a file of its bundle or of shared/, the page itself aside.
func (s *site) own(name string) bool {
	return (strings.HasPrefix(name, s.bundle) || strings.HasPrefix(name, sharedDir)) && name != s.page
}

// serves reports whether the site's mount answers for name: a file of its
// bundle, of shared/ or of vendor/.
func (s *site) serves(name string) bool {
	return strings.HasPrefix(name, s.bundle) || strings.HasPrefix(name, sharedDir) || strings.HasPrefix(name, vendorDir)
}

// url is the versioned URL of one of the site's own files: the version,
// then the file's path below static/.
func (s *site) url(name string) string {
	return s.mount + "/~" + s.version + "/" + name
}

var reference = regexp.MustCompile(`\b(src|href)="([^"]*)"`)

// pointAtVersion works out the version of the site's own files and returns
// its page with every reference to one of them made a versioned URL, and
// with a preload hint for each of its modules: the browser then fetches them
// at once instead of finding each only when the one importing it has come.
func (s *site) pointAtVersion(names []string, bodies map[string][]byte) []byte {
	sum := sha256.New()
	var preload strings.Builder
	for _, name := range names {
		if s.own(name) {
			sum.Write([]byte(name + "\x00"))
			sum.Write(bodies[name])
		}
	}
	s.version = hex.EncodeToString(sum.Sum(nil)[:6])
	for _, name := range names {
		if s.own(name) && (strings.HasSuffix(name, ".js") || strings.HasSuffix(name, ".mjs")) {
			preload.WriteString(`<link rel="modulepreload" href="` + s.url(name) + `">` + "\n")
		}
	}
	page := reference.ReplaceAllStringFunc(string(bodies[s.page]), func(match string) string {
		m := reference.FindStringSubmatch(match)
		name, below := strings.CutPrefix(m[2], s.mount+"/")
		name = s.root + name
		if _, embedded := bodies[name]; !below || !embedded || !s.own(name) {
			return match
		}
		return m[1] + `="` + s.url(name) + `"`
	})
	return []byte(strings.Replace(page, "</head>", preload.String()+"</head>", 1))
}

// serve answers a request for what is at path below the site's mount. After a
// version, path is relative to static/; without one, to the site's root. A
// name the mount does not answer for (serves) is not found.
func (s *site) serve(w http.ResponseWriter, r *http.Request, path string) {
	path = strings.TrimPrefix(path, "/")
	name, current := s.root+path, false
	// A version in the URL is only a name: an older page still gets the
	// file, and is told to ask again next time.
	if version, rest, ok := strings.Cut(path, "/"); ok && strings.HasPrefix(version, "~") {
		name, current = rest, version == "~"+s.version
	}
	if !s.serves(name) {
		http.NotFound(w, r)
		return
	}
	serveFile(w, r, name, s.public, current && s.own(name))
}

func serveFile(w http.ResponseWriter, r *http.Request, name string, public, versioned bool) {
	f, ok := files[name]
	if !ok {
		http.NotFound(w, r)
		return
	}
	cache := revalidate
	if versioned || strings.HasPrefix(name, vendorDir) {
		cache = forGood
		if public {
			cache = "public, " + cache
		}
	}
	w.Header().Set("Cache-Control", cache)
	w.Header().Set("ETag", f.etag)
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(f.body))
}

// AdminHandler serves the admin SPA.
//
// Requests keep their /admin/ prefix so that /admin/ resolves to
// static/admin/index.html inside the embedded FS. An unversioned asset path is
// resolved the same way: the login page links /admin/admin.css. The admin page
// itself names its files by versioned URLs only.
func AdminHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, admin.mount)
		if path == "/" {
			serveFile(w, r, admin.page, admin.public, false)
			return
		}
		admin.serve(w, r, path)
	})
}

// PlayerHandler serves the public standalone player:
// /player/{channelID} → static/player.html.
// No auth required — the player only accesses public /v1/channels/* endpoints.
func PlayerHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		serveFile(w, r, player.page, player.public, false)
	})
}

// PlayerAssetsHandler serves the player's own assets under /player-assets/*.
func PlayerAssetsHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		player.serve(w, r, strings.TrimPrefix(r.URL.Path, player.mount))
	})
}
