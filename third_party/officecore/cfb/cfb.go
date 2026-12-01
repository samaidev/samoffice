// Package cfb provides read-only access to OLE2 Compound File Binary
// containers, the storage format underpinning the legacy Office formats
// .doc, .xls and .ppt.
//
// A compound file is essentially a filesystem inside a single file: it holds
// named streams arranged in a directory tree. Each legacy Office format keeps
// its content in well-known streams — "WordDocument" for Word, "Workbook" for
// Excel, "PowerPoint Document" for PowerPoint — and this package's job is to
// hand those streams to the format-specific parsers layered above it.
//
// Access is deliberately read-only. Rewriting a compound file without
// corrupting the undocumented structures real-world Office files contain is
// not practical, which is why legacy formats are read-only throughout this
// project. See officecore.ErrReadOnlyFormat.
package cfb

import (
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/richardlehane/mscfb"
)

// Container is an opened OLE2 compound file with all of its streams read into
// memory.
//
// Legacy Office documents are small by modern standards and their parsers
// need random access across several streams at once, so reading eagerly is
// both simpler and faster than seeking repeatedly.
type Container struct {
	// streams maps a stream name to its full contents.
	streams map[string][]byte

	// paths maps a slash-joined full path to its contents, disambiguating
	// same-named streams living in different storages.
	paths map[string][]byte

	// names lists stream names in directory order.
	names []string
}

// Open reads the compound file at path.
func Open(path string) (*Container, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("cfb: open %s: %w", path, err)
	}
	defer f.Close()

	return OpenReader(f)
}

// OpenReader reads a compound file from ra.
func OpenReader(ra io.ReaderAt) (*Container, error) {
	doc, err := mscfb.New(ra)
	if err != nil {
		return nil, fmt.Errorf("cfb: not a valid compound file: %w", err)
	}

	c := &Container{
		streams: make(map[string][]byte),
		paths:   make(map[string][]byte),
	}

	for entry, err := doc.Next(); err == nil; entry, err = doc.Next() {
		// Zero-size entries are storages (directories) rather than streams.
		if entry.Size <= 0 {
			continue
		}

		data := make([]byte, entry.Size)
		n, readErr := io.ReadFull(entry, data)
		if readErr != nil && readErr != io.ErrUnexpectedEOF && readErr != io.EOF {
			return nil, fmt.Errorf("cfb: read stream %s: %w", entry.Name, readErr)
		}
		data = data[:n]

		full := fullPath(entry)
		c.paths[full] = data

		// The first entry with a given bare name wins. Duplicates are rare
		// and callers needing precision can use StreamAtPath.
		if _, exists := c.streams[entry.Name]; !exists {
			c.streams[entry.Name] = data
			c.names = append(c.names, entry.Name)
		}
	}

	if len(c.streams) == 0 {
		return nil, fmt.Errorf("cfb: compound file contains no streams")
	}

	return c, nil
}

// Stream returns the contents of the named stream and whether it exists.
//
// Names are matched exactly, including case. Legacy Office stream names are
// fixed by their respective specifications, so callers should use the
// documented spellings such as "WordDocument" or "PowerPoint Document".
func (c *Container) Stream(name string) ([]byte, bool) {
	data, ok := c.streams[name]
	return data, ok
}

// StreamAtPath returns the contents of a stream identified by its full path
// within the compound file, using "/" as separator.
func (c *Container) StreamAtPath(path string) ([]byte, bool) {
	data, ok := c.paths[path]
	return data, ok
}

// MustStream returns the contents of the named stream, or an error naming the
// streams that are present. The error text is aimed at diagnosing files that
// are not the format the caller expected.
func (c *Container) MustStream(name string) ([]byte, error) {
	data, ok := c.streams[name]
	if !ok {
		return nil, fmt.Errorf("cfb: stream %q not found (available: %s)",
			name, strings.Join(c.names, ", "))
	}
	return data, nil
}

// Names returns the names of all streams, in directory order.
func (c *Container) Names() []string {
	out := make([]string, len(c.names))
	copy(out, c.names)
	return out
}

// Has reports whether the named stream exists.
func (c *Container) Has(name string) bool {
	_, ok := c.streams[name]
	return ok
}

// fullPath builds a slash-separated path for a directory entry.
func fullPath(f *mscfb.File) string {
	if len(f.Path) == 0 {
		return f.Name
	}
	return strings.Join(f.Path, "/") + "/" + f.Name
}
