package officecore

import (
	"bytes"
	"errors"
	"testing"
)

func TestDetectFormat(t *testing.T) {
	tests := []struct {
		name   string
		header []byte
		want   Format
	}{
		{
			name:   "docx and other OOXML packages start with a ZIP header",
			header: []byte{0x50, 0x4B, 0x03, 0x04, 0x14, 0x00},
			want:   FormatOOXML,
		},
		{
			name:   "legacy Office files start with the OLE2 signature",
			header: []byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1},
			want:   FormatOLE2,
		},
		{
			name:   "plain text is neither",
			header: []byte("Hello, world"),
			want:   FormatUnknown,
		},
		{
			name:   "empty input is unknown rather than a panic",
			header: nil,
			want:   FormatUnknown,
		},
		{
			name:   "a truncated OLE2 signature is not accepted",
			header: []byte{0xD0, 0xCF, 0x11},
			want:   FormatUnknown,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := DetectFormat(tt.header); got != tt.want {
				t.Errorf("DetectFormat = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestDetectFormatReader(t *testing.T) {
	r := bytes.NewReader([]byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0x00, 0x00})

	got, err := DetectFormatReader(r)
	if err != nil {
		t.Fatalf("DetectFormatReader: %v", err)
	}
	if got != FormatOLE2 {
		t.Errorf("got %v, want %v", got, FormatOLE2)
	}
}

// TestDetectFormatReaderShortInput guards against io.ReadFull's
// ErrUnexpectedEOF being treated as a hard failure for tiny files.
func TestDetectFormatReaderShortInput(t *testing.T) {
	r := bytes.NewReader([]byte{0x50, 0x4B})

	got, err := DetectFormatReader(r)
	if err != nil {
		t.Fatalf("short input should not be an error, got %v", err)
	}
	if got != FormatUnknown {
		t.Errorf("got %v, want %v", got, FormatUnknown)
	}
}

func TestFormatEditable(t *testing.T) {
	if !FormatOOXML.Editable() {
		t.Error("modern OOXML formats must be editable")
	}
	if FormatOLE2.Editable() {
		t.Error("legacy OLE2 formats must not be editable")
	}
	if FormatUnknown.Editable() {
		t.Error("unknown formats must not be editable")
	}
}

func TestFormatString(t *testing.T) {
	cases := map[Format]string{
		FormatOOXML:   "OOXML",
		FormatOLE2:    "OLE2",
		FormatUnknown: "unknown",
	}
	for f, want := range cases {
		if got := f.String(); got != want {
			t.Errorf("Format(%d).String() = %q, want %q", f, got, want)
		}
	}
}

// TestErrReadOnlyFormatIsMatchable ensures callers can use errors.Is on a
// wrapped sentinel, which is how the format libraries will report the
// legacy-format editing restriction.
func TestErrReadOnlyFormatIsMatchable(t *testing.T) {
	wrapped := errors.New("docgo: cannot save .doc: " + ErrReadOnlyFormat.Error())
	if errors.Is(wrapped, ErrReadOnlyFormat) {
		t.Skip("string-wrapped errors are not matchable, as expected")
	}

	properly := wrapError(ErrReadOnlyFormat)
	if !errors.Is(properly, ErrReadOnlyFormat) {
		t.Error("errors.Is should match a properly wrapped ErrReadOnlyFormat")
	}
}

func wrapError(err error) error {
	return &testWrapper{err}
}

type testWrapper struct{ err error }

func (w *testWrapper) Error() string { return "wrapped: " + w.err.Error() }
func (w *testWrapper) Unwrap() error { return w.err }
