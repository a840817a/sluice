package mpd

import (
	"fmt"
	"slices"
	"testing"
)

const imageTmpl = `<SegmentTemplate timescale="1" duration="20" media="thumb-$Number$.jpg"/>`

// An AdaptationSet is an image set when its contentType is "image" or its
// mimeType, or its Representations', is image/*. Parse leaves such a set
// out, and counts it.
func TestImageSetsAreRecognised(t *testing.T) {
	cases := []struct {
		name  string
		as    string
		image bool
	}{
		{"contentType only",
			`<AdaptationSet contentType="image"><Representation id="t" bandwidth="1">` + imageTmpl + `</Representation></AdaptationSet>`, true},
		{"mimeType only",
			`<AdaptationSet mimeType="image/jpeg"><Representation id="t" bandwidth="1">` + imageTmpl + `</Representation></AdaptationSet>`, true},
		{"mimeType on the Representation",
			`<AdaptationSet><Representation id="t" bandwidth="1" mimeType="image/jpeg">` + imageTmpl + `</Representation></AdaptationSet>`, true},
		{"image/png",
			`<AdaptationSet mimeType="image/png"><Representation id="t" bandwidth="1">` + imageTmpl + `</Representation></AdaptationSet>`, true},
		{"image/webp on the Representation, contentType image on the set",
			`<AdaptationSet contentType="image"><Representation id="t" bandwidth="1" mimeType="image/webp">` + imageTmpl + `</Representation></AdaptationSet>`, true},
		{"video",
			`<AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="t" bandwidth="1">` + imageTmpl + `</Representation></AdaptationSet>`, false},
		{"text",
			`<AdaptationSet contentType="text" mimeType="application/mp4"><Representation id="t" bandwidth="1">` + imageTmpl + `</Representation></AdaptationSet>`, false},
		{"a mimeType that only starts like image",
			`<AdaptationSet mimeType="imagery/jpeg"><Representation id="t" bandwidth="1">` + imageTmpl + `</Representation></AdaptationSet>`, false},
		{"a Representation mixing image and video",
			`<AdaptationSet><Representation id="t" bandwidth="1" mimeType="image/jpeg">` + imageTmpl + `</Representation><Representation id="v" bandwidth="1" mimeType="video/mp4">` + imageTmpl + `</Representation></AdaptationSet>`, false},
		{"another unknown type",
			`<AdaptationSet mimeType="application/x-foo"><Representation id="t" bandwidth="1">` + imageTmpl + `</Representation></AdaptationSet>`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" minBufferTime="PT2S" mediaPresentationDuration="PT4S">
  <Period id="p0">` + tc.as + `</Period>
</MPD>`
			p, err := Parse([]byte(raw))
			if err != nil {
				t.Fatalf("parse: %v", err)
			}
			sets, images := len(p.Periods[0].AdaptationSets), p.Periods[0].ImageSets
			if tc.image && (sets != 0 || images != 1 || p.ImageSets() != 1) {
				t.Errorf("sets = %d, image sets = %d (MPD says %d), want the set left out and counted", sets, images, p.ImageSets())
			}
			if !tc.image && (sets != 1 || images != 0) {
				t.Errorf("sets = %d, image sets = %d, want the set kept", sets, images)
			}
		})
	}
}

// The sets that remain keep the IDs their positions gave them, so the
// directories of channels stored before the gateway left images out still
// match, and what an image set holds, a ContentProtection too, goes to none
// of them.
func TestImageSetLeavesThePositionsOfTheOthers(t *testing.T) {
	raw := `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" minBufferTime="PT2S" mediaPresentationDuration="PT4S">
  <Period id="p0">
    <AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v" bandwidth="1">` + imageTmpl + `</Representation></AdaptationSet>
    <AdaptationSet contentType="image" mimeType="image/jpeg">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>
      <Representation id="t" bandwidth="1">` + imageTmpl + `</Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <Representation id="a" bandwidth="1">` + imageTmpl + `</Representation>
    </AdaptationSet>
  </Period>
</MPD>`
	p, err := Parse([]byte(raw))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	var ids, systems []string
	for _, as := range p.Periods[0].AdaptationSets {
		ids = append(ids, as.ID)
		for _, cp := range as.ParsedContentProtections {
			systems = append(systems, fmt.Sprintf("%s:%s", as.ID, cp.System))
		}
	}
	if want := []string{"0", "2"}; !slices.Equal(ids, want) {
		t.Errorf("AdaptationSet IDs = %v, want %v", ids, want)
	}
	if want := []string{"2:" + string(ContentProtectionWidevine)}; !slices.Equal(systems, want) {
		t.Errorf("ContentProtections = %v, want only the audio set's %v", systems, want)
	}
}
