package manifest

import (
	"reflect"
	"strings"
	"testing"

	imdp "github.com/a840817a/sluice/internal/mpd"
)

const (
	essentialHDR = `<EssentialProperty schemeIdUri="urn:mpeg:mpegB:cicp:TransferCharacteristics" value="16"/>`
	essentialPic = `<EssentialProperty id="t&amp;1" schemeIdUri="http://dashif.org/guidelines/trickmode" value="0"/>`
	wantPic      = `<EssentialProperty id="t&amp;1" schemeIdUri="http://dashif.org/guidelines/trickmode" value="0"/>`
)

// fullSet is an AdaptationSet with every descriptor the parser keeps, at both
// levels, in an order that is not the one they are written in.
var fullSet = `<AdaptationSet mimeType="audio/mp4" contentType="audio">
  <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/><Accessibility schemeIdUri="urn:acc" value="1"/><Label>L</Label>
  <EssentialProperty schemeIdUri="urn:mpeg:dash:urlparam:2014" value=""/>` + essentialPic + `<EssentialProperty schemeIdUri="urn:mpeg:dash:pattern:2024" value="p1"/>
  <ContentProtection schemeIdUri="urn:cp:set"/>` + cc("6") + `<SupplementalProperty schemeIdUri="urn:supplemental"/>
  <Representation id="a0" codecs="mp4a.40.2" bandwidth="64000">` + essentialHDR + `<EssentialProperty schemeIdUri="urn:mpeg:dash:urlparam:2016"/><ContentProtection schemeIdUri="urn:cp:rep"/>` + cc("2") + tmpl("a0") + `</Representation></AdaptationSet>`

// descriptorRules decides every descriptor a manifest carries, for a set and
// for a Representation.
func TestDescriptorRules(t *testing.T) {
	p, err := imdp.Parse([]byte(originOf(period("p0", fullSet))))
	if err != nil {
		t.Fatal(err)
	}
	as := p.Periods[0].AdaptationSets[0]
	rules := descriptorRules{channelConfigurations: true}
	set, rep := rules.ofSet(as), rules.ofRep(as.Representations[0])

	want := []string{cc("6"), `<Label>L</Label>`, `<ContentProtection schemeIdUri="urn:cp:set"/>`, wantPic,
		`<Accessibility schemeIdUri="urn:acc" value="1"/>`, `<Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>`}
	if got := set.InSchemaOrder(); !reflect.DeepEqual(got, want) {
		t.Errorf("the set carries\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	want = []string{cc("2"), `<ContentProtection schemeIdUri="urn:cp:rep"/>`, essentialHDR}
	if got := rep.InSchemaOrder(); !reflect.DeepEqual(got, want) {
		t.Errorf("the Representation carries\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}

	rules.channelConfigurations = false
	for name, d := range map[string]sourceDescriptors{"set": rules.ofSet(as), "Representation": rules.ofRep(as.Representations[0])} {
		if d.ChannelConfigurations != nil || len(d.EssentialProperties) != 1 {
			t.Errorf("a Period without configurations: the %s carries %+v", name, d)
		}
	}
}

// Both manifests write every EssentialProperty where its source had it, set or
// Representation, and nothing about requesting the origin's segments.
func TestManifestsCarryEssentialProperties(t *testing.T) {
	served, local := manifestsOf(t, originOf(period("p0", fullSet, otherSet("video", "v0", ""))))
	for name, doc := range map[string]string{"served": served, "local.mpd": local} {
		if n := strings.Count(doc, "<EssentialProperty"); n != 2 {
			t.Errorf("%s has %d EssentialProperty elements, want 2:\n%s", name, n, doc)
		}
		for _, gone := range []string{"urlparam", "dash:pattern", "urn:supplemental", slotScheme} {
			if strings.Contains(doc, gone) {
				t.Errorf("%s holds %s:\n%s", name, gone, doc)
			}
		}
		// The first set, up to its one Representation and from there on.
		set, rep, _ := strings.Cut(doc[:strings.Index(doc, "</AdaptationSet>")], "<Representation ")
		if !strings.Contains(set, wantPic) || !strings.Contains(rep, essentialHDR) {
			t.Errorf("%s: an EssentialProperty is not where the source had it:\n%s", name, doc)
		}
	}

	if got, want := childNames(t, served, "AdaptationSet", `id="a0"`),
		[]string{"AudioChannelConfiguration", "EssentialProperty", "Label", "Accessibility", "Role", "ContentProtection", "Representation"}; !reflect.DeepEqual(got, want) {
		t.Errorf("the served set holds %v, want %v", got, want)
	}
	if got, want := childNames(t, served, "Representation", `id="a0"`),
		[]string{"AudioChannelConfiguration", "ContentProtection", "EssentialProperty", "SegmentTemplate"}; !reflect.DeepEqual(got, want) {
		t.Errorf("the served Representation holds %v, want %v", got, want)
	}
	if got, want := childNames(t, local, "AdaptationSet", `id="a0"`),
		[]string{"AudioChannelConfiguration", "Label", "ContentProtection", "EssentialProperty", "Accessibility", "Role", "Representation"}; !reflect.DeepEqual(got, want) {
		t.Errorf("local.mpd's set holds %v, want %v", got, want)
	}
}
