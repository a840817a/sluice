package manifest

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"os"
	"regexp"
	"strings"
	"testing"
	"unicode/utf16"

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

// laURLsIn reads every pro element in an MPD — in either rendering — and
// returns the LA_URL each one carries.
func laURLsIn(t *testing.T, doc string) []string {
	t.Helper()
	var out []string
	// <mspr:pro> is the usual origin spelling; <pro ...> covers an origin
	// that binds the namespace as the default on the element itself.
	for _, re := range []*regexp.Regexp{
		regexp.MustCompile(`(?s)<mspr:pro>(.*?)</mspr:pro>`),
		regexp.MustCompile(`(?s)<pro[^>]*>(.*?)</pro>`),
	} {
		for _, m := range re.FindAllStringSubmatch(doc, -1) {
			if _, rest, ok := strings.Cut(readPro(t, m[1]), "<LA_URL>"); ok {
				url, _, _ := strings.Cut(rest, "</LA_URL>")
				out = append(out, url)
			}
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
	if urls := laURLsIn(t, string(data)); len(urls) == 0 {
		t.Fatal("the fixture carries no LA_URL, so this test proves nothing")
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
	if len(urls) == 0 {
		t.Fatal("the generated manifest carries no LA_URL at all; protection signalling was lost")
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
