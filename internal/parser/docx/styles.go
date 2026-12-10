// styles.go —— word/styles.xml 解析（round74）。
//
// 中文 Word 文档常用自定义 styleId（如 "1"/"a7"/"aff3"），真正的样式名
// （"heading 1"、"toc 2"…）与大纲级别只存在于 styles.xml。旧实现只按
// styleId == "Heading1" 判标题，导致这类文档的标题、目录层级、字体字号
// 全部丢失。本文件解析样式表，供段落解析时回填样式属性与标题级别。
package docx

import (
	"archive/zip"
	"encoding/xml"
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/zai/samoffice/internal/core"
)

// styleDef 是样式表中的一条段落样式（已展开 basedOn 继承后的有效值）。
type styleDef struct {
	Name        string
	OutlineLvl  int // -1 = 未设置
	Bold        *bool
	Italic      *bool
	Under       *bool
	Strike      *bool
	Font        string
	FontSize    float64 // pt
	Color       string
	Align       string
	SpaceBefore float64 // pt
	SpaceAfter  float64 // pt
	Line        float64 // 原始 w:line
	LineRule    string
	IndentLeft  float64 // 字符（*Chars 优先）或 twips/240
	IndentRight float64
	FirstLine   float64
	Hanging     float64
	KeepNext    bool
	NumID       int
	Ilvl        int
}

type rawStyle struct {
	styleDef
	ID      string
	BasedOn string
	Default bool
}

type docStyles struct {
	byID        map[string]*rawStyle
	defaultPara string
	defFontSize float64 // pt（docDefaults）
	tableStyles map[string]*tableStyleDef
}

// parseDocStyles 解析 word/styles.xml；缺失或损坏时返回空表（调用方按 nil 处理）。
func parseDocStyles(files map[string]*zip.File) *docStyles {
	s := &docStyles{byID: map[string]*rawStyle{}, defFontSize: 0, tableStyles: parseTableStyles(files)}
	f, ok := files["word/styles.xml"]
	if !ok {
		return s
	}
	rc, err := f.Open()
	if err != nil {
		return s
	}
	defer rc.Close()
	dec := xml.NewDecoder(rc)
	dec.Strict = false

	var cur *rawStyle
	inStyle, inPPr, inRPr, inNumPr := false, false, false, false
	inDefRPr := false
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "style":
				typ, id, isDefault := "", "", false
				for _, a := range t.Attr {
					switch a.Name.Local {
					case "type":
						typ = a.Value
					case "styleId":
						id = a.Value
					case "default":
						isDefault = a.Value == "1" || strings.EqualFold(a.Value, "true")
					}
				}
				if typ == "paragraph" && id != "" {
					cur = &rawStyle{styleDef: styleDef{OutlineLvl: -1}, ID: id, Default: isDefault}
					inStyle = true
					if isDefault && s.defaultPara == "" {
						s.defaultPara = id
					}
				}
			case "pPr":
				if inStyle {
					inPPr = true
				}
			case "rPr":
				if inStyle {
					inRPr = true
				} else {
					inDefRPr = true
				}
			case "numPr":
				if inPPr {
					inNumPr = true
				}
			case "name":
				if inStyle && cur != nil {
					cur.Name = attrVal(t, "val")
				}
			case "basedOn":
				if inStyle && cur != nil {
					cur.BasedOn = attrVal(t, "val")
				}
			case "outlineLvl":
				if inStyle && cur != nil {
					if v, e := strconv.Atoi(attrVal(t, "val")); e == nil {
						cur.OutlineLvl = v
					}
				}
			case "jc":
				if inStyle && cur != nil && inPPr {
					cur.Align = attrVal(t, "val")
				}
			case "spacing":
				if inStyle && cur != nil && inPPr {
					for _, a := range t.Attr {
						fv, _ := strconv.ParseFloat(a.Value, 64)
						switch a.Name.Local {
						case "before":
							cur.SpaceBefore = fv / 20
						case "after":
							cur.SpaceAfter = fv / 20
						case "line":
							cur.Line = fv
						case "lineRule":
							cur.LineRule = a.Value
						}
					}
				}
			case "ind":
				if inStyle && cur != nil && inPPr {
					var leftCh, firstCh, hangCh float64
					var leftTw, rightTw, firstTw, hangTw float64
					for _, a := range t.Attr {
						fv, _ := strconv.ParseFloat(a.Value, 64)
						switch a.Name.Local {
						case "leftChars":
							leftCh = fv
						case "firstLineChars":
							firstCh = fv
						case "hangingChars":
							hangCh = fv
						case "left":
							leftTw = fv
						case "right":
							rightTw = fv
						case "firstLine":
							firstTw = fv
						case "hanging":
							hangTw = fv
						}
					}
					if leftCh != 0 {
						cur.IndentLeft = leftCh / 100
					} else if leftTw != 0 {
						cur.IndentLeft = leftTw / 240
					}
					if rightTw != 0 {
						cur.IndentRight = rightTw / 240
					}
					if firstCh != 0 {
						cur.FirstLine = firstCh / 100
					} else if firstTw != 0 {
						cur.FirstLine = firstTw / 240
					}
					if hangCh != 0 {
						cur.Hanging = hangCh / 100
					} else if hangTw != 0 {
						cur.Hanging = hangTw / 240
					}
				}
			case "keepNext":
				if inStyle && cur != nil && inPPr {
					v := attrVal(t, "val")
					cur.KeepNext = v == "" || v == "1" || v == "true"
				}
			case "ilvl":
				if inNumPr && cur != nil {
					if v, e := strconv.Atoi(attrVal(t, "val")); e == nil {
						cur.Ilvl = v
					}
				}
			case "numId":
				if inNumPr && cur != nil {
					if v, e := strconv.Atoi(attrVal(t, "val")); e == nil {
						cur.NumID = v
					}
				}
			case "b", "i", "u", "strike":
				if cur != nil && inRPr {
					on := onOffVal(t)
					switch t.Name.Local {
					case "b":
						cur.Bold = &on
					case "i":
						cur.Italic = &on
					case "u":
						cur.Under = &on
					case "strike":
						cur.Strike = &on
					}
				}
			case "color":
				if cur != nil && inRPr {
					v := attrVal(t, "val")
					if v != "" && !strings.EqualFold(v, "auto") {
						if !strings.HasPrefix(v, "#") {
							v = "#" + v
						}
						cur.Color = v
					}
				}
			case "sz":
				if cur != nil && inRPr {
					if v, e := strconv.ParseFloat(attrVal(t, "val"), 64); e == nil && v > 0 {
						cur.FontSize = v / 2
					}
				} else if inDefRPr {
					if v, e := strconv.ParseFloat(attrVal(t, "val"), 64); e == nil && v > 0 {
						s.defFontSize = v / 2
					}
				}
			case "rFonts":
				if cur != nil && inRPr {
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "eastAsia":
							if a.Value != "" {
								cur.Font = a.Value
							}
						case "ascii", "hAnsi":
							if cur.Font == "" && a.Value != "" {
								cur.Font = a.Value
							}
						}
					}
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "pPr":
				inPPr = false
			case "rPr":
				inRPr = false
				inDefRPr = false
			case "numPr":
				inNumPr = false
			case "style":
				if inStyle && cur != nil && cur.ID != "" {
					s.byID[cur.ID] = cur
				}
				inStyle = false
				inPPr, inRPr, inNumPr = false, false, false
				cur = nil
			}
		}
	}
	return s
}

func attrVal(t xml.StartElement, name string) string {
	for _, a := range t.Attr {
		if a.Name.Local == name {
			return a.Value
		}
	}
	return ""
}

// onOffVal 解析 OOXML 开关属性：缺省 val 即 true。
func onOffVal(t xml.StartElement) bool {
	for _, a := range t.Attr {
		if a.Name.Local == "val" {
			return a.Value == "" || a.Value == "1" || a.Value == "true" || a.Value == "on"
		}
	}
	return true
}

// resolve 返回展开 basedOn 继承链后的有效样式；未知 id 返回 nil。
func (s *docStyles) resolve(id string) *styleDef {
	if s == nil {
		return nil
	}
	if id == "" {
		id = s.defaultPara
	}
	if _, ok := s.byID[id]; !ok {
		return nil
	}
	chain := []*rawStyle{}
	seen := map[string]bool{}
	curID := id
	for i := 0; i < 10 && curID != "" && !seen[curID]; i++ {
		seen[curID] = true
		r, ok := s.byID[curID]
		if !ok {
			break
		}
		chain = append(chain, r)
		curID = r.BasedOn
	}
	out := &styleDef{OutlineLvl: -1}
	for i := len(chain) - 1; i >= 0; i-- { // 基类先写，子类覆盖
		r := chain[i]
		if r.Name != "" {
			out.Name = r.Name
		}
		if r.OutlineLvl >= 0 {
			out.OutlineLvl = r.OutlineLvl
		}
		if r.Bold != nil {
			out.Bold = r.Bold
		}
		if r.Italic != nil {
			out.Italic = r.Italic
		}
		if r.Under != nil {
			out.Under = r.Under
		}
		if r.Strike != nil {
			out.Strike = r.Strike
		}
		if r.Font != "" {
			out.Font = r.Font
		}
		if r.FontSize > 0 {
			out.FontSize = r.FontSize
		}
		if r.Color != "" {
			out.Color = r.Color
		}
		if r.Align != "" {
			out.Align = r.Align
		}
		if r.SpaceBefore != 0 {
			out.SpaceBefore = r.SpaceBefore
		}
		if r.SpaceAfter != 0 {
			out.SpaceAfter = r.SpaceAfter
		}
		if r.Line != 0 {
			out.Line, out.LineRule = r.Line, r.LineRule
		}
		if r.IndentLeft != 0 {
			out.IndentLeft = r.IndentLeft
		}
		if r.IndentRight != 0 {
			out.IndentRight = r.IndentRight
		}
		if r.FirstLine != 0 {
			out.FirstLine = r.FirstLine
		}
		if r.Hanging != 0 {
			out.Hanging = r.Hanging
		}
		if r.KeepNext {
			out.KeepNext = true
		}
		if r.NumID > 0 {
			out.NumID, out.Ilvl = r.NumID, r.Ilvl
		}
	}
	if out.FontSize == 0 && s.defFontSize > 0 {
		out.FontSize = s.defFontSize
	}
	return out
}

// 表格样式（w:style w:type="table"）
// docx 的 w:tblPr 常只写 w:tblStyle（如 "Table Grid"/"网格型1"），真正的
// tblBorders 在 styles.xml 的表格样式里。此前解析器完全不看表格样式，表格
// 边框靠"无信息 → 前端默认画浅灰线"兜底：既让有样式的表格线色不对，也给
// 真正无边框的表格（如封面"题目："两行表，只有 TableNormal）凭空画线。

type tableStyleDef struct {
	BasedOn string
	Sides   [6]tblBorderSide // 0=top 1=left 2=bottom 3=right 4=insideH 5=insideV
}

// parseTableStyles 单独扫描 styles.xml 收集表格样式的边框定义。
func parseTableStyles(files map[string]*zip.File) map[string]*tableStyleDef {
	out := map[string]*tableStyleDef{}
	f, ok := files["word/styles.xml"]
	if !ok {
		return out
	}
	rc, err := f.Open()
	if err != nil {
		return out
	}
	defer rc.Close()
	dec := xml.NewDecoder(rc)
	dec.Strict = false

	var cur *tableStyleDef
	var curID string
	inTable, inTblBorders := false, false
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "style":
				typ, id := "", ""
				for _, a := range t.Attr {
					switch a.Name.Local {
					case "type":
						typ = a.Value
					case "styleId":
						id = a.Value
					}
				}
				if typ != "table" || id == "" {
					continue
				}
				cur = &tableStyleDef{}
				curID = id
				inTable = true
			case "basedOn":
				if inTable && cur != nil {
					cur.BasedOn = attrVal(t, "val")
				}
			case "tblBorders":
				if inTable {
					inTblBorders = true
				}
			case "top", "left", "bottom", "right", "insideH", "insideV":
				if !inTable || !inTblBorders || cur == nil {
					continue
				}
				idx := -1
				switch t.Name.Local {
				case "top":
					idx = 0
				case "left":
					idx = 1
				case "bottom":
					idx = 2
				case "right":
					idx = 3
				case "insideH":
					idx = 4
				case "insideV":
					idx = 5
				}
				if idx < 0 {
					continue
				}
				val, sz, color := "", 0, ""
				for _, a := range t.Attr {
					switch a.Name.Local {
					case "val":
						val = a.Value
					case "sz":
						if n, e := strconv.Atoi(a.Value); e == nil {
							sz = n
						}
					case "color":
						color = a.Value
					}
				}
				color = strings.TrimSpace(color)
				if color == "" || color == "auto" {
					color = "000000"
				}
				cur.Sides[idx] = tblBorderSide{
					specified: true,
					on:        val != "nil" && val != "none",
					sz:        sz,
					color:     strings.TrimPrefix(color, "#"),
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "tblBorders":
				inTblBorders = false
			case "style":
				if inTable && cur != nil {
					out[curID] = cur
				}
				inTable, inTblBorders, cur = false, false, nil
			}
		}
	}
	return out
}

// tableBorders 按 basedOn 链解析表格样式边框：近的样式优先，每侧只取第一
// 次声明。has=false 表示整个样式链都没有边框定义（Word：无框线）。
func (s *docStyles) tableBorders(styleID string) ([6]tblBorderSide, bool) {
	var res [6]tblBorderSide
	if s == nil || styleID == "" || s.tableStyles == nil {
		return res, false
	}
	seen := map[string]bool{}
	for id := styleID; id != "" && !seen[id]; {
		seen[id] = true
		st := s.tableStyles[id]
		if st == nil {
			break
		}
		for i := 0; i < 6; i++ {
			if st.Sides[i].specified && !res[i].specified {
				res[i] = st.Sides[i]
			}
		}
		id = st.BasedOn
	}
	has := false
	for i := 0; i < 6; i++ {
		if res[i].specified {
			has = true
		}
	}
	return res, has
}

// headingLevel 从样式名/大纲级别推断标题级别（0 = 非标题）。
func (s *docStyles) headingLevel(id string) int {
	st := s.resolve(id)
	if st == nil {
		return 0
	}
	if st.OutlineLvl >= 0 {
		return st.OutlineLvl + 1
	}
	lname := strings.ToLower(strings.TrimSpace(st.Name))
	if strings.HasPrefix(lname, "heading") {
		rest := strings.TrimSpace(strings.TrimPrefix(lname, "heading"))
		if n, err := strconv.Atoi(rest); err == nil && n >= 1 && n <= 9 {
			return n
		}
	}
	if strings.HasPrefix(st.Name, "标题") {
		rest := strings.TrimSpace(strings.TrimPrefix(st.Name, "标题"))
		if n, err := strconv.Atoi(rest); err == nil && n >= 1 && n <= 9 {
			return n
		}
	}
	return 0
}

// applyParagraphStyle 把样式中的段落/字符属性回填到尚未显式设置的字段。
func applyParagraphStyle(para *core.Paragraph, st *styleDef) {
	if st == nil {
		return
	}
	if para.Align == "" && st.Align != "" {
		para.Align = st.Align
	}
	setP := func(k string, v any) {
		if para.Props == nil {
			para.Props = map[string]any{}
		}
		if _, ok := para.Props[k]; !ok {
			para.Props[k] = v
		}
	}
	if st.SpaceBefore > 0 {
		setP("spaceBefore", st.SpaceBefore)
	}
	if st.SpaceAfter > 0 {
		setP("spaceAfter", st.SpaceAfter)
	}
	if st.Line > 0 {
		if st.LineRule == "exact" || st.LineRule == "atLeast" {
			setP("lineHeight", fmt.Sprintf("%.0fpt", st.Line/20))
		} else {
			mult := st.Line / 240.0
			setP("lineHeight", strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.2f", mult), "0"), "."))
		}
	}
	if st.IndentLeft != 0 {
		setP("indentLeft", st.IndentLeft)
	}
	if st.IndentRight != 0 {
		setP("indentRight", st.IndentRight)
	}
	if st.FirstLine != 0 {
		setP("firstLine", st.FirstLine)
	}
	if st.Hanging != 0 {
		setP("hanging", st.Hanging)
	}
	if st.KeepNext {
		setP("keepWithNext", true)
	}
	for _, in := range para.Inline {
		tx, ok := in.(*core.Text)
		if !ok {
			continue
		}
		if tx.Font == "" && st.Font != "" {
			tx.Font = st.Font
		}
		if tx.FontSize == 0 && st.FontSize > 0 {
			tx.FontSize = st.FontSize
		}
		if !tx.Bold && st.Bold != nil && *st.Bold {
			tx.Bold = true
		}
		if !tx.Italic && st.Italic != nil && *st.Italic {
			tx.Italic = true
		}
		if !tx.Under && st.Under != nil && *st.Under {
			tx.Under = true
		}
		if !tx.Strike && st.Strike != nil && *st.Strike {
			tx.Strike = true
		}
		if tx.Color == "" && st.Color != "" {
			tx.Color = st.Color
		}
	}
}
