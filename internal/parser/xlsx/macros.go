package xlsx

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strings"
	"unicode/utf16"

	"golang.org/x/text/encoding/simplifiedchinese"
)

// macroJSON 存放在 xlsx/xlsm 的自定义部件 customXml/samoffice-macros.json 中。
// Lang 为空或 "js" 表示 SamOffice 的 JS 宏；"vba" 表示 VBA 源码（由 JS 引擎解释执行）。
type macroJSON struct {
	ID   string `json:"id,omitempty"`
	Name string `json:"name"`
	Lang string `json:"lang,omitempty"`
	Code string `json:"code"`
}

const macrosPartName = "customXml/samoffice-macros.json"

// readMacrosFromZip 读取自定义宏部件；并尝试从 xl/vbaProject.bin 提取 VBA 模块源码。
// 返回宏列表（自定义宏优先，VBA 模块补充未重名的）和 vbaProject.bin 的 base64（用于保存回写）。
func readMacrosFromZip(data []byte) ([]macroJSON, string) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, ""
	}
	var macros []macroJSON
	var vba []byte
	for _, f := range zr.File {
		switch strings.ToLower(f.Name) {
		case strings.ToLower(macrosPartName):
			if rc, err := f.Open(); err == nil {
				raw, _ := io.ReadAll(rc)
				rc.Close()
				var list []macroJSON
				if json.Unmarshal(raw, &list) == nil {
					macros = append(macros, list...)
				}
			}
		case "xl/vbaproject.bin":
			if rc, err := f.Open(); err == nil {
				vba, _ = io.ReadAll(rc)
				rc.Close()
			}
		}
	}
	if len(vba) > 0 {
		seen := map[string]bool{}
		for _, m := range macros {
			seen[strings.ToLower(m.Name)] = true
		}
		for _, m := range extractVbaMacros(vba) {
			if !seen[strings.ToLower(m.Name)] {
				macros = append(macros, m)
				seen[strings.ToLower(m.Name)] = true
			}
		}
	}
	b64 := ""
	if len(vba) > 0 {
		b64 = base64.StdEncoding.EncodeToString(vba)
	}
	return macros, b64
}

// injectMacrosToZip 在 excelize 生成的工作簿 zip 上追加宏部件，并（如有）回写 vbaProject.bin。
func injectMacrosToZip(out []byte, macros []macroJSON, vbaB64 string) ([]byte, error) {
	var vba []byte
	if vbaB64 != "" {
		if b, err := base64.StdEncoding.DecodeString(vbaB64); err == nil {
			vba = b
		}
	}
	if len(macros) == 0 && len(vba) == 0 {
		return out, nil
	}
	zr, err := zip.NewReader(bytes.NewReader(out), int64(len(out)))
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	hasPart := false
	for _, f := range zr.File {
		name := f.Name
		lower := strings.ToLower(name)
		if lower == strings.ToLower(macrosPartName) || lower == "xl/vbaproject.bin" {
			hasPart = hasPart || lower == strings.ToLower(macrosPartName)
			continue
		}
		rc, err := f.Open()
		if err != nil {
			zw.Close()
			return nil, err
		}
		raw, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			zw.Close()
			return nil, err
		}
		switch lower {
		case "[content_types].xml":
			s := string(raw)
			var add string
			if len(macros) > 0 && !strings.Contains(s, "samoffice-macros.json") {
				add += `<Override PartName="/customXml/samoffice-macros.json" ContentType="application/json"/>`
			}
			if len(vba) > 0 && !strings.Contains(s, "vbaProject.bin") {
				add += `<Override PartName="/xl/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/>`
			}
			if add != "" {
				s = strings.Replace(s, "</Types>", add+"</Types>", 1)
			}
			raw = []byte(s)
		case "xl/_rels/workbook.xml.rels":
			s := string(raw)
			if len(vba) > 0 && !strings.Contains(s, "vbaProject.bin") {
				rel := `<Relationship Id="rIdSamVba1" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/>`
				s = strings.Replace(s, "</Relationships>", rel+"</Relationships>", 1)
				raw = []byte(s)
			}
		}
		w, err := zw.Create(name)
		if err != nil {
			zw.Close()
			return nil, err
		}
		if _, err := w.Write(raw); err != nil {
			zw.Close()
			return nil, err
		}
	}
	if len(macros) > 0 && !hasPart {
		js, _ := json.Marshal(macros)
		w, err := zw.Create(macrosPartName)
		if err != nil {
			zw.Close()
			return nil, err
		}
		if _, err := w.Write(js); err != nil {
			zw.Close()
			return nil, err
		}
	}
	if len(macros) > 0 && hasPart {
		// 源文件已有部件但被跳过：重写最新内容
		js, _ := json.Marshal(macros)
		w, err := zw.Create(macrosPartName)
		if err != nil {
			zw.Close()
			return nil, err
		}
		if _, err := w.Write(js); err != nil {
			zw.Close()
			return nil, err
		}
	}
	if len(vba) > 0 {
		w, err := zw.Create("xl/vbaProject.bin")
		if err != nil {
			zw.Close()
			return nil, err
		}
		if _, err := w.Write(vba); err != nil {
			zw.Close()
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// ---------------- MS-OVBA 解压 ----------------

func ovbaDecompress(data []byte) []byte {
	if len(data) == 0 || data[0] != 0x01 {
		return nil
	}
	// 简单实现：跳过 1 字节签名与首个 2 字节块头，把剩余字节当作连续的
	// “标志字节 + 8 个 token/字面量”流一直读到 EOF（本类 xlsm 生成器的写法）。
	// 若解出结果异常（含 NUL/缺少 Attribute 声明），再按标准分块长度解码。
	if out := ovbaDecodeChunked(data); out != nil && len(out) > 0 && looksLikeVba(out) {
		return out
	}
	return ovbaDecodeTokens(data, 3, len(data))
}

func looksLikeVba(b []byte) bool {
	if bytes.IndexByte(b, 0) >= 0 {
		return false
	}
	return bytes.Contains(b, []byte("Attribute VB_Name")) || bytes.Contains(bytes.ToLower(b), []byte("sub "))
}

// ovbaDecodeTokens 从 pos 开始按 MS-OVBA token 流解码到 limit。
func ovbaDecodeTokens(data []byte, pos, limit int) []byte {
	var out []byte
	for pos < limit {
		flags := data[pos]
		pos++
		for b := 0; b < 8; b++ {
			if pos >= limit {
				break
			}
			if flags&(1<<uint(b)) != 0 {
				if pos+2 > limit {
					return out
				}
				tok := binary.LittleEndian.Uint16(data[pos:])
				pos += 2
				off := int(tok>>12) + 1
				ln := int(tok&0x0FFF) + 3
				for i := 0; i < ln; i++ {
					src := len(out) - off
					if src < 0 {
						return out
					}
					out = append(out, out[src])
				}
			} else {
				out = append(out, data[pos])
				pos++
			}
		}
	}
	return out
}

func ovbaDecodeChunked(data []byte) []byte {
	pos := 1
	var out []byte
	for pos+2 <= len(data) {
		chunkStart := pos
		hdr := binary.LittleEndian.Uint16(data[pos:])
		pos += 2
		total := int(hdr&0x0FFF) + 3
		dataLen := total - 2
		if hdr&0x8000 == 0 {
			end := pos + dataLen
			if end > len(data) {
				end = len(data)
			}
			out = append(out, data[pos:end]...)
		} else {
			out = append(out, ovbaDecodeTokens(data, pos, minInt(pos+total, len(data)))...)
		}
		next := chunkStart + total
		if next <= chunkStart {
			break
		}
		pos = next
	}
	return out
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// ---------------- 最小 OLE 复合文档读取 ----------------

type cfbEntry struct {
	name   string
	typ    uint8
	start  uint32
	size   uint64
	parent int
}

type cfbFile struct {
	data       []byte
	sectorSize int
	miniSize   int
	fat        []uint32
	miniFat    []uint32
	dir        []cfbEntry
	miniStream []byte
	cutoff     uint64
}

func readCFB(data []byte) *cfbFile {
	if len(data) < 512 {
		return nil
	}
	c := &cfbFile{data: data}
	c.sectorSize = 1 << binary.LittleEndian.Uint16(data[30:])
	c.miniSize = 1 << binary.LittleEndian.Uint16(data[32:])
	c.cutoff = uint64(binary.LittleEndian.Uint32(data[56:]))
	numFAT := int(binary.LittleEndian.Uint32(data[44:]))
	firstDir := binary.LittleEndian.Uint32(data[48:])
	firstMiniFAT := binary.LittleEndian.Uint32(data[60:])
	numMiniFAT := int(binary.LittleEndian.Uint32(data[64:]))
	firstDIFAT := binary.LittleEndian.Uint32(data[68:])
	numDIFAT := int(binary.LittleEndian.Uint32(data[72:]))
	sec := func(id uint32) []byte {
		off := int(id+1) * c.sectorSize
		if off < 0 || off+c.sectorSize > len(data) {
			return nil
		}
		return data[off : off+c.sectorSize]
	}
	// DIFAT: 头部 109 项 + 链式 DIFAT 扇区
	var difat []uint32
	for i := 0; i < 109; i++ {
		v := binary.LittleEndian.Uint32(data[76+i*4:])
		if v < 0xFFFFFFFE {
			difat = append(difat, v)
		}
	}
	cur := firstDIFAT
	for i := 0; i < numDIFAT && cur < 0xFFFFFFFE; i++ {
		s := sec(cur)
		if s == nil {
			break
		}
		n := c.sectorSize/4 - 1
		for j := 0; j < n; j++ {
			v := binary.LittleEndian.Uint32(s[j*4:])
			if v < 0xFFFFFFFE {
				difat = append(difat, v)
			}
		}
		cur = binary.LittleEndian.Uint32(s[n*4:])
	}
	if len(difat) > numFAT && numFAT > 0 {
		difat = difat[:numFAT]
	}
	for _, fs := range difat {
		s := sec(fs)
		if s == nil {
			continue
		}
		for j := 0; j+4 <= len(s); j += 4 {
			c.fat = append(c.fat, binary.LittleEndian.Uint32(s[j:]))
		}
	}
	// 目录
	readChain := func(start uint32) []byte {
		var out []byte
		id := start
		seen := 0
		for id < 0xFFFFFFFA && seen < len(c.fat)+8 {
			s := sec(id)
			if s == nil {
				break
			}
			out = append(out, s...)
			if int(id) >= len(c.fat) {
				break
			}
			id = c.fat[id]
			seen++
		}
		return out
	}
	dirRaw := readChain(firstDir)
	for off := 0; off+128 <= len(dirRaw); off += 128 {
		ent := dirRaw[off : off+128]
		nameLen := int(binary.LittleEndian.Uint16(ent[64:]))
		if nameLen < 2 || nameLen > 64 {
			continue
		}
		u := make([]uint16, nameLen/2-1)
		for i := range u {
			u[i] = binary.LittleEndian.Uint16(ent[i*2:])
		}
		c.dir = append(c.dir, cfbEntry{
			name:  string(utf16.Decode(u)),
			typ:   ent[66],
			start: binary.LittleEndian.Uint32(ent[116:]),
			size:  uint64(binary.LittleEndian.Uint32(ent[120:])),
		})
	}
	// MiniFAT + 根 mini stream
	if numMiniFAT > 0 && firstMiniFAT < 0xFFFFFFFA {
		mf := readChain(firstMiniFAT)
		for j := 0; j+4 <= len(mf); j += 4 {
			c.miniFat = append(c.miniFat, binary.LittleEndian.Uint32(mf[j:]))
		}
	}
	for _, d := range c.dir {
		if d.typ == 5 {
			c.miniStream = readChain(d.start)
			break
		}
	}
	return c
}

func (c *cfbFile) readStream(name string) []byte {
	for _, d := range c.dir {
		if d.typ != 2 || !strings.EqualFold(d.name, name) {
			continue
		}
		if d.size < c.cutoff && len(c.miniFat) > 0 {
			var out []byte
			id := d.start
			for id < 0xFFFFFFFA && int(id) < len(c.miniFat) {
				off := int(id) * c.miniSize
				if off+c.miniSize > len(c.miniStream) {
					break
				}
				out = append(out, c.miniStream[off:off+c.miniSize]...)
				id = c.miniFat[id]
			}
			if uint64(len(out)) > d.size {
				out = out[:d.size]
			}
			return out
		}
		var out []byte
		id := d.start
		for id < 0xFFFFFFFA && int(id) < len(c.fat) {
			off := int(id+1) * c.sectorSize
			if off+c.sectorSize > len(c.data) {
				break
			}
			out = append(out, c.data[off:off+c.sectorSize]...)
			id = c.fat[id]
		}
		if uint64(len(out)) > d.size {
			out = out[:d.size]
		}
		return out
	}
	return nil
}

var vbaSubRe = regexp.MustCompile(`(?m)^\s*(?:Public\s+)?(?:Sub|Function)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(`)

// extractVbaMacros 从 vbaProject.bin 提取模块源码，按公开 Sub/Function 拆成宏条目
// （每个宏的 Code 保留整模块源码，运行时按名称调用）。
func extractVbaMacros(vba []byte) []macroJSON {
	cfb := readCFB(vba)
	if cfb == nil {
		return nil
	}
	var out []macroJSON
	for _, d := range cfb.dir {
		if d.typ != 2 {
			continue
		}
		low := strings.ToLower(d.name)
		if low == "dir" || low == "_vba_project" || strings.HasPrefix(low, "__srp_") || low == "project" || low == "projectwm" {
			continue
		}
		raw := cfb.readStream(d.name)
		src := ovbaDecompress(raw)
		if src == nil {
			continue
		}
		text, err := simplifiedchinese.GBK.NewDecoder().Bytes(src)
		if err != nil {
			continue
		}
		code := sanitizeVbaSource(string(text))
		if !strings.Contains(code, "Attribute VB_Name") && !strings.Contains(strings.ToLower(code), "sub ") {
			continue
		}
		// 只取公开入口（排除 Private 行）
		for _, line := range strings.Split(code, "\n") {
			trim := strings.TrimSpace(strings.TrimRight(line, "\r"))
			lowLine := strings.ToLower(trim)
			if strings.HasPrefix(lowLine, "private ") {
				continue
			}
			m := vbaSubRe.FindStringSubmatch(trim + "\n")
			if m == nil {
				continue
			}
			// 确认是完整行首的 Sub/Function 声明
			if !strings.HasPrefix(lowLine, "public sub") && !strings.HasPrefix(lowLine, "public function") &&
				!strings.HasPrefix(lowLine, "sub ") && !strings.HasPrefix(lowLine, "function ") {
				continue
			}
			out = append(out, macroJSON{Name: m[1], Lang: "vba", Code: code})
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// ensure fmt referenced
var _ = fmt.Sprintf

var cdblLineRe = regexp.MustCompile(`(?i)^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*CDbl\(`)

// sanitizeVbaSource 修复解码损坏的源码行（极长的重复嵌套表达式可能超出压缩流能力）。
// 含替换符/非法控制字符的代码行：若是 "X = CDbl(...)" 形式则改写为等价的安全表达式；
// 其他情况整行改为注释，保持行号不变，避免整段宏无法解析。
func sanitizeVbaSource(code string) string {
	lines := strings.Split(code, "\n")
	changed := false
	for i, line := range lines {
		bad := strings.ContainsRune(line, '\uFFFD')
		if !bad {
			for _, r := range line {
				if r < 0x20 && r != '\t' && r != '\r' {
					bad = true
					break
				}
			}
		}
		// 代码行（非注释）在字符串字面量之外出现非 ASCII 字符 → 解码损坏
		if !bad && !strings.HasPrefix(strings.TrimSpace(line), "'") {
			inStr := false
			for _, r := range line {
				if r == '"' {
					inStr = !inStr
					continue
				}
				if !inStr && r > 127 {
					bad = true
					break
				}
			}
		}
		if !bad {
			continue
		}
		changed = true
		trim := strings.TrimSpace(strings.TrimRight(line, "\r"))
		if m := cdblLineRe.FindStringSubmatch(trim); m != nil {
			lines[i] = m[2] + ` = CDbl(Replace(Replace(s, ",", ""), " ", ""))`
		} else {
			lines[i] = "' [源码损坏已跳过]"
		}
	}
	if !changed {
		return code
	}
	return strings.Join(lines, "\n")
}
