package manifest

import (
	"os"
	"strings"
	"testing"

	imdp "github.com/a840817a/sluice/internal/mpd"
)

func TestGenerateStaticMPD(t *testing.T) {
	data, _ := os.ReadFile("../../testdata/manifest.mpd")
	p, err := imdp.Parse(data)
	if err != nil {
		t.Fatal(err)
	}

	cfg := GeneratorConfig{
		Mode:           OutputMode(p.Type, false, false),
		GatewayBaseURL: "https://gw.example.com",
		ChannelID:      "ch1",
		LicenseURL:     "https://gw.example.com/v1/channels/ch1/license",
	}

	out, err := Generate(p, publishRepresentations(t, p), cfg)
	if err != nil {
		t.Fatal(err)
	}

	xml := string(out)
	t.Logf("Generated MPD:\n%s", xml)

	// Segment URLs must point to gateway, not origin
	if strings.Contains(xml, "manifest_6m_") {
		t.Error("output contains original origin segment filename")
	}
	if !strings.Contains(xml, "v1/channels/ch1/segments/") {
		t.Error("output does not contain gateway segment path")
	}
	if !strings.Contains(xml, "v1/channels/ch1/init/") {
		t.Error("output does not contain gateway init path")
	}

	// ContentProtection elements must be preserved
	if !strings.Contains(xml, "ContentProtection") {
		t.Error("ContentProtection elements missing from output")
	}

	// Every LA_URL inside the PlayReady Objects is the gateway's.
	urls := laURLsIn(t, xml)
	if len(urls) == 0 {
		t.Fatal("no LA_URL found in output")
	}
	for _, u := range urls {
		if !strings.Contains(u, "v1/channels/ch1/license") {
			t.Errorf("LA_URL = %q, want the gateway's licence proxy", u)
		}
	}
}

func TestGenerateStaticMPD_DisablesSelectedDRM(t *testing.T) {
	data, _ := os.ReadFile("../../testdata/manifest.mpd")
	p, err := imdp.Parse(data)
	if err != nil {
		t.Fatal(err)
	}

	cfg := GeneratorConfig{
		Mode:            OutputMode(p.Type, false, false),
		GatewayBaseURL:  "https://gw.example.com",
		ChannelID:       "ch1",
		LicenseURL:      "https://gw.example.com/v1/channels/ch1/license/playready",
		DisableWidevine: true,
	}

	out, err := Generate(p, publishRepresentations(t, p), cfg)
	if err != nil {
		t.Fatal(err)
	}

	xml := string(out)
	if strings.Contains(xml, "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed") {
		t.Fatal("expected Widevine ContentProtection to be omitted")
	}
	if !strings.Contains(xml, "9a04f079-9840-4286-ab92-e65be0885f95") {
		t.Fatal("expected PlayReady ContentProtection to remain")
	}
}
