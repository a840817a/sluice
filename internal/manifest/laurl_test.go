package manifest

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/xml"
	"os"
	"regexp"
	"strings"
	"testing"
	"unicode/utf16"

	"github.com/a840817a/sluice/internal/mp4box"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// The LA_URL inside a PlayReady mspr:pro blob is what a player contacts for a
// licence. Rewriting it to point at this gateway is the entire reason the licence
// proxy exists: miss one and that player talks to the licence server
// directly, bypassing the proxy's headers, its credentials and its logging —
// and it works, which is why nothing complains.

// proObject is a PlayReady Object with one record for each of values, the
// first the PlayReady Header and the others of type 3 (an embedded licence
// store), as an mspr:pro element carries it.
func proObject(values ...[]byte) []byte {
	out := []byte{0, 0, 0, 0}
	out = binary.LittleEndian.AppendUint16(out, uint16(len(values)))
	for i, v := range values {
		kind := uint16(1)
		if i > 0 {
			kind = 3
		}
		out = binary.LittleEndian.AppendUint16(out, kind)
		out = binary.LittleEndian.AppendUint16(out, uint16(len(v)))
		out = append(out, v...)
	}
	binary.LittleEndian.PutUint32(out, uint32(len(out)))
	return out
}

// proBlob is the base64 of a PlayReady Object that holds the given header.
func proBlob(xml string) string {
	return base64.StdEncoding.EncodeToString(proObject(utf16LE(xml)))
}

const (
	playReadySystem = "\x9a\x04\xf0\x79\x98\x40\x42\x86\xab\x92\xe6\x5b\xe0\x88\x5f\x95"
	widevineSystem  = "\xed\xef\x8b\xa9\x79\xd6\x4a\xce\xa3\xc8\x27\xdc\xd5\x1d\x21\xed"
)

// psshBox is a pssh box for one DRM system: version 1 with kids, version 0
// without.
func psshBox(system string, kids []string, data []byte) []byte {
	out := []byte("\x00\x00\x00\x00pssh\x00\x00\x00\x00" + system)
	if len(kids) > 0 {
		out[8] = 1
		out = binary.BigEndian.AppendUint32(out, uint32(len(kids)))
		out = append(out, strings.Join(kids, "")...)
	}
	out = binary.BigEndian.AppendUint32(out, uint32(len(data)))
	out = append(out, data...)
	binary.BigEndian.PutUint32(out, uint32(len(out)))
	return out
}

// readPSSH reads a pssh box by the lengths it states, as a player does, and
// returns its DRM system and its data. It fails the test when a length is
// not the one of the bytes that are there.
func readPSSH(t *testing.T, b64 string) (system string, data []byte) {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		t.Fatalf("pssh element is not base64: %v", err)
	}
	if len(raw) < 32 {
		t.Fatalf("pssh element holds %d bytes, too few for a pssh box", len(raw))
	}
	if says := binary.BigEndian.Uint32(raw); int(says) != len(raw) {
		t.Errorf("the pssh box says it is %d bytes and is %d", says, len(raw))
	}
	at := 28
	if raw[8] > 0 {
		at += 4 + 16*int(binary.BigEndian.Uint32(raw[28:]))
	}
	if says := binary.BigEndian.Uint32(raw[at:]); int(says) != len(raw)-at-4 {
		t.Errorf("the pssh box says its data is %d bytes and has %d", says, len(raw)-at-4)
	}
	return string(raw[12:28]), raw[at+4:]
}

// readPro reads a PlayReady Object by the lengths it states, as a player
// does, and returns its PlayReady Header. It fails the test when a length is
// not the one of the bytes that are there.
func readPro(t *testing.T, b64 string) string {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		t.Fatalf("pro element is not base64: %v", err)
	}
	if len(raw) < 10 {
		t.Fatalf("pro element holds %d bytes, too few for a PlayReady Object", len(raw))
	}
	if says := binary.LittleEndian.Uint32(raw); int(says) != len(raw) {
		t.Errorf("the PlayReady Object says it is %d bytes and is %d", says, len(raw))
	}
	if says := binary.LittleEndian.Uint16(raw[8:]); int(says) != len(raw)-10 {
		t.Errorf("the PlayReady Header's record says %d bytes and has %d", says, len(raw)-10)
	}
	units := make([]uint16, 0, len(raw)/2)
	for b := raw[10:]; len(b) >= 2; b = b[2:] {
		units = append(units, binary.LittleEndian.Uint16(b))
	}
	return string(utf16.Decode(units))
}

// laURLsIn reads every pro element and every PlayReady pssh in an MPD — in
// either rendering — and returns the LA_URL each one carries.
func laURLsIn(t *testing.T, doc string) []string {
	t.Helper()
	var out []string
	add := func(pro string) {
		if _, rest, ok := strings.Cut(readPro(t, pro), "<LA_URL>"); ok {
			url, _, _ := strings.Cut(rest, "</LA_URL>")
			out = append(out, url)
		}
	}
	for _, m := range regexp.MustCompile(`(?s)<(?:cenc:)?pssh[^>]*>(.*?)</`).FindAllStringSubmatch(doc, -1) {
		if system, data := readPSSH(t, m[1]); system == playReadySystem {
			add(base64.StdEncoding.EncodeToString(data))
		}
	}
	// <mspr:pro> is the usual origin spelling; <pro ...> covers an origin
	// that binds the namespace as the default on the element itself.
	for _, re := range []*regexp.Regexp{
		regexp.MustCompile(`(?s)<mspr:pro>(.*?)</mspr:pro>`),
		regexp.MustCompile(`(?s)<pro[^>]*>(.*?)</pro>`),
	} {
		for _, m := range re.FindAllStringSubmatch(doc, -1) {
			add(m[1])
		}
	}
	return out
}

const wrmHeader = `<WRMHEADER xmlns="http://schemas.microsoft.com/DRM/2007/03/PlayReadyHeader" version="4.0.0.0">` +
	`<DATA><PROTECTINFO><KEYLEN>16</KEYLEN><ALGID>AESCTR</ALGID></PROTECTINFO>` +
	`<KID>q4fbGkJ1EeqlAAAAAAAAAA==</KID>` +
	`<LA_URL>https://upstream.example/license</LA_URL>` +
	`<CHECKSUM>abcdefgh</CHECKSUM></DATA></WRMHEADER>`

// The end that matters: no player is ever handed the licence server's
// address. This asserts the result in the output rather than the rewrite that
// produces it.
func TestGeneratedManifestNeverPointsAtTheLicenceServer(t *testing.T) {
	data, err := os.ReadFile("../../testdata/manifest.mpd")
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	p, err := imdp.Parse(data)
	if err != nil {
		t.Fatalf("parse fixture: %v", err)
	}

	const licenseServer = "https://license-server.example.com/license"
	// Two AdaptationSets, each with the URL in its pssh and its pro element.
	if urls := laURLsIn(t, string(data)); len(urls) != 4 {
		t.Fatalf("the fixture carries %d LA_URLs, want 4 — update this test", len(urls))
	} else {
		for _, u := range urls {
			if u != licenseServer {
				t.Fatalf("fixture LA_URL = %q, want %q — update this test", u, licenseServer)
			}
		}
	}

	const gateway = "https://gw.example.com/v1/channels/ch1/license"
	out, err := Generate(p, publishRepresentations(t, p), GeneratorConfig{
		Mode:           OutputMode(p.Type, false, false),
		GatewayBaseURL: "https://gw.example.com",
		ChannelID:      "ch1",
		LicenseURL:     gateway,
	})
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}

	urls := laURLsIn(t, string(out))
	if len(urls) != 4 {
		t.Fatalf("the generated manifest carries %d LA_URLs, want the source's 4", len(urls))
	}
	for _, u := range urls {
		if u == licenseServer {
			t.Error("a player following this manifest would contact the licence " +
				"server directly, bypassing the gateway's proxy")
		}
		if u != gateway {
			t.Errorf("LA_URL = %q, want the gateway's proxy %q", u, gateway)
		}
	}
}

// The same assertion for a minimal origin that writes the namespace-prefixed
// spelling. The parser keeps ContentProtection elements as source bytes, so
// <mspr:pro> reaches the rewrite spelled exactly so, and the rewrite has to
// find the element by namespace rather than by its literal name.
func TestGeneratedManifestRewritesTheNamespacePrefixedSpelling(t *testing.T) {
	raw := `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:mspr="urn:microsoft:playready"
     type="static" mediaPresentationDuration="PT12S" minBufferTime="PT2S"
     profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">
  <Period id="p0" duration="PT12S">
    <AdaptationSet id="1" mimeType="video/mp4" contentType="video">
      <ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95" value="MSPR 2.0">
        <mspr:pro>` + proBlob(wrmHeader) + `</mspr:pro>
      </ContentProtection>
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1"
                       initialization="init.mp4" media="v0_$Number%09d$.m4s"/>
      <Representation id="v0" bandwidth="800000" codecs="avc1.64001f" width="640" height="360"/>
    </AdaptationSet>
  </Period>
</MPD>`

	p, err := imdp.Parse([]byte(raw))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}

	const gateway = "https://gw.example.com/v1/channels/ch1/license"
	out, err := Generate(p, publishRepresentations(t, p), GeneratorConfig{
		Mode:           OutputMode(p.Type, false, false),
		GatewayBaseURL: "https://gw.example.com",
		ChannelID:      "ch1",
		LicenseURL:     gateway,
	})
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}

	urls := laURLsIn(t, string(out))
	if len(urls) == 0 {
		t.Fatalf("no LA_URL survived into the output at all:\n%s", out)
	}
	for _, u := range urls {
		if u != gateway {
			t.Errorf("LA_URL = %q, want the gateway's proxy %q — an <mspr:pro> origin "+
				"is still pointing players at its own licence server", u, gateway)
		}
	}
}

// The URL changes the length of its record and of the object, and nothing
// else: every other byte of the object, records of other types included, is
// the origin's.
func TestRewriteLAURLKeepsThePlayReadyObjectWellFormed(t *testing.T) {
	const origin = "https://upstream.example/license"
	// No text at all: odd in length, with half a surrogate pair, an LA_URL of
	// its own, and bytes that are not UTF-16.
	store := append(utf16LE("<LA_URL>not a header</LA_URL>"), 0x00, 0xD8, 0xFF)
	const supplementary = "\U0001F511"
	header := strings.Replace(wrmHeader, "abcdefgh", supplementary, 1)

	for _, url := range []string{
		"http://gw/l",
		"https://gw.example.com/v1/channels/" + strings.Repeat("c", 64) + "/license/playready",
		origin,
	} {
		got, err := RewriteLAURL(base64.StdEncoding.EncodeToString(proObject(utf16LE(header), store)), url)
		if err != nil {
			t.Fatalf("RewriteLAURL(%q): %v", url, err)
		}
		want := proObject(utf16LE(strings.Replace(header, origin, url, 1)), store)
		if got != base64.StdEncoding.EncodeToString(want) {
			t.Errorf("RewriteLAURL(%q) = %s\nwant %s", url, got, base64.StdEncoding.EncodeToString(want))
		}
	}
}

// A URL with characters that XML reserves is written escaped: the header
// still parses, and its LA_URL reads as the URL that was given.
func TestRewriteLAURLEscapesTheURL(t *testing.T) {
	const origin = "https://upstream.example/license"
	const url = `https://gw.example.com/l?a=1&b=<2>&c="3"`
	const escaped = `https://gw.example.com/l?a=1&amp;b=&lt;2&gt;&amp;c=&#34;3&#34;`
	got, err := RewriteLAURL(base64.StdEncoding.EncodeToString(proObject(utf16LE(wrmHeader))), url)
	if err != nil {
		t.Fatalf("RewriteLAURL: %v", err)
	}
	want := proObject(utf16LE(strings.Replace(wrmHeader, origin, escaped, 1)))
	if got != base64.StdEncoding.EncodeToString(want) {
		t.Errorf("RewriteLAURL = %s\nwant %s", got, base64.StdEncoding.EncodeToString(want))
	}
	raw, err := base64.StdEncoding.DecodeString(got)
	if err != nil {
		t.Fatal(err)
	}
	units := make([]uint16, 0, len(raw)/2)
	for b := raw[10:]; len(b) >= 2; b = b[2:] {
		units = append(units, binary.LittleEndian.Uint16(b))
	}
	var header struct {
		LAURL string `xml:"DATA>LA_URL"`
	}
	if err := xml.Unmarshal([]byte(string(utf16.Decode(units))), &header); err != nil {
		t.Fatalf("the rewritten header does not parse: %v", err)
	}
	if header.LAURL != url {
		t.Errorf("LA_URL reads as %q, want %q", header.LAURL, url)
	}
}

// What cannot be read as a PlayReady Object still must not name the licence
// server, and its bytes stay otherwise untouched: there is no length in it
// that could be trusted.
func TestRewriteLAURLOfDataThatIsNoPlayReadyObject(t *testing.T) {
	const origin, gateway = "https://upstream.example/license", "https://gw.example.com/license/playready"
	bare := utf16LE(wrmHeader)
	damaged := func(change func(o []byte) []byte) []byte { return change(proObject(bare)) }
	for name, in := range map[string][]byte{
		"a PlayReady Header alone": bare,
		"a wrong object length":    damaged(func(o []byte) []byte { o[0]++; return o }),
		"a record past the end":    damaged(func(o []byte) []byte { o[8]++; return o }),
		"a record missing":         damaged(func(o []byte) []byte { o[4]++; return o }),
		"bytes after the records":  damaged(func(o []byte) []byte { o[4]--; return o }),
		"half a record header": damaged(func(o []byte) []byte {
			o[4]++
			o = append(o, 3, 0, 0)
			binary.LittleEndian.PutUint32(o, uint32(len(o)))
			return o
		}),
	} {
		got, err := RewriteLAURL(base64.StdEncoding.EncodeToString(in), gateway)
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		want := bytes.Replace(in, utf16LE(origin), utf16LE(gateway), 1)
		if got != base64.StdEncoding.EncodeToString(want) {
			t.Errorf("%s: got %s\nwant %s", name, got, base64.StdEncoding.EncodeToString(want))
		}
	}
}

// Without an LA_URL there is nothing to rewrite, and the bytes are the
// origin's; a record the 16-bit length cannot state is an error, not an
// object with a wrong length.
func TestRewriteLAURLLeavesOrRefuses(t *testing.T) {
	for name, in := range map[string][]byte{
		"no LA_URL":          proObject(utf16LE(`<WRMHEADER><DATA></DATA></WRMHEADER>`)),
		"an unclosed LA_URL": proObject(utf16LE(`<WRMHEADER><LA_URL>https://x`)),
		"no records":         proObject(),
		"too short":          {1, 2, 3},
	} {
		b64 := base64.StdEncoding.EncodeToString(in)
		if got, err := RewriteLAURL(b64, "https://gw.example.com/license"); err != nil || got != b64 {
			t.Errorf("%s: got %q, %v; want the input back", name, got, err)
		}
	}
	// The longest record the length field can state, then one character more.
	fits := strings.Repeat("u", 0xFFFE/2-len("<LA_URL></LA_URL>"))
	blob := proBlob("<LA_URL>x</LA_URL>")
	if got, err := RewriteLAURL(blob, fits); err != nil || got != proBlob("<LA_URL>"+fits+"</LA_URL>") {
		t.Errorf("a record of 65534 bytes: %d characters, %v; want it rewritten", len(got), err)
	}
	if got, err := RewriteLAURL(blob, fits+"u"); err == nil {
		t.Errorf("a record too long for its length field gave %d characters and no error", len(got))
	}
	if _, err := RewriteLAURL("not base64!", "https://gw.example.com/license"); err == nil {
		t.Error("data that is not base64 gave no error")
	}
}

// rewrittenIn rewrites the licence URLs of one ContentProtection element that
// holds content, and returns the content that comes back.
func rewrittenIn(t *testing.T, content, url string) string {
	t.Helper()
	const open, end = `<ContentProtection xmlns:c="urn:mpeg:cenc:2013" schemeIdUri="urn:x">`, `</ContentProtection>`
	out := rewriteLicenseURLs(open+content+end, url)
	if !strings.HasPrefix(out, open) || !strings.HasSuffix(out, end) {
		t.Fatalf("the ContentProtection element itself changed: %s", out)
	}
	return out[len(open) : len(out)-len(end)]
}

// The URL in a PlayReady pssh box changes the lengths of the box, of its
// data and of the PlayReady Object in it, and nothing else, whichever prefix
// the source gave the element.
func TestLicenseURLInPlayReadyPSSH(t *testing.T) {
	const origin = "https://upstream.example/license"
	b64 := base64.StdEncoding.EncodeToString
	for name, kids := range map[string][]string{
		"version 0": nil,
		"version 1": {"0123456789abcdef", "fedcba9876543210"},
	} {
		for _, url := range []string{"http://gw/l", "https://gw.example.com/v1/channels/ch1/license/playready", origin} {
			box := func(u string) string {
				return b64(psshBox(playReadySystem, kids, proObject(utf16LE(strings.Replace(wrmHeader, origin, u, 1)))))
			}
			for _, tag := range []string{"cenc:pssh", "c:pssh"} {
				in := "<" + tag + ">\n  " + box(origin) + "\n</" + tag + ">"
				want := "<" + tag + ">\n  " + box(url) + "\n</" + tag + ">"
				if got := rewrittenIn(t, in, url); got != want {
					t.Errorf("%s, <%s>, %q: got %s\nwant %s", name, tag, url, got, want)
				}
			}
		}
	}
}

// Base64 may be broken over indented lines, and the element's URL is the
// gateway's all the same.
func TestLicenseURLInBase64OverSeveralLines(t *testing.T) {
	const origin, gateway = "https://upstream.example/license", "https://gw.example.com/license/playready"
	want := proObject(utf16LE(strings.Replace(wrmHeader, origin, gateway, 1)))
	pro := proBlob(wrmHeader)
	pssh := base64.StdEncoding.EncodeToString(psshBox(playReadySystem, nil, proObject(utf16LE(wrmHeader))))
	for in, b64 := range map[string]string{
		"<mspr:pro>" + pro[:76] + "\n    " + pro[76:] + "</mspr:pro>":     base64.StdEncoding.EncodeToString(want),
		"<cenc:pssh>" + pssh[:76] + "\n    " + pssh[76:] + "</cenc:pssh>": base64.StdEncoding.EncodeToString(psshBox(playReadySystem, nil, want)),
	} {
		if got := rewrittenIn(t, in, gateway); !strings.Contains(got, ">"+b64+"<") {
			t.Errorf("got %s\nwant the base64 %s", got, b64)
		}
	}
}

// Another system's pssh, one whose lengths do not add up, and an element of
// another namespace keep the source's bytes.
func TestLicenseURLLeavesWhatIsNoPlayReadyPSSH(t *testing.T) {
	good := psshBox(playReadySystem, nil, proObject(utf16LE(wrmHeader)))
	changed := func(change func(b []byte) []byte) []byte { return change(bytes.Clone(good)) }
	for name, in := range map[string][]byte{
		"a Widevine pssh":        psshBox(widevineSystem, nil, proObject(utf16LE(wrmHeader))),
		"another box":            changed(func(b []byte) []byte { b[4] = 'x'; return b }),
		"an unknown version":     changed(func(b []byte) []byte { b[8] = 2; return b }),
		"a wrong box length":     changed(func(b []byte) []byte { b[3]++; return b }),
		"a wrong data length":    changed(func(b []byte) []byte { b[31]++; return b }),
		"bytes after the data":   changed(func(b []byte) []byte { b[31]--; return b }),
		"more KIDs than bytes":   changed(func(b []byte) []byte { b[8] = 1; return b }),
		"a box that ends early":  {0, 0, 0, 12, 'p', 's', 's', 'h', 0, 0, 0, 0},
		"a box without KIDs":     append([]byte{0, 0, 0, 28, 'p', 's', 's', 'h', 1, 0, 0, 0}, playReadySystem...),
		"a box without its data": append([]byte{0, 0, 0, 28, 'p', 's', 's', 'h', 0, 0, 0, 0}, playReadySystem...),
		"nothing":                {},
	} {
		content := "<cenc:pssh>" + base64.StdEncoding.EncodeToString(in) + "</cenc:pssh>"
		if got := rewrittenIn(t, content, "https://gw.example.com/l"); got != content {
			t.Errorf("%s: got %s\nwant %s", name, got, content)
		}
	}
	wv := base64.StdEncoding.EncodeToString(psshBox(widevineSystem, nil, []byte("widevine")))
	tooLong := strings.Repeat("u", 0x8000)
	for content, url := range map[string]string{
		"<cenc:pssh>" + wv[:8] + "\n  " + wv[8:] + "</cenc:pssh>":                "https://gw.example.com/l",
		"<cenc:pssh>not base64!</cenc:pssh>":                                     "https://gw.example.com/l",
		"<mspr:pro>not base64!</mspr:pro>":                                       "https://gw.example.com/l",
		"<cenc:pssh>" + base64.StdEncoding.EncodeToString(good) + "</cenc:pssh>": tooLong,
		"<mspr:pro>" + proBlob(wrmHeader) + "</mspr:pro>":                        tooLong,
	} {
		if got := rewrittenIn(t, content, url); got != content {
			t.Errorf("got %s\nwant it unchanged: %s", got, content)
		}
	}
	other := `<pssh xmlns="urn:other">` + base64.StdEncoding.EncodeToString(good) + `</pssh>`
	if got := rewrittenIn(t, other, "https://gw.example.com/l"); got != other {
		t.Errorf("a pssh element of another namespace changed: %s", got)
	}
}

// The PlayReady pssh boxes of an init segment, in the moov or beside it, get
// the bytes the manifest's cenc:pssh gets; every other box keeps its own.
func TestRewriteInitLicenseURL(t *testing.T) {
	const origin, gateway = "https://upstream.example/license", "https://gw.example.com/license/playready"
	pr := func(url string) []byte {
		return psshBox(playReadySystem, nil, proObject(utf16LE(strings.Replace(wrmHeader, origin, url, 1))))
	}
	wv := psshBox(widevineSystem, nil, []byte("widevine"))
	init := func(prs ...[]byte) []byte {
		return bytes.Join([][]byte{
			mp4box.Make("ftyp", []byte("iso6")),
			mp4box.Make("moov", mp4box.Make("mvhd", []byte("time")), prs[0], wv, mp4box.Make("trak", []byte("\x00\x00\x00\x0cpsshkept"))),
			prs[1],
		}, nil)
	}
	got := RewriteInitLicenseURL(init(pr(origin), pr(origin)), gateway)
	if !bytes.Equal(got, init(pr(gateway), pr(gateway))) {
		t.Errorf("got %q\nwant %q", got, init(pr(gateway), pr(gateway)))
	}
	b64 := base64.StdEncoding.EncodeToString
	if el := rewrittenIn(t, "<cenc:pssh>"+b64(pr(origin))+"</cenc:pssh>", gateway); !strings.Contains(el, b64(pr(gateway))) {
		t.Errorf("the manifest's pssh differs from the init's: %s", el)
	}

	good := init(pr(origin), pr(origin))
	badKid := bytes.Clone(good)
	badKid[bytes.Index(badKid, []byte("mvhd"))-1]++ // mvhd now runs into the pssh
	for name, in := range map[string][]byte{
		"no PlayReady pssh":        init(wv, wv),
		"a moov with a bad child":  badKid,
		"bytes after the last box": append(bytes.Clone(good), 1, 2, 3),
		"nothing":                  {},
	} {
		if got := RewriteInitLicenseURL(in, gateway); !bytes.Equal(got, in) {
			t.Errorf("%s: got %q\nwant it unchanged", name, got)
		}
	}
	if got := RewriteInitLicenseURL(good, strings.Repeat("u", 0x8000)); !bytes.Equal(got, good) {
		t.Error("an init whose pssh cannot hold the URL changed")
	}
}
