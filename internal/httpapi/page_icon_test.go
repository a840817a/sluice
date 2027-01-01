package httpapi

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"testing"
)

// markPath is the mark on a grid of 24, as the admin page and the player
// carry it: internal/web's test of their icon holds the same constant.
const markPath = "M6 0h12a6 6 0 0 1 6 6v12a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6V6a6 6 0 0 1 6-6zM24 6H7.5a1.5 1.5 0 0 0 0 3H24zM0 15h16.5a1.5 1.5 0 0 1 0 3H0z"

var (
	iconLink      = regexp.MustCompile(`<link rel="icon"[^>]*>`)
	iconPNG       = regexp.MustCompile(`^<link rel="icon" type="image/png" sizes="32x32" href="data:image/png;base64,([^"]+)">$`)
	iconSVG       = regexp.MustCompile(`^<link rel="icon" type="image/svg\+xml" href="data:image/svg\+xml,([^"]+)">$`)
	iconPath      = regexp.MustCompile(`<path fill-rule='evenodd' d='([^']+)'/>`)
	loginMarkPath = regexp.MustCompile(`<span class="brand-mark" aria-hidden="true">\s*<svg width="28" height="28" viewBox="0 0 24 24"><path fill="currentColor" fill-rule="evenodd" d="([^"]+)"/></svg>`)
)

// pageIcons returns a page's body and the icon links in its head.
func pageIcons(t *testing.T, f *fixture, path string) (string, []string) {
	t.Helper()
	w := f.do(httptest.NewRequest(http.MethodGet, path, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("%s: status = %d", path, w.Code)
	}
	body := w.Body.String()
	head, _, found := strings.Cut(body, "</head>")
	if !found {
		t.Fatalf("%s: the page has no head", path)
	}
	return body, iconLink.FindAllString(head, -1)
}

// The login form's head holds two icon links: a PNG of 32 by 32 pixels that
// is opaque in the accent colour at a point of each bar and of each side of
// the mark and transparent at a point of each slot and at two corners, then
// an SVG. The SVG's path and the one the form draws are markPath.
func TestLoginPageDeclaresTheMarkAsItsIcon(t *testing.T) {
	login, links := pageIcons(t, newFixture(t), "/admin/login")
	if len(links) != 2 {
		t.Fatalf("the login form's head holds %d icon links, want 2", len(links))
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
	inForm := loginMarkPath.FindStringSubmatch(login)
	if inIcon == nil || inForm == nil || inIcon[1] != markPath || inForm[1] != markPath {
		t.Errorf("the icon's path or the form's is not markPath:\n%v\n%v", inIcon, inForm)
	}
}

// The landing page's head holds one icon link, the empty one.
func TestLandingPageDeclaresAnEmptyIcon(t *testing.T) {
	_, links := pageIcons(t, newFixture(t), "/")
	if len(links) != 1 || links[0] != `<link rel="icon" href="data:,">` {
		t.Errorf("the landing page's icon links = %v, want the empty one alone", links)
	}
}
