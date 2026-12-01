// Package officecore provides shared low-level primitives for reading and
// editing Microsoft Office documents.
//
// It is consumed by the docgo (Word), xlsgo (Excel) and pptgo (PowerPoint)
// libraries. Two families of formats are supported:
//
//   - Modern OOXML formats (.docx, .xlsx, .pptx) are ZIP packages of XML
//     parts. These support both reading and lossless editing via the ooxml
//     subpackage.
//   - Legacy binary formats (.doc, .xls, .ppt) are OLE2/CFB compound files.
//     These are read-only; the cfb subpackage exposes their internal streams.
package officecore

import (
	"errors"
	"io"
)

// ErrReadOnlyFormat is returned when a mutating operation is attempted on a
// document backed by a legacy binary format (.doc, .xls, .ppt).
//
// Legacy formats are intentionally read-only: faithfully rewriting an OLE2
// compound file without corrupting undocumented structures is not practical.
// Callers wishing to edit such a document should extract its content and
// write it into a modern OOXML file instead.
var ErrReadOnlyFormat = errors.New("officecore: format is read-only, editing requires a modern Office format (.docx/.xlsx/.pptx)")

// ErrUnsupportedFormat is returned when a file cannot be recognised as either
// an OOXML package or an OLE2 compound file.
var ErrUnsupportedFormat = errors.New("officecore: unsupported or corrupt file format")

// Reader is implemented by every document type, regardless of format.
//
// Text returns the document's textual content in reading order. The exact
// shape is format-specific: paragraphs for Word, cell values for Excel, slide
// text for PowerPoint. Implementations separate logical blocks with "\n".
type Reader interface {
	Text() (string, error)
}

// Editor is implemented by documents that can be modified and written back.
//
// Only modern OOXML formats implement Editor. Legacy formats implement Reader
// alone, so a type assertion is the idiomatic way to test for editability:
//
//	if ed, ok := doc.(officecore.Editor); ok {
//		ed.Save(w)
//	}
type Editor interface {
	Reader

	// Save serialises the document to w. Implementations preserve all parts
	// of the original package that were not explicitly modified.
	Save(w io.Writer) error
}

// Format identifies a document file format.
type Format int

const (
	// FormatUnknown indicates the format could not be determined.
	FormatUnknown Format = iota

	// FormatOOXML indicates a modern ZIP-based Office package
	// (.docx, .xlsx, .pptx). Readable and editable.
	FormatOOXML

	// FormatOLE2 indicates a legacy OLE2/CFB compound file
	// (.doc, .xls, .ppt). Readable only.
	FormatOLE2
)

// String returns a human-readable name for the format.
func (f Format) String() string {
	switch f {
	case FormatOOXML:
		return "OOXML"
	case FormatOLE2:
		return "OLE2"
	default:
		return "unknown"
	}
}

// Editable reports whether documents in this format can be modified.
func (f Format) Editable() bool {
	return f == FormatOOXML
}

// Magic byte prefixes distinguishing the two container families.
var (
	// zipMagic is the local file header signature "PK\x03\x04".
	zipMagic = []byte{0x50, 0x4B, 0x03, 0x04}

	// ole2Magic is the OLE2 compound file signature.
	ole2Magic = []byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}
)

// DetectFormat identifies a document's container family from its leading
// bytes. It needs at most the first 8 bytes of the file.
//
// Detection is content-based rather than extension-based: files are commonly
// misnamed, and a .doc that is really a .docx (or vice versa) is a frequent
// source of confusion.
func DetectFormat(header []byte) Format {
	if hasPrefix(header, ole2Magic) {
		return FormatOLE2
	}
	if hasPrefix(header, zipMagic) {
		return FormatOOXML
	}
	return FormatUnknown
}

// DetectFormatReader identifies the format by reading the first 8 bytes from
// r. It reports FormatUnknown along with any read error.
//
// Note that r is advanced by up to 8 bytes. Callers needing to re-read from
// the start should use an io.ReadSeeker and seek back, or use DetectFormat
// with an already-buffered header.
func DetectFormatReader(r io.Reader) (Format, error) {
	header := make([]byte, 8)
	n, err := io.ReadFull(r, header)
	if err != nil && err != io.ErrUnexpectedEOF && err != io.EOF {
		return FormatUnknown, err
	}
	return DetectFormat(header[:n]), nil
}

// hasPrefix reports whether b starts with prefix.
func hasPrefix(b, prefix []byte) bool {
	if len(b) < len(prefix) {
		return false
	}
	for i := range prefix {
		if b[i] != prefix[i] {
			return false
		}
	}
	return true
}
