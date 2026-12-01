package ooxml

import (
	"encoding/xml"
	"io"
	"strings"
)

// ExtractText returns the concatenated character data of every element in the
// document whose name matches one of wanted, in document order.
//
// Element names are matched on local name only, so namespace prefixes are
// irrelevant: "t" matches <w:t>, <a:t> and a bare <t> alike. This is
// deliberate, since OOXML producers vary in the prefixes they emit.
//
// This is the low-level primitive behind text extraction. It makes no attempt
// to group results, so callers wanting paragraph structure should use
// ExtractTextBlocks or a format-specific walker instead.
func ExtractText(doc []byte, wanted ...string) string {
	var sb strings.Builder
	want := nameSet(wanted)

	dec := xml.NewDecoder(strings.NewReader(string(doc)))
	depth := 0

	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			// Return what was gathered rather than failing outright:
			// partial text from a slightly malformed part is more useful
			// than nothing.
			break
		}

		switch t := tok.(type) {
		case xml.StartElement:
			if want[t.Name.Local] {
				depth++
			}
		case xml.EndElement:
			if want[t.Name.Local] && depth > 0 {
				depth--
			}
		case xml.CharData:
			if depth > 0 {
				sb.Write(t)
			}
		}
	}

	return sb.String()
}

// ExtractTextBlocks returns the text of each block element in document order,
// where a block is an element whose local name is blockName and its text is
// the concatenation of all textName descendants within it.
//
// This correctly handles the single most common pitfall in OOXML text
// extraction: a single logical paragraph is routinely split across many run
// elements. Word does this whenever formatting changes, spell-check state
// changes, or a revision mark is present, so a naive one-text-element-per-line
// approach shreds ordinary sentences into fragments. Grouping by the enclosing
// block reassembles them.
//
// For Word, call ExtractTextBlocks(doc, "p", "t").
// For PowerPoint, call ExtractTextBlocks(doc, "p", "t") on a slide part.
//
// Blocks containing no text yield an empty string, preserving blank
// paragraphs so that positional indexes stay meaningful.
func ExtractTextBlocks(doc []byte, blockName, textName string) []string {
	var blocks []string
	var current strings.Builder

	dec := xml.NewDecoder(strings.NewReader(string(doc)))

	inBlock := false
	blockDepth := 0
	textDepth := 0

	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}

		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case blockName:
				if inBlock {
					// Nested block: count depth so the matching end tag
					// does not terminate the outer block prematurely.
					blockDepth++
				} else {
					inBlock = true
					blockDepth = 1
					current.Reset()
				}
			case textName:
				if inBlock {
					textDepth++
				}
			}

		case xml.EndElement:
			switch t.Name.Local {
			case blockName:
				if inBlock {
					blockDepth--
					if blockDepth == 0 {
						blocks = append(blocks, current.String())
						current.Reset()
						inBlock = false
					}
				}
			case textName:
				if textDepth > 0 {
					textDepth--
				}
			}

		case xml.CharData:
			if inBlock && textDepth > 0 {
				current.Write(t)
			}
		}
	}

	return blocks
}

// EscapeXMLText escapes a string for use as XML character data.
//
// encoding/xml's EscapeText is used so that the result matches what the
// standard library's encoder would produce, including its handling of
// newlines and tabs.
func EscapeXMLText(s string) string {
	var sb strings.Builder
	// EscapeText only fails if the writer fails; strings.Builder never does.
	_ = xml.EscapeText(&sb, []byte(s))
	return sb.String()
}

// nameSet builds a lookup set from a list of element local names.
func nameSet(names []string) map[string]bool {
	m := make(map[string]bool, len(names))
	for _, n := range names {
		m[n] = true
	}
	return m
}
