// Package manifest handles MPD generation and DRM URL rewriting.
package manifest

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"math"
	"unicode/utf16"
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
//
// The lengths in the object follow the new URL: a player that checks them
// (Shaka does) takes nothing from an object that gets its own length wrong.
// Everything else keeps its bytes. Data that is no well-formed PlayReady
// Object, such as a PlayReady Header without the object around it, has its
// LA_URL rewritten and nothing more.
func RewriteLAURL(msprProB64, newLAURL string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(msprProB64)
	if err != nil {
		return "", fmt.Errorf("mspr:pro base64 decode: %w", err)
	}
	records, ok := proRecords(raw)
	if !ok {
		return base64.StdEncoding.EncodeToString(replaceLAURL(raw, newLAURL)), nil
	}

	out := append([]byte(nil), raw[:proHeaderLen]...)
	for _, rec := range records {
		value := rec.value
		if rec.kind == proRightsHeader {
			value = replaceLAURL(value, newLAURL)
		}
		if len(value) > math.MaxUint16 {
			return "", fmt.Errorf("mspr:pro record of %d bytes is too long", len(value))
		}
		out = binary.LittleEndian.AppendUint16(out, rec.kind)
		out = binary.LittleEndian.AppendUint16(out, uint16(len(value)))
		out = append(out, value...)
	}
	binary.LittleEndian.PutUint32(out, uint32(len(out)))
	return base64.StdEncoding.EncodeToString(out), nil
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
// XML. It works on the bytes, so the rest of the header keeps its own.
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
	return bytes.Join([][]byte{header[:start], utf16LE(newURL), header[start+n:]}, nil)
}

// utf16LE is s in UTF-16LE, without a byte order mark.
func utf16LE(s string) []byte {
	var out []byte
	for _, u := range utf16.Encode([]rune(s)) {
		out = binary.LittleEndian.AppendUint16(out, u)
	}
	return out
}
