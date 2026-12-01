package cfb

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
)

// Compound file layout constants used to build the synthetic test fixture.
const (
	sectorSize    = 512
	dirEntrySize  = 128
	endOfChain    = 0xFFFFFFFE
	freeSect      = 0xFFFFFFFF
	fatSect       = 0xFFFFFFFD
	streamTypeRoot   = 5
	streamTypeStream = 2
	colorBlack       = 1
	noStream         = 0xFFFFFFFF
	miniStreamCutoff = 4096
)

// buildCFB assembles a minimal but structurally valid OLE2 compound file
// containing the given streams.
//
// Building the fixture in Go rather than shipping a binary keeps the test
// self-contained and makes the format's layout explicit. Streams are sized
// above the mini-stream cutoff so they live in ordinary sectors, which keeps
// the construction straightforward.
func buildCFB(t *testing.T, streams map[string][]byte) []byte {
	t.Helper()

	names := make([]string, 0, len(streams))
	for n := range streams {
		names = append(names, n)
	}
	// Deterministic ordering keeps test output stable.
	for i := 0; i < len(names); i++ {
		for j := i + 1; j < len(names); j++ {
			if names[j] < names[i] {
				names[i], names[j] = names[j], names[i]
			}
		}
	}

	// Pad every stream past the mini-stream cutoff so all data sits in
	// regular sectors.
	padded := make(map[string][]byte, len(streams))
	for n, d := range streams {
		if len(d) < miniStreamCutoff {
			buf := make([]byte, miniStreamCutoff+len(d))
			copy(buf, d)
			padded[n] = buf
		} else {
			padded[n] = d
		}
	}

	// Sector 0 holds the FAT, sector 1 the directory, streams follow.
	var streamSectors []uint32
	var streamData [][]byte
	next := uint32(2)
	sectorOf := make(map[string]uint32, len(names))
	countOf := make(map[string]uint32, len(names))

	for _, n := range names {
		d := padded[n]
		nSec := uint32((len(d) + sectorSize - 1) / sectorSize)
		sectorOf[n] = next
		countOf[n] = nSec
		for i := uint32(0); i < nSec; i++ {
			streamSectors = append(streamSectors, next+i)
			start := int(i) * sectorSize
			end := start + sectorSize
			chunk := make([]byte, sectorSize)
			if start < len(d) {
				if end > len(d) {
					end = len(d)
				}
				copy(chunk, d[start:end])
			}
			streamData = append(streamData, chunk)
		}
		next += nSec
	}

	totalSectors := int(next)

	// --- Header ---
	header := make([]byte, sectorSize)
	copy(header, []byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1})
	binary.LittleEndian.PutUint16(header[24:], 0x003E) // minor version
	binary.LittleEndian.PutUint16(header[26:], 0x0003) // major version 3
	binary.LittleEndian.PutUint16(header[28:], 0xFFFE) // little-endian marker
	binary.LittleEndian.PutUint16(header[30:], 9)      // sector shift: 2^9 = 512
	binary.LittleEndian.PutUint16(header[32:], 6)      // mini sector shift
	binary.LittleEndian.PutUint32(header[44:], 1)      // one FAT sector
	binary.LittleEndian.PutUint32(header[48:], 1)      // directory starts at sector 1
	binary.LittleEndian.PutUint32(header[56:], miniStreamCutoff)
	binary.LittleEndian.PutUint32(header[60:], endOfChain) // no mini FAT
	binary.LittleEndian.PutUint32(header[64:], 0)
	binary.LittleEndian.PutUint32(header[68:], endOfChain) // no DIFAT extension
	binary.LittleEndian.PutUint32(header[72:], 0)

	// DIFAT array: first entry points at the FAT sector, rest free.
	binary.LittleEndian.PutUint32(header[76:], 0)
	for i := 1; i < 109; i++ {
		binary.LittleEndian.PutUint32(header[76+i*4:], freeSect)
	}

	// --- FAT ---
	fat := make([]byte, sectorSize)
	entries := sectorSize / 4
	for i := 0; i < entries; i++ {
		binary.LittleEndian.PutUint32(fat[i*4:], freeSect)
	}
	binary.LittleEndian.PutUint32(fat[0:], fatSect)     // sector 0 is the FAT
	binary.LittleEndian.PutUint32(fat[4:], endOfChain)  // directory chain ends

	// Chain each stream's sectors together.
	for _, n := range names {
		start := sectorOf[n]
		cnt := countOf[n]
		for i := uint32(0); i < cnt; i++ {
			sec := start + i
			if i == cnt-1 {
				binary.LittleEndian.PutUint32(fat[sec*4:], endOfChain)
			} else {
				binary.LittleEndian.PutUint32(fat[sec*4:], sec+1)
			}
		}
	}

	// --- Directory ---
	dir := make([]byte, sectorSize)
	writeDirEntry(dir[0:], "Root Entry", streamTypeRoot, noStream, noStream, firstChildIndex(len(names)), endOfChain, 0)

	for i, n := range names {
		off := (i + 1) * dirEntrySize
		if off+dirEntrySize > len(dir) {
			t.Fatalf("test fixture supports at most %d streams", sectorSize/dirEntrySize-1)
		}
		left, right := uint32(noStream), uint32(noStream)
		// Build a degenerate right-leaning tree: each entry points to the
		// next as its right sibling. mscfb walks this fine.
		if i+1 < len(names) {
			right = uint32(i + 2)
		}
		writeDirEntry(dir[off:], n, streamTypeStream, left, right, noStream,
			sectorOf[n], uint64(len(padded[n])))
	}

	// --- Assemble ---
	var buf bytes.Buffer
	buf.Write(header)
	buf.Write(fat)
	buf.Write(dir)
	for _, s := range streamData {
		buf.Write(s)
	}

	_ = totalSectors
	return buf.Bytes()
}

// firstChildIndex returns the root's child pointer for the given stream count.
func firstChildIndex(n int) uint32 {
	if n == 0 {
		return noStream
	}
	return 1
}

// writeDirEntry fills a 128-byte directory entry.
func writeDirEntry(b []byte, name string, entryType byte, left, right, child, startSector uint32, size uint64) {
	// Name is UTF-16LE and NUL-terminated.
	u16 := make([]byte, 0, 64)
	for _, r := range name {
		u16 = append(u16, byte(r), byte(r>>8))
	}
	u16 = append(u16, 0, 0)
	copy(b[0:64], u16)
	binary.LittleEndian.PutUint16(b[64:], uint16(len(u16)))

	b[66] = entryType
	b[67] = colorBlack
	binary.LittleEndian.PutUint32(b[68:], left)
	binary.LittleEndian.PutUint32(b[72:], right)
	binary.LittleEndian.PutUint32(b[76:], child)
	binary.LittleEndian.PutUint32(b[116:], startSector)
	binary.LittleEndian.PutUint64(b[120:], size)
}

func TestOpenReaderExtractsStreams(t *testing.T) {
	want := map[string][]byte{
		"WordDocument": []byte("word content here"),
		"SummaryInfo":  []byte("summary"),
	}
	raw := buildCFB(t, want)

	c, err := OpenReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("OpenReader: %v", err)
	}

	for name, expect := range want {
		got, ok := c.Stream(name)
		if !ok {
			t.Errorf("stream %q missing (available: %v)", name, c.Names())
			continue
		}
		if !bytes.HasPrefix(got, expect) {
			t.Errorf("stream %q: got prefix %q, want %q", name, truncate(got, 32), expect)
		}
	}
}

func TestHasAndNames(t *testing.T) {
	c, err := OpenReader(bytes.NewReader(buildCFB(t, map[string][]byte{
		"Workbook": []byte("excel data"),
	})))
	if err != nil {
		t.Fatalf("OpenReader: %v", err)
	}

	if !c.Has("Workbook") {
		t.Error("Has should report the Workbook stream as present")
	}
	if c.Has("NoSuchStream") {
		t.Error("Has should report an absent stream as missing")
	}
	if len(c.Names()) == 0 {
		t.Error("Names should list at least one stream")
	}
}

// TestMustStreamErrorLists the available streams, since the usual cause of
// failure is opening a file of a different legacy format than expected.
func TestMustStreamErrorMentionsAvailable(t *testing.T) {
	c, err := OpenReader(bytes.NewReader(buildCFB(t, map[string][]byte{
		"Workbook": []byte("excel data"),
	})))
	if err != nil {
		t.Fatalf("OpenReader: %v", err)
	}

	_, err = c.MustStream("PowerPoint Document")
	if err == nil {
		t.Fatal("expected an error for a missing stream")
	}
	if !strings.Contains(err.Error(), "Workbook") {
		t.Errorf("error should name the available streams, got: %v", err)
	}
}

func TestOpenReaderRejectsNonCFB(t *testing.T) {
	if _, err := OpenReader(bytes.NewReader([]byte("PK\x03\x04 this is a zip"))); err == nil {
		t.Error("expected an error when opening a ZIP as a compound file")
	}
	if _, err := OpenReader(bytes.NewReader(nil)); err == nil {
		t.Error("expected an error when opening empty input")
	}
}

func truncate(b []byte, n int) string {
	if len(b) > n {
		return string(b[:n]) + "..."
	}
	return string(b)
}
