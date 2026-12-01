// Package ooxml provides lossless read/modify/write access to Office Open XML
// packages (.docx, .xlsx, .pptx).
//
// The central type is Package, which holds every part of a ZIP-based Office
// file in memory. The key property is fidelity: parts that a caller never
// touches are written back byte-for-byte identical to the original. This is
// what makes it safe to edit a document's text without destroying its images,
// styles, headers, footers, comments, embedded fonts, or any of the many
// features a purpose-built parser would not model.
//
// Typical use:
//
//	pkg, err := ooxml.Open("report.docx")
//	xml := pkg.Part("word/document.xml")
//	pkg.SetPart("word/document.xml", modified)
//	pkg.Save("report-edited.docx")
package ooxml

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
)

// ContentTypesPart is the package-relative path of the content types part,
// which every OOXML package must contain.
const ContentTypesPart = "[Content_Types].xml"

// Package is an in-memory representation of an OOXML ZIP package.
//
// Part order from the original file is preserved, and new parts are appended.
// This keeps diffs between an original and a lightly-edited file minimal,
// which matters both for version control and for tools that are sensitive to
// part ordering.
//
// Package is not safe for concurrent use.
type Package struct {
	// parts maps a package-relative path to its raw bytes.
	parts map[string][]byte

	// order records the original part ordering so Save can reproduce it.
	order []string

	// methods records the per-part ZIP compression method from the source
	// file, so stored (uncompressed) parts stay stored on write.
	methods map[string]uint16
}

// New returns an empty Package ready to have parts added.
func New() *Package {
	return &Package{
		parts:   make(map[string][]byte),
		order:   nil,
		methods: make(map[string]uint16),
	}
}

// Open reads an OOXML package from the file at path.
func Open(path string) (*Package, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("ooxml: open %s: %w", path, err)
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("ooxml: stat %s: %w", path, err)
	}

	return OpenReader(f, fi.Size())
}

// OpenReader reads an OOXML package from r, which must contain size bytes.
func OpenReader(r io.ReaderAt, size int64) (*Package, error) {
	zr, err := zip.NewReader(r, size)
	if err != nil {
		return nil, fmt.Errorf("ooxml: not a valid ZIP package: %w", err)
	}

	p := New()
	for _, zf := range zr.File {
		// Directory entries carry no content and are recreated implicitly
		// by the paths of the files within them.
		if zf.FileInfo().IsDir() {
			continue
		}

		rc, err := zf.Open()
		if err != nil {
			return nil, fmt.Errorf("ooxml: open part %s: %w", zf.Name, err)
		}
		data, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			return nil, fmt.Errorf("ooxml: read part %s: %w", zf.Name, err)
		}

		p.setPartInternal(zf.Name, data, zf.Method)
	}

	if !p.Has(ContentTypesPart) {
		return nil, fmt.Errorf("ooxml: missing %s, not an Office package", ContentTypesPart)
	}

	return p, nil
}

// OpenBytes reads an OOXML package from an in-memory buffer.
func OpenBytes(data []byte) (*Package, error) {
	return OpenReader(bytes.NewReader(data), int64(len(data)))
}

// Has reports whether the package contains the named part.
func (p *Package) Has(name string) bool {
	_, ok := p.parts[name]
	return ok
}

// Part returns the raw bytes of the named part, or nil if absent.
//
// The returned slice aliases the package's internal storage. Callers that
// intend to modify it should either copy first or pass the result to SetPart.
func (p *Package) Part(name string) []byte {
	return p.parts[name]
}

// PartString returns the named part decoded as a string, and whether it
// exists.
func (p *Package) PartString(name string) (string, bool) {
	data, ok := p.parts[name]
	if !ok {
		return "", false
	}
	return string(data), true
}

// SetPart adds or replaces a part. Replacing an existing part preserves its
// position in the package ordering; new parts are appended.
func (p *Package) SetPart(name string, data []byte) {
	method := zip.Deflate
	if m, ok := p.methods[name]; ok {
		method = m
	}
	p.setPartInternal(name, data, method)
}

// setPartInternal stores a part with an explicit compression method.
func (p *Package) setPartInternal(name string, data []byte, method uint16) {
	if _, exists := p.parts[name]; !exists {
		p.order = append(p.order, name)
	}
	p.parts[name] = data
	p.methods[name] = method
}

// DeletePart removes a part from the package. Removing a part that other
// parts reference will produce a document Office refuses to open, so callers
// must update the relevant .rels and [Content_Types].xml entries too.
func (p *Package) DeletePart(name string) {
	if _, ok := p.parts[name]; !ok {
		return
	}
	delete(p.parts, name)
	delete(p.methods, name)
	for i, n := range p.order {
		if n == name {
			p.order = append(p.order[:i], p.order[i+1:]...)
			break
		}
	}
}

// Names returns the package-relative paths of all parts, in package order.
func (p *Package) Names() []string {
	out := make([]string, len(p.order))
	copy(out, p.order)
	return out
}

// NamesWithPrefix returns the paths of all parts under the given prefix,
// sorted lexically. It is useful for enumerating repeating parts such as
// ppt/slides/slide1.xml, slide2.xml and so on.
func (p *Package) NamesWithPrefix(prefix string) []string {
	var out []string
	for _, n := range p.order {
		if strings.HasPrefix(n, prefix) {
			out = append(out, n)
		}
	}
	sort.Strings(out)
	return out
}

// Save writes the package to the file at path.
func (p *Package) Save(path string) error {
	f, err := os.Create(path)
	if err != nil {
		return fmt.Errorf("ooxml: create %s: %w", path, err)
	}

	if err := p.Write(f); err != nil {
		f.Close()
		os.Remove(path)
		return err
	}

	if err := f.Close(); err != nil {
		return fmt.Errorf("ooxml: close %s: %w", path, err)
	}
	return nil
}

// Write serialises the package to w as a ZIP archive.
//
// [Content_Types].xml is written first, as the OOXML specification requires,
// with the remaining parts following in their original order.
func (p *Package) Write(w io.Writer) error {
	zw := zip.NewWriter(w)

	if err := p.writeOrdered(zw); err != nil {
		zw.Close()
		return err
	}

	if err := zw.Close(); err != nil {
		return fmt.Errorf("ooxml: finalise archive: %w", err)
	}
	return nil
}

// WriteBytes serialises the package and returns the resulting bytes.
func (p *Package) WriteBytes() ([]byte, error) {
	var buf bytes.Buffer
	if err := p.Write(&buf); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// writeOrdered emits every part, content types first.
func (p *Package) writeOrdered(zw *zip.Writer) error {
	written := make(map[string]bool, len(p.parts))

	if data, ok := p.parts[ContentTypesPart]; ok {
		if err := p.writePart(zw, ContentTypesPart, data); err != nil {
			return err
		}
		written[ContentTypesPart] = true
	}

	for _, name := range p.order {
		if written[name] {
			continue
		}
		data, ok := p.parts[name]
		if !ok {
			// Deleted after ordering was recorded.
			continue
		}
		if err := p.writePart(zw, name, data); err != nil {
			return err
		}
		written[name] = true
	}

	return nil
}

// writePart writes a single part using its recorded compression method.
func (p *Package) writePart(zw *zip.Writer, name string, data []byte) error {
	method := zip.Deflate
	if m, ok := p.methods[name]; ok {
		method = m
	}

	hdr := &zip.FileHeader{
		Name:   name,
		Method: method,
	}

	w, err := zw.CreateHeader(hdr)
	if err != nil {
		return fmt.Errorf("ooxml: create part %s: %w", name, err)
	}
	if _, err := w.Write(data); err != nil {
		return fmt.Errorf("ooxml: write part %s: %w", name, err)
	}
	return nil
}

// Clone returns a deep copy of the package. Modifying the copy leaves the
// original untouched, which makes it easy to derive several documents from a
// single template.
func (p *Package) Clone() *Package {
	c := &Package{
		parts:   make(map[string][]byte, len(p.parts)),
		order:   make([]string, len(p.order)),
		methods: make(map[string]uint16, len(p.methods)),
	}
	copy(c.order, p.order)
	for k, v := range p.parts {
		buf := make([]byte, len(v))
		copy(buf, v)
		c.parts[k] = buf
	}
	for k, v := range p.methods {
		c.methods[k] = v
	}
	return c
}
