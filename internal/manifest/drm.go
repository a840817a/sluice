// Package manifest handles MPD generation and DRM URL rewriting.
package manifest

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/xml"
	"fmt"
	"math"
	"strings"
	"unicode/utf16"

	"github.com/a840817a/sluice/internal/mp4box"
)

// A PlayReady Object is what an mspr:pro element carries in base64: its own
// length (32 bits) and the number of its records (16 bits), then each record
// as a type and a length (16 bits each) and its value, all little-endian. The
// lengths are in bytes; the object's counts itself.
const (
	proHeaderLen       = 6
	proRecordHeaderLen = 4
	// proRightsHeader is the type of the record that holds the PlayReady
	// Header, the XML with the LA_URL, in UTF-16LE.
	proRightsHeader = 1
)

// RewriteLAURL rewrites the license acquisition URL inside a base64-encoded
// PlayReady Object, the content of an mspr:pro element, and returns the new
// base64 string. An object without an LA_URL comes back as it was.
func RewriteLAURL(msprProB64, newLAURL string) (string, error) {
	raw, err := decodeBase64(msprProB64)
	if err != nil {
		return "", fmt.Errorf("mspr:pro base64 decode: %w", err)
	}
	out, err := rewritePlayReadyObject(raw, newLAURL)
	if err != nil {
		return "", fmt.Errorf("mspr:pro: %w", err)
	}
	return base64.StdEncoding.EncodeToString(out), nil
}

// rewritePSSH does for the content of a cenc:pssh element what RewriteLAURL
// does for an mspr:pro.
func rewritePSSH(psshB64, newLAURL string) (string, error) {
	raw, err := decodeBase64(psshB64)
	if err != nil {
		return "", fmt.Errorf("cenc:pssh base64 decode: %w", err)
	}
	out, err := rewritePSSHBox(raw, newLAURL)
	if err != nil {
		return "", fmt.Errorf("cenc:pssh: %w", err)
	}
	if bytes.Equal(out, raw) {
		return psshB64, nil
	}
	return base64.StdEncoding.EncodeToString(out), nil
}

// RewriteInitLicenseURL rewrites the license acquisition URL in the PlayReady
// pssh boxes of an init segment, as the served manifest does in its cenc:pssh
// elements. The two must stay equal byte for byte: a player that compares
// them (dash.js does) asks for a second licence when they differ. An init
// with nothing to rewrite, or one that cannot be parsed, comes back as it was.
func RewriteInitLicenseURL(init []byte, licenseURL string) []byte {
	top, err := mp4box.Parse(init, 0, len(init))
	if err != nil {
		return init
	}
	out := make([]byte, 0, len(init))
	for _, b := range top {
		box := init[b.Start:b.End]
		switch b.Type {
		case "pssh":
			box = servedPSSHBox(box, licenseURL)
		case "moov":
			kids, err := mp4box.Children(init, b, 0)
			if err != nil {
				return init
			}
			var body []byte
			for _, k := range kids {
				kid := init[k.Start:k.End]
				if k.Type == "pssh" {
					kid = servedPSSHBox(kid, licenseURL)
				}
				body = append(body, kid...)
			}
			if !bytes.Equal(body, init[b.Body:b.End]) {
				box = mp4box.Make("moov", body)
			}
		}
		out = append(out, box...)
	}
	return out
}

// servedPSSHBox is rewritePSSHBox, with a box that cannot hold the new URL
// kept as it was, as the manifest keeps its element.
func servedPSSHBox(box []byte, licenseURL string) []byte {
	out, err := rewritePSSHBox(box, licenseURL)
	if err != nil {
		return box
	}
	return out
}

// rewritePSSHBox rewrites the PlayReady Object that is the data of a PlayReady
// pssh box. Another DRM system's box, and data that is no well-formed pssh
// box, come back as they were.
func rewritePSSHBox(box []byte, newLAURL string) ([]byte, error) {
	at, ok := playReadyData(box)
	if !ok {
		return box, nil
	}
	object, err := rewritePlayReadyObject(box[at:], newLAURL)
	if err != nil {
		return nil, err
	}
	out := append([]byte(nil), box[:at]...)
	binary.BigEndian.PutUint32(out[at-4:], uint32(len(object)))
	out = append(out, object...)
	binary.BigEndian.PutUint32(out, uint32(len(out)))
	return out, nil
}

// playReadySystemID is the SystemID of a PlayReady pssh box,
// 9a04f079-9840-4286-ab92-e65be0885f95.
var playReadySystemID = []byte{0x9a, 0x04, 0xf0, 0x79, 0x98, 0x40, 0x42, 0x86, 0xab, 0x92, 0xe6, 0x5b, 0xe0, 0x88, 0x5f, 0x95}

// playReadyData returns where the data of a PlayReady pssh box starts. It
// reports false for any other box, and for one whose lengths do not add up.
// The box is: its length (32 bits), "pssh", a version (8 bits) and flags (24),
// the SystemID, in version 1 a count (32 bits) and that many 16-byte KIDs,
// then the length of the data (32 bits) and the data, all big-endian.
func playReadyData(box []byte) (int, bool) {
	const afterSystemID = 28
	if len(box) < afterSystemID+4 || uint64(binary.BigEndian.Uint32(box)) != uint64(len(box)) ||
		string(box[4:8]) != "pssh" || box[8] > 1 || !bytes.Equal(box[12:afterSystemID], playReadySystemID) {
		return 0, false
	}
	at := uint64(afterSystemID)
	if box[8] == 1 {
		at += 4 + 16*uint64(binary.BigEndian.Uint32(box[afterSystemID:]))
	}
	at += 4
	if at > uint64(len(box)) || uint64(binary.BigEndian.Uint32(box[at-4:])) != uint64(len(box))-at {
		return 0, false
	}
	return int(at), true
}

// decodeBase64 decodes an element's base64, which XML lets a source break
// over indented lines.
func decodeBase64(s string) ([]byte, error) {
	return base64.StdEncoding.DecodeString(strings.Join(strings.Fields(s), ""))
}

// rewritePlayReadyObject returns a PlayReady Object with the LA_URL of its
// PlayReady Header replaced.
//
// The lengths in the object follow the new URL: a player that checks them
// (Shaka does) takes nothing from an object that gets its own length wrong.
// Everything else keeps its bytes. Data that is no well-formed PlayReady
// Object, such as a PlayReady Header without the object around it, has its
// LA_URL rewritten and nothing more.
func rewritePlayReadyObject(raw []byte, newLAURL string) ([]byte, error) {
	records, ok := proRecords(raw)
	if !ok {
		return replaceLAURL(raw, newLAURL), nil
	}

	out := append([]byte(nil), raw[:proHeaderLen]...)
	for _, rec := range records {
		value := rec.value
		if rec.kind == proRightsHeader {
			value = replaceLAURL(value, newLAURL)
		}
		if len(value) > math.MaxUint16 {
			return nil, fmt.Errorf("PlayReady record of %d bytes is too long", len(value))
		}
		out = binary.LittleEndian.AppendUint16(out, rec.kind)
		out = binary.LittleEndian.AppendUint16(out, uint16(len(value)))
		out = append(out, value...)
	}
	binary.LittleEndian.PutUint32(out, uint32(len(out)))
	return out, nil
}

type proRecord struct {
	kind  uint16
	value []byte
}

// proRecords splits a PlayReady Object into its records. It reports false for
// data whose lengths do not add up to exactly the records it counts.
func proRecords(raw []byte) ([]proRecord, bool) {
	if len(raw) < proHeaderLen || uint64(binary.LittleEndian.Uint32(raw)) != uint64(len(raw)) {
		return nil, false
	}
	var records []proRecord
	rest := raw[proHeaderLen:]
	for range binary.LittleEndian.Uint16(raw[4:]) {
		if len(rest) < proRecordHeaderLen {
			return nil, false
		}
		kind, n := binary.LittleEndian.Uint16(rest), int(binary.LittleEndian.Uint16(rest[2:]))
		rest = rest[proRecordHeaderLen:]
		if len(rest) < n {
			return nil, false
		}
		records = append(records, proRecord{kind, rest[:n]})
		rest = rest[n:]
	}
	return records, len(rest) == 0
}

// replaceLAURL replaces the text of the first <LA_URL> element in UTF-16LE
// XML with newURL, escaped as XML text (xml.EscapeText). It works on the
// bytes, so the rest of the header keeps its own.
func replaceLAURL(header []byte, newURL string) []byte {
	open, end := utf16LE("<LA_URL>"), utf16LE("</LA_URL>")
	start := bytes.Index(header, open)
	if start < 0 {
		return header
	}
	start += len(open)
	n := bytes.Index(header[start:], end)
	if n < 0 {
		return header
	}
	var text bytes.Buffer
	xml.EscapeText(&text, []byte(newURL)) // a bytes.Buffer returns no write error
	return bytes.Join([][]byte{header[:start], utf16LE(text.String()), header[start+n:]}, nil)
}

// utf16LE is s in UTF-16LE, without a byte order mark.
func utf16LE(s string) []byte {
	var out []byte
	for _, u := range utf16.Encode([]rune(s)) {
		out = binary.LittleEndian.AppendUint16(out, u)
	}
	return out
}
