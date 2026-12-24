package mpd

import (
	"reflect"
	"testing"
)

// EssentialProperty is read at both levels, in order, without those that name
// no scheme; a SupplementalProperty is not one.
func TestEssentialPropertiesAreParsedAtBothLevels(t *testing.T) {
	sets := parseSets(t, `<AdaptationSet mimeType="video/mp4">
  <EssentialProperty id="e1" schemeIdUri="urn:a" value="1 &amp; 2"/><EssentialProperty value="no scheme"/><EssentialProperty schemeIdUri="urn:b"/>
  <SupplementalProperty schemeIdUri="urn:c"/>
  <Representation id="v0" bandwidth="1"><EssentialProperty schemeIdUri="urn:d" value="r"/>`+labelRepTail+`</Representation>
  <Representation id="v1" bandwidth="2">`+labelRepTail+`</Representation></AdaptationSet>`)
	as := sets[0]
	if want := []EssentialProperty{{"e1", "urn:a", "1 & 2"}, {"", "urn:b", ""}}; !reflect.DeepEqual(as.EssentialProperties, want) {
		t.Errorf("set EssentialProperties = %+v, want %+v", as.EssentialProperties, want)
	}
	if got, want := as.Representations[0].EssentialProperties, []EssentialProperty{{"", "urn:d", "r"}}; !reflect.DeepEqual(got, want) {
		t.Errorf("v0 EssentialProperties = %+v, want %+v", got, want)
	}
	if got := as.Representations[1].EssentialProperties; got != nil {
		t.Errorf("v1 EssentialProperties = %+v, want none", got)
	}
}

// A track is for fast forward and rewind only when an EssentialProperty says
// so, its own or its set's: with a SupplementalProperty it also plays.
func TestTrickMode(t *testing.T) {
	const scheme = `schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/>`
	for _, tc := range []struct {
		name, set, rep string
		want           []bool // of v0, which rep is in, and v1
	}{
		{"neither", "", "", []bool{false, false}},
		{"the set", `<EssentialProperty ` + scheme, "", []bool{true, true}},
		{"one Representation", "", `<EssentialProperty ` + scheme, []bool{true, false}},
		{"a supplemental one", `<SupplementalProperty ` + scheme, "", []bool{false, false}},
		{"another property", `<EssentialProperty schemeIdUri="urn:other" value="1"/>`, "", []bool{false, false}},
	} {
		sets := parseSets(t, `<AdaptationSet mimeType="video/mp4">`+tc.set+`<Representation id="v0" bandwidth="1">`+tc.rep+labelRepTail+
			`</Representation><Representation id="v1" bandwidth="2">`+labelRepTail+`</Representation></AdaptationSet>`)
		as := sets[0]
		if got := []bool{as.TrickMode(as.Representations[0]), as.TrickMode(as.Representations[1])}; !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: TrickMode = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// Text and a track made for trick mode are Following Representations: a player
// does not need them to play a Period through.
func TestFollows(t *testing.T) {
	const trick = `<EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/>`
	for _, tc := range []struct {
		name, mime, set, rep string
		want                 []bool // of v0, which rep is in, and v1
	}{
		{"text", "text/vtt", "", "", []bool{true, true}},
		{"video", "video/mp4", "", "", []bool{false, false}},
		{"audio", "audio/mp4", "", "", []bool{false, false}},
		{"a trick-mode video set", "video/mp4", trick, "", []bool{true, true}},
		{"one trick-mode Representation of a video set", "video/mp4", "", trick, []bool{true, false}},
		{"a trick-mode audio set", "audio/mp4", trick, "", []bool{true, true}},
	} {
		sets := parseSets(t, `<AdaptationSet mimeType="`+tc.mime+`">`+tc.set+`<Representation id="v0" bandwidth="1">`+tc.rep+labelRepTail+
			`</Representation><Representation id="v1" bandwidth="2">`+labelRepTail+`</Representation></AdaptationSet>`)
		as := sets[0]
		if got := []bool{as.Follows(as.Representations[0]), as.Follows(as.Representations[1])}; !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: Follows = %v, want %v", tc.name, got, tc.want)
		}
	}
}
