package manifest

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"

	gompeg "github.com/unki2aut/go-mpd"

	imdp "github.com/a840817a/sluice/internal/mpd"
)

// slotScheme starts the schemeIdUri of the placeholder elements passthrough
// writes; the rest of it names the slot.
const slotScheme = "urn:sluice:slot"

// passthrough carries source elements through go-mpd, which cannot write
// them: ContentProtection, whose prefixed attributes and children it drops,
// and Accessibility, Label, AudioChannelConfiguration and EssentialProperty,
// which it does not model. The generator puts a placeholder where each element goes, and fill
// swaps every placeholder for the raw element it stands for.
//
// A placeholder is an element go-mpd can write at that position whose
// schemeIdUri names its slot by number, after a nonce drawn per manifest. A
// ContentProtection's placeholder is a ContentProtection, at either level.
// The others depend on the level: in an AdaptationSet a Role stands for an
// AudioChannelConfiguration, an EssentialProperty, a Label or an
// Accessibility, and in a Representation a ContentProtection stands for an
// AudioChannelConfiguration or an EssentialProperty.
// A placeholder is found by identity: never by matching attributes, which two
// elements may share, and never confused with text the source wrote.
type passthrough struct {
	prefix string // every slot's schemeIdUri, up to its number
	raws   []string
}

func newPassthrough() (*passthrough, error) {
	var nonce [8]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, err
	}
	return &passthrough{prefix: slotScheme + ":" + hex.EncodeToString(nonce[:]) + ":"}, nil
}

// slot reserves a slot for raw and returns the descriptor that holds its
// place. Call it only for an element that will be written: fill fails on a
// slot it does not find.
func (p *passthrough) slot(raw string) gompeg.Descriptor {
	scheme := p.prefix + strconv.Itoa(len(p.raws))
	p.raws = append(p.raws, raw)
	return gompeg.Descriptor{SchemeIDURI: &scheme}
}

// sourceDescriptors are the source descriptors of one AdaptationSet or
// Representation that a manifest carries, as descriptorRules chose them: each
// as the raw element it is written as, but the Roles, which go-mpd can write.
// What is left to a writer is where they go.
type sourceDescriptors struct {
	ChannelConfigurations []string
	Labels                []string
	ContentProtections    []string
	EssentialProperties   []string
	Accessibility         []string
	Roles                 []*gompeg.Descriptor
}

// descriptorRules decides which source descriptors a manifest carries, and
// spells them. It is the one place that does, for the served manifest and for
// local.mpd.
type descriptorRules struct {
	// cfg's DRM switches say which ContentProtection elements are carried,
	// and its LicenseURL, if it has one, what their PlayReady LA_URL becomes.
	// local.mpd sets none, so there it stays as the origin wrote it.
	cfg GeneratorConfig
	// channelConfigurations is servesChannelConfigurations' answer for the
	// Period, over the Representations the manifest lists.
	channelConfigurations bool
}

// ofSet is the descriptors of as itself; those of its Representations are
// ofRep's.
func (r descriptorRules) ofSet(as *imdp.ParsedAdaptationSet) sourceDescriptors {
	d := r.common(as.ChannelConfigurations, as.ParsedContentProtections, as.EssentialProperties)
	d.Labels = labelElements(as.Labels)
	for _, a := range as.Accessibility {
		d.Accessibility = append(d.Accessibility, accessibilityElement(a))
	}
	d.Roles = as.Roles
	return d
}

// ofRep is the descriptors of rep itself.
func (r descriptorRules) ofRep(rep *imdp.ParsedRepresentation) sourceDescriptors {
	return r.common(rep.ChannelConfigurations, rep.ParsedContentProtections, rep.EssentialProperties)
}

// common is the descriptors an AdaptationSet and a Representation can both
// have. A ContentProtection without a scheme, or one cfg's DRM switches turn
// off, is dropped, and so is an EssentialProperty that says how to request the
// origin's segments (aboutOriginRequests).
func (r descriptorRules) common(ccs []imdp.ChannelConfiguration, cps []imdp.ParsedContentProtection, props []imdp.EssentialProperty) sourceDescriptors {
	var d sourceDescriptors
	if r.channelConfigurations {
		d.ChannelConfigurations = channelConfigurationElements(ccs)
	}
	for _, cp := range cps {
		if !servesContentProtection(cp, r.cfg) {
			continue
		}
		raw := cp.RawXML
		if !r.cfg.DisablePlayReady && r.cfg.LicenseURL != "" {
			raw = rewriteLicenseURLs(raw, r.cfg.LicenseURL)
		}
		d.ContentProtections = append(d.ContentProtections, raw)
	}
	for _, p := range props {
		if !aboutOriginRequests(p) {
			d.EssentialProperties = append(d.EssentialProperties, descriptorElement("EssentialProperty", p.ID, p.SchemeIDURI, p.Value))
		}
	}
	return d
}

// aboutOriginRequests reports whether p says how to form the requests for the
// origin's segments: query parameters to add to their URLs, or the pattern
// their numbers follow. A manifest of the gateway names its own URLs and
// lists each segment, so that does not hold for it.
func aboutOriginRequests(p imdp.EssentialProperty) bool {
	return strings.HasPrefix(p.SchemeIDURI, "urn:mpeg:dash:urlparam:") ||
		strings.HasPrefix(p.SchemeIDURI, "urn:mpeg:dash:pattern:")
}

// InSchemaOrder returns the elements in the order local.mpd writes them, and
// the served manifest those of a Representation, which has neither Labels nor
// Accessibility nor Roles. It is the DASH schema's but for the Labels, which
// stand where the served manifest has them.
func (d sourceDescriptors) InSchemaOrder() []string {
	var out []string
	out = append(out, d.ChannelConfigurations...)
	out = append(out, d.Labels...)
	out = append(out, d.ContentProtections...)
	out = append(out, d.EssentialProperties...)
	out = append(out, d.Accessibility...)
	return append(out, roleElements(d.Roles)...)
}

// roleElements spells roles as Role elements.
func roleElements(roles []*gompeg.Descriptor) []string {
	var out []string
	for _, r := range roles {
		if r == nil {
			continue
		}
		var scheme, value string
		if r.SchemeIDURI != nil {
			scheme = *r.SchemeIDURI
		}
		if r.Value != nil {
			value = *r.Value
		}
		out = append(out, descriptorElement("Role", "", scheme, value))
	}
	return out
}

// slots returns a placeholder descriptor for each of raws.
func (p *passthrough) slots(raws []string) []gompeg.Descriptor {
	var out []gompeg.Descriptor
	for _, raw := range raws {
		out = append(out, p.slot(raw))
	}
	return out
}

// setRoles is the Role list of an AdaptationSet with the descriptors d. go-mpd
// writes the Role list first among a set's children, so the slots of the
// elements it does not model stand in it, ahead of the source's Roles: the
// AudioChannelConfigurations, EssentialPropertys, Labels and Accessibilitys,
// in the order the schema has them.
func (p *passthrough) setRoles(d sourceDescriptors) []*gompeg.Descriptor {
	var out []*gompeg.Descriptor
	for _, raws := range [][]string{d.ChannelConfigurations, d.EssentialProperties, d.Labels, d.Accessibility} {
		for _, slot := range p.slots(raws) {
			out = append(out, &slot)
		}
	}
	return append(out, d.Roles...)
}

// fill replaces each slot in encoded with its element. Every slot handed out
// must appear exactly once; anything else is an error, not a manifest that
// hands a player another track's keys.
func (p *passthrough) fill(encoded []byte) ([]byte, error) {
	if len(p.raws) == 0 {
		return encoded, nil
	}
	s := string(encoded)
	var b strings.Builder
	used := make([]bool, len(p.raws))
	for {
		i, name := p.nextSlot(s)
		if i < 0 {
			break
		}
		open := `<` + name + ` schemeIdUri="` + p.prefix
		rest := s[i+len(open):]
		q := strings.IndexByte(rest, '"')
		if q < 0 {
			return nil, fmt.Errorf("manifest: unterminated %s slot", name)
		}
		n, err := strconv.Atoi(rest[:q])
		if err != nil || n < 0 || n >= len(p.raws) || used[n] {
			return nil, fmt.Errorf("manifest: unknown or repeated %s slot %q", name, rest[:q])
		}
		rest = rest[q+1:]
		var tail int
		switch {
		case strings.HasPrefix(rest, "/>"):
			tail = len("/>")
		case strings.HasPrefix(rest, "></"+name+">"):
			tail = len("></" + name + ">")
		default:
			return nil, fmt.Errorf("manifest: %s slot %d is not empty", name, n)
		}
		used[n] = true
		b.WriteString(s[:i])
		b.WriteString(p.raws[n])
		s = rest[tail:]
	}
	b.WriteString(s)
	for n, ok := range used {
		if !ok {
			return nil, errors.New("manifest: slot " + strconv.Itoa(n) + " was not written")
		}
	}
	return []byte(b.String()), nil
}

// nextSlot returns the offset of the first placeholder in s, of either
// element name, and that name; -1 if there is none.
func (p *passthrough) nextSlot(s string) (int, string) {
	best, bestName := -1, ""
	for _, name := range []string{"ContentProtection", "Role"} {
		if i := strings.Index(s, `<`+name+` schemeIdUri="`+p.prefix); i >= 0 && (best < 0 || i < best) {
			best, bestName = i, name
		}
	}
	return best, bestName
}
