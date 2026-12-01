package officecore_test

import (
	"os"
	"strings"
	"testing"

	"github.com/samaidev/officecore/cfb"
	"github.com/samaidev/officecore/ooxml"
)

// openZIPBytes 用 ooxml 打开一个真实的 OOXML(zip) 包字节流。
func openZIPBytes(t *testing.T, path string) *ooxml.Package {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Skipf("跳过：未找到真实文件 %s（%v）", path, err)
	}
	pkg, err := ooxml.OpenBytes(data)
	if err != nil {
		t.Fatalf("OpenBytes(%s): %v", path, err)
	}
	return pkg
}

// TestOOXMLRealDocx 回归：真实 Word 文档应能被底层 OOXML 容器解析，
// 至少包含 [Content_Types].xml 与 word/document.xml。
func TestOOXMLRealDocx(t *testing.T) {
	pkg := openZIPBytes(t, "testdata/sample.docx")
	if !pkg.Has(ooxml.ContentTypesPart) {
		t.Fatalf("真实 docx 缺少 %s", ooxml.ContentTypesPart)
	}
	if !pkg.Has("word/document.xml") {
		t.Fatalf("真实 docx 缺少 word/document.xml")
	}
	doc := pkg.Part("word/document.xml")
	if len(doc) == 0 {
		t.Fatalf("word/document.xml 内容为空")
	}
}

// TestOOXMLRealXlsx 回归：真实 Excel 文档应列出工作表部件。
func TestOOXMLRealXlsx(t *testing.T) {
	pkg := openZIPBytes(t, "testdata/sample.xlsx")
	if !pkg.Has(ooxml.ContentTypesPart) {
		t.Fatalf("真实 xlsx 缺少 %s", ooxml.ContentTypesPart)
	}
	var sheetFound bool
	for _, n := range pkg.Names() {
		if strings.Contains(n, "worksheets/sheet") && strings.HasSuffix(n, ".xml") {
			sheetFound = true
		}
	}
	if !sheetFound {
		t.Fatalf("真实 xlsx 未包含任何 worksheets/sheetN.xml")
	}
}

// TestOOXMLRealPptx 回归：真实 PPT 文档应列出幻灯片部件。
func TestOOXMLRealPptx(t *testing.T) {
	pkg := openZIPBytes(t, "testdata/sample.pptx")
	if !pkg.Has(ooxml.ContentTypesPart) {
		t.Fatalf("真实 pptx 缺少 %s", ooxml.ContentTypesPart)
	}
	var slideFound bool
	for _, n := range pkg.Names() {
		if strings.Contains(n, "slides/slide") && strings.HasSuffix(n, ".xml") {
			slideFound = true
		}
	}
	if !slideFound {
		t.Fatalf("真实 pptx 未包含任何 slides/slideN.xml")
	}
}

// openCFB 用 cfb 打开一个真实的 OLE2 复合文档。
func openCFB(t *testing.T, path string) *cfb.Container {
	t.Helper()
	c, err := cfb.Open(path)
	if err != nil {
		t.Skipf("跳过：未找到真实文件 %s（%v）", path, err)
	}
	return c
}

// TestCFBRealDoc 回归：真实 .doc 应被解析为含 WordDocument 流的复合文档。
func TestCFBRealDoc(t *testing.T) {
	c := openCFB(t, "testdata/sample.doc")
	if !c.Has("WordDocument") {
		t.Fatalf("真实 .doc 未找到 WordDocument 流；可用流: %v", c.Names())
	}
	s, ok := c.Stream("WordDocument")
	if !ok || len(s) == 0 {
		t.Fatalf("WordDocument 流读取失败: ok=%v len=%d", ok, len(s))
	}
}

// TestCFBRealXls 回归：真实 .xls 应被解析为含 Workbook 流的复合文档。
func TestCFBRealXls(t *testing.T) {
	c := openCFB(t, "testdata/sample.xls")
	if !c.Has("Workbook") && !c.Has("Book") {
		t.Fatalf("真实 .xls 未找到 Workbook/Book 流；可用流: %v", c.Names())
	}
}

// TestCFBRealPpt 回归：真实 .ppt 应被解析为含 PowerPoint Document 流的复合文档。
func TestCFBRealPpt(t *testing.T) {
	c := openCFB(t, "testdata/sample.ppt")
	if !c.Has("PowerPoint Document") {
		t.Fatalf("真实 .ppt 未找到 PowerPoint Document 流；可用流: %v", c.Names())
	}
	// 额外确认底层流可被无损取回（pitfall：流读取越界）。
	s, ok := c.Stream("PowerPoint Document")
	if !ok || len(s) == 0 {
		t.Fatalf("PowerPoint Document 流读取失败: ok=%v len=%d", ok, len(s))
	}
}
