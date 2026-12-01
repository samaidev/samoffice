package ooxml

import (
	"bytes"
	"strings"
	"testing"
)

// buildPackage creates a minimal valid package for round-trip tests.
func buildPackage(t *testing.T) *Package {
	t.Helper()
	p := New()
	p.SetPart(ContentTypesPart, []byte(`<?xml version="1.0"?><Types/>`))
	p.SetPart("word/document.xml", []byte(`<?xml version="1.0"?><w:document><w:body/></w:document>`))
	p.SetPart("word/media/image1.png", []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A})
	return p
}

func TestPackageRoundTrip(t *testing.T) {
	orig := buildPackage(t)

	data, err := orig.WriteBytes()
	if err != nil {
		t.Fatalf("WriteBytes: %v", err)
	}

	got, err := OpenBytes(data)
	if err != nil {
		t.Fatalf("OpenBytes: %v", err)
	}

	for _, name := range orig.Names() {
		want := orig.Part(name)
		have := got.Part(name)
		if !bytes.Equal(want, have) {
			t.Errorf("part %s: content changed across round trip", name)
		}
	}
}

// TestUntouchedPartsPreserved is the central guarantee of this package:
// editing one part must leave every other part byte-identical.
func TestUntouchedPartsPreserved(t *testing.T) {
	orig := buildPackage(t)
	imageBefore := append([]byte(nil), orig.Part("word/media/image1.png")...)

	data, err := orig.WriteBytes()
	if err != nil {
		t.Fatalf("WriteBytes: %v", err)
	}
	pkg, err := OpenBytes(data)
	if err != nil {
		t.Fatalf("OpenBytes: %v", err)
	}

	pkg.SetPart("word/document.xml", []byte(`<?xml version="1.0"?><w:document>edited</w:document>`))

	data2, err := pkg.WriteBytes()
	if err != nil {
		t.Fatalf("WriteBytes after edit: %v", err)
	}
	final, err := OpenBytes(data2)
	if err != nil {
		t.Fatalf("OpenBytes after edit: %v", err)
	}

	if !bytes.Equal(final.Part("word/media/image1.png"), imageBefore) {
		t.Error("image part was altered by editing an unrelated part")
	}
	if !strings.Contains(string(final.Part("word/document.xml")), "edited") {
		t.Error("edit to document.xml was not persisted")
	}
}

// TestContentTypesWrittenFirst verifies the ordering the OOXML spec requires.
func TestContentTypesWrittenFirst(t *testing.T) {
	p := New()
	p.SetPart("word/document.xml", []byte(`<a/>`))
	p.SetPart(ContentTypesPart, []byte(`<Types/>`))

	data, err := p.WriteBytes()
	if err != nil {
		t.Fatalf("WriteBytes: %v", err)
	}

	// The first local file header names the first entry; check the marker
	// appears before the other part's name.
	s := string(data)
	ctIdx := strings.Index(s, ContentTypesPart)
	docIdx := strings.Index(s, "word/document.xml")
	if ctIdx < 0 || docIdx < 0 {
		t.Fatal("expected both part names in archive")
	}
	if ctIdx > docIdx {
		t.Error("[Content_Types].xml must be the first entry in the archive")
	}
}

func TestOpenRejectsNonPackage(t *testing.T) {
	if _, err := OpenBytes([]byte("this is not a zip file")); err == nil {
		t.Error("expected error opening non-ZIP data")
	}

	// A valid ZIP lacking [Content_Types].xml is not an Office package.
	p := New()
	p.SetPart("hello.txt", []byte("hi"))
	data, err := p.WriteBytes()
	if err != nil {
		t.Fatalf("WriteBytes: %v", err)
	}
	if _, err := OpenBytes(data); err == nil {
		t.Error("expected error for ZIP without [Content_Types].xml")
	}
}

func TestDeletePart(t *testing.T) {
	p := buildPackage(t)
	p.DeletePart("word/media/image1.png")

	if p.Has("word/media/image1.png") {
		t.Error("deleted part still reported present")
	}
	for _, n := range p.Names() {
		if n == "word/media/image1.png" {
			t.Error("deleted part still listed in Names")
		}
	}
}

func TestClone(t *testing.T) {
	orig := buildPackage(t)
	clone := orig.Clone()

	clone.SetPart("word/document.xml", []byte("changed"))

	if bytes.Equal(orig.Part("word/document.xml"), clone.Part("word/document.xml")) {
		t.Error("modifying clone affected the original")
	}
}

func TestNamesWithPrefix(t *testing.T) {
	p := New()
	p.SetPart(ContentTypesPart, []byte(`<Types/>`))
	p.SetPart("ppt/slides/slide2.xml", []byte(`<b/>`))
	p.SetPart("ppt/slides/slide1.xml", []byte(`<a/>`))
	p.SetPart("ppt/presentation.xml", []byte(`<p/>`))

	got := p.NamesWithPrefix("ppt/slides/")
	want := []string{"ppt/slides/slide1.xml", "ppt/slides/slide2.xml"}

	if len(got) != len(want) {
		t.Fatalf("got %d names, want %d: %v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("index %d: got %s, want %s", i, got[i], want[i])
		}
	}
}

// TestExtractTextBlocksReassemblesSplitRuns covers the pitfall that motivated
// this helper: Word routinely splits one sentence across several runs.
func TestExtractTextBlocksReassemblesSplitRuns(t *testing.T) {
	doc := []byte(`<w:document><w:body>
		<w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space="preserve"> </w:t></w:r><w:r><w:t>World</w:t></w:r></w:p>
		<w:p><w:r><w:t>Second</w:t></w:r></w:p>
	</w:body></w:document>`)

	got := ExtractTextBlocks(doc, "p", "t")

	want := []string{"Hello World", "Second"}
	if len(got) != len(want) {
		t.Fatalf("got %d paragraphs %q, want %d", len(got), got, len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("paragraph %d: got %q, want %q", i, got[i], want[i])
		}
	}
}

func TestExtractTextBlocksKeepsEmptyParagraphs(t *testing.T) {
	doc := []byte(`<w:body><w:p><w:r><w:t>A</w:t></w:r></w:p><w:p/><w:p><w:r><w:t>B</w:t></w:r></w:p></w:body>`)

	got := ExtractTextBlocks(doc, "p", "t")
	if len(got) != 3 {
		t.Fatalf("got %d paragraphs %q, want 3 (blank one preserved)", len(got), got)
	}
	if got[1] != "" {
		t.Errorf("expected empty middle paragraph, got %q", got[1])
	}
}

func TestExtractTextIgnoresNamespacePrefix(t *testing.T) {
	// PowerPoint uses <a:t> where Word uses <w:t>; both must match "t".
	doc := []byte(`<p:sld><a:p><a:r><a:t>Slide text</a:t></a:r></a:p></p:sld>`)

	if got := ExtractText(doc, "t"); got != "Slide text" {
		t.Errorf("got %q, want %q", got, "Slide text")
	}
}

func TestEscapeXMLText(t *testing.T) {
	got := EscapeXMLText(`a < b & c > d "quoted"`)
	for _, forbidden := range []string{"<", ">", "&\"", "& "} {
		if strings.Contains(got, forbidden) {
			t.Errorf("escaped output still contains %q: %s", forbidden, got)
		}
	}
	if !strings.Contains(got, "&lt;") || !strings.Contains(got, "&amp;") {
		t.Errorf("expected escaped entities, got %s", got)
	}
}
