package manifest

import (
	"regexp"
	"strings"
	"testing"
	"time"

	xsd "github.com/unki2aut/go-xsd-types"

	imdp "github.com/a840817a/sluice/internal/mpd"
)

// A duration is written with every digit of its fraction: 42.064 s is
// PT42.064S, never PT42.64S. Each string must also read back as the same
// duration, so a change in how the xsd library formats cannot pass unnoticed.
func TestXSDDurationKeepsTheZerosThatLeadItsFraction(t *testing.T) {
	for _, tc := range []struct {
		d    time.Duration
		want string
	}{
		{0, "PT0S"},
		{2 * time.Second, "PT2S"},
		{90 * time.Second, "PT90S"},
		{24 * time.Hour, "PT86400S"},
		{1500 * time.Millisecond, "PT1.5S"},
		{42640 * time.Millisecond, "PT42.64S"},
		{42064 * time.Millisecond, "PT42.064S"},
		{30080 * time.Millisecond, "PT30.08S"},
		{4064 * time.Millisecond, "PT4.064S"},
		{5 * time.Millisecond, "PT0.005S"},
		{10 * time.Millisecond, "PT0.01S"},
		{time.Second + time.Nanosecond, "PT1.000000001S"},
		{time.Nanosecond, "PT0.000000001S"},
		{999999999 * time.Nanosecond, "PT0.999999999S"},
		{123456789 * time.Nanosecond, "PT0.123456789S"},
		{7*time.Second + 100000001*time.Nanosecond, "PT7.100000001S"},
	} {
		got := xsdDurationPtr(tc.d).String()
		if got != tc.want {
			t.Errorf("%v is written %q, want %q", tc.d, got, tc.want)
		}
		back, err := xsd.DurationFromString(got)
		if err != nil {
			t.Errorf("%v is written %q, which does not parse: %v", tc.d, got, err)
			continue
		}
		ns, err := back.ToNanoseconds()
		if err != nil || time.Duration(ns) != tc.d {
			t.Errorf("%v is written %q, which reads back as %v (err %v)", tc.d, got, time.Duration(ns), err)
		}
	}
}

func attr(t *testing.T, xml, element, name string) string {
	t.Helper()
	m := regexp.MustCompile(`<` + element + `\b[^>]*\s` + name + `="([^"]*)"`).FindStringSubmatch(xml)
	if m == nil {
		t.Fatalf("no %s on <%s>:\n%s", name, element, xml)
	}
	return m[1]
}

// A VOD of nine 2.006 s segments lasts 18.054 s, and says so.
func TestVODLengthKeepsTheZerosThatLeadItsFraction(t *testing.T) {
	snap := publishedIndex(t, 1000, 2006, 1, 2, 3, 4, 5, 6, 7, 8, 9)
	p, err := imdp.Parse([]byte(templateOrigin))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	out, err := Generate(p, snap, GeneratorConfig{Mode: ModeVOD, GatewayBaseURL: "https://gw.example.com", ChannelID: "ch1"})
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	if got := attr(t, string(out), "MPD", "mediaPresentationDuration"); got != "PT18.054S" {
		t.Errorf("mediaPresentationDuration = %q, want PT18.054S", got)
	}
}

// A static manifest repeats the origin's own durations digit for digit.
func TestStaticManifestRepeatsTheOriginsFractions(t *testing.T) {
	origin := strings.NewReplacer(
		`mediaPresentationDuration="PT12S"`, `mediaPresentationDuration="PT26.069S"`,
		`<Period id="p0">`, `<Period id="p0" start="PT14.064S" duration="PT12.005S">`,
	).Replace(templateOrigin)
	if origin == templateOrigin {
		t.Fatal("the origin fixture no longer holds what this test rewrites")
	}
	xml := generateOrFail(t, origin, publishedIndex(t, 90000, 360000, 1, 2, 3))
	for _, tc := range []struct{ element, name, want string }{
		{"MPD", "mediaPresentationDuration", "PT26.069S"},
		{"Period", "start", "PT14.064S"},
		{"Period", "duration", "PT12.005S"},
	} {
		if got := attr(t, xml, tc.element, tc.name); got != tc.want {
			t.Errorf("%s %s = %q, want %q", tc.element, tc.name, got, tc.want)
		}
	}
}
