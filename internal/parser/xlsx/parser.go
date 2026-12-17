// Package xlsx 实现 .xlsx 文件解析，基于 excelize 封装
// 容错策略：损坏单元格跳过，未知类型降级为字符串
package xlsx

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"fmt"
	"io"
	"strings"

	"github.com/zai/samoffice/internal/core"
	"github.com/zai/samoffice/internal/excelizelite"
)

// ---- styles.xml 镜像结构（颜色/字体/边框/填充解析所需字段）----
type styleColor struct {
	RGB     string   `xml:"rgb,attr"`
	Theme   *int     `xml:"theme,attr"`
	Indexed *int     `xml:"indexed,attr"`
	Tint    *float64 `xml:"tint,attr"`
}
type stylePatternFillEl struct {
	PatternType string      `xml:"patternType,attr"`
	FgColor     *styleColor `xml:"fgColor"`
	BgColor     *styleColor `xml:"bgColor"`
}
type styleFill struct {
	PatternFill *stylePatternFillEl `xml:"patternFill"`
}
type styleFont struct {
	Color *styleColor `xml:"color"`
}
type styleBorderSide struct {
	Style string      `xml:"style,attr"`
	Color *styleColor `xml:"color"`
}
type styleBorder struct {
	Left   *styleBorderSide `xml:"left"`
	Right  *styleBorderSide `xml:"right"`
	Top    *styleBorderSide `xml:"top"`
	Bottom *styleBorderSide `xml:"bottom"`
}
type styleXf struct {
	FillID   *int `xml:"fillId,attr"`
	FontID   *int `xml:"fontId,attr"`
	BorderID *int `xml:"borderId,attr"`
}
type styleSheetXML struct {
	XMLName xml.Name `xml:"styleSheet"`
	CellXfs struct {
		Xf []styleXf `xml:"xf"`
	} `xml:"cellXfs"`
	Fills struct {
		Fill []styleFill `xml:"fill"`
	} `xml:"fills"`
	Fonts struct {
		Font []styleFont `xml:"font"`
	} `xml:"fonts"`
	Borders struct {
		Border []styleBorder `xml:"border"`
	} `xml:"borders"`
}

// parseStylesXML 从 xlsx 字节中读取 xl/styles.xml 并解析出填充色映射。
func parseStylesXML(data []byte) *styleSheetXML {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil
	}
	for _, zf := range zr.File {
		if zf.Name == "xl/styles.xml" {
			rc, err := zf.Open()
			if err != nil {
				return nil
			}
			defer rc.Close()
			var ss styleSheetXML
			if xml.NewDecoder(rc).Decode(&ss) != nil {
				return nil
			}
			return &ss
		}
	}
	return nil
}

// styleFillID 返回某 style 索引对应的 fill 索引。
func styleFillID(f *excelize.File, styleID int) int {
	if xf := xfOf(f, styleID); xf != nil {
		if xf.FillID == nil {
			return -1
		}
		return *xf.FillID
	}
	return -1
}

// xfOf 返回某 style 索引的 cellXf（越界返回 nil）。
func xfOf(f *excelize.File, styleID int) *styleXf {
	ss := stylesOf(f)
	if ss == nil || styleID < 0 || styleID >= len(ss.CellXfs.Xf) {
		return nil
	}
	return &ss.CellXfs.Xf[styleID]
}

// stylePatternFill 返回某 fill 索引的 patternFill（可能越界时返回 nil）。
func stylePatternFill(f *excelize.File, fillID int) *stylePatternFillEl {
	ss := stylesOf(f)
	if ss == nil || fillID < 0 || fillID >= len(ss.Fills.Fill) {
		return nil
	}
	return ss.Fills.Fill[fillID].PatternFill
}

// stylesCache 在解析期间缓存 styles.xml 解析结果，避免每个单元格重复解压。
var stylesCache = map[*excelize.File]*styleSheetXML{}

// themesCache 在解析期间缓存 theme1.xml 的 clrScheme 颜色表。
var themesCache = map[*excelize.File]map[string]string{}

func stylesOf(f *excelize.File) *styleSheetXML {
	if v, ok := stylesCache[f]; ok {
		return v
	}
	return nil
}

func themeOf(f *excelize.File) map[string]string {
	if v, ok := themesCache[f]; ok {
		return v
	}
	return nil
}

// loadStyleCaches 解析原始 styles.xml 与 theme1.xml 并写入缓存（Parse/ReadXLSX 共用）。
func loadStyleCaches(f *excelize.File, data []byte) {
	stylesCache[f] = parseStylesXML(data)
	themesCache[f] = parseThemeXML(data)
}

// clearStyleCaches 释放解析缓存。
func clearStyleCaches(f *excelize.File) {
	delete(stylesCache, f)
	delete(themesCache, f)
}

type Parser struct{}

func New() *Parser { return &Parser{} }

func (p *Parser) Supported() []string { return []string{".xlsx", ".xlsm"} }

func (p *Parser) CanParse(path string, header []byte) bool {
	low := strings.ToLower(path)
	return strings.HasSuffix(low, ".xlsx") || strings.HasSuffix(low, ".xlsm")
}

// Parse 解析 xlsx 为 UDM
// 每个 sheet 转换为一个 Table block，并保留单元格样式（粗体/颜色/对齐/填充）
func (p *Parser) Parse(r io.Reader) (*core.Document, []core.Warning, error) {
	warnings := []core.Warning{}

	data, err := io.ReadAll(r)
	if err != nil {
		return nil, warnings, fmt.Errorf("read xlsx: %w", err)
	}

	f, err := excelize.OpenReader(bytes.NewReader(data))
	if err != nil {
		return nil, warnings, fmt.Errorf("open xlsx: %w", err)
	}
	defer f.Close()

	// 解析 styles.xml / theme1.xml 用于可靠读取单元格填充色、字体色（绕过 excelize 对主题的依赖）
	loadStyleCaches(f, data)
	defer clearStyleCaches(f)

	doc := &core.Document{
		Meta:   core.Meta{Title: "Spreadsheet"},
		Blocks: []core.Block{},
	}

	sheets := f.GetSheetList()
	for _, sheetName := range sheets {
		table, warn := buildTable(f, sheetName)
		for _, w := range warn {
			warnings = append(warnings, w)
		}
		doc.Blocks = append(doc.Blocks, &table)
	}

	if len(sheets) == 0 {
		warnings = append(warnings, core.Warning{
			Level: "warn", Stage: "map",
			Message: "xlsx contains no sheets",
		})
	}

	return doc, warnings, nil
}

// buildTable 将某 sheet 的单元格（含样式）转换为 UDM Table
func buildTable(f *excelize.File, sheetName string) (core.Table, []core.Warning) {
	warnings := []core.Warning{}
	maxRows := 1000

	rows, err := f.GetRows(sheetName)
	if err != nil {
		warnings = append(warnings, core.Warning{
			Level: "warn", Stage: "xml",
			Message: fmt.Sprintf("read sheet %s: %v", sheetName, err),
		})
		return core.Table{}, warnings
	}
	if len(rows) > maxRows {
		rows = rows[:maxRows]
	}

	maxCols := 0
	for _, row := range rows {
		if len(row) > maxCols {
			maxCols = len(row)
		}
	}

	tableCells := make([][]core.TableCell, 0, len(rows))
	for ri, row := range rows {
		cells := make([]core.TableCell, 0, maxCols)
		for c := 0; c < maxCols; c++ {
			cellRef, err := excelize.CoordinatesToCellName(c+1, ri+1)
			if err != nil {
				cellRef = ""
			}
			var val string
			if c < len(row) {
				val = row[c]
			}
			txt := core.Text{Content: val}
			// 仅对“有内容的单元格”读取样式：空单元格在 XML 中未物化，
			// excelize 的 GetCellStyle 会越界 panic，导致整个文件打不开。
			if cellRef != "" && val != "" {
				applyCellStyle(f, sheetName, cellRef, &txt)
			}
			cell := core.TableCell{Inline: []core.Inline{txt}}
			if ri == 0 {
				cell.IsHeader = true
			}
			// 公式：当单元格含公式时记录公式文本（与 .xls 解析对齐以便一致性对比）
			if cellRef != "" {
				if formula, ferr := f.GetCellFormula(sheetName, cellRef); ferr == nil && formula != "" {
					cell.Formula = normalizeFormula(formula)
				}
			}
			cells = append(cells, cell)
		}
		tableCells = append(tableCells, cells)
	}

	// 合并单元格：读取 xlsx 的 mergeCells，设置首格 RowSpan/ColSpan，
	// 被覆盖的单元格标记为 VMerge=1（渲染时跳过占位）。
	if merged, merr := f.GetMergeCells(sheetName); merr == nil {
		for _, mc := range merged {
			startAxis, endAxis := mc.GetStartAxis(), mc.GetEndAxis()
			// excelize.CellNameToCoordinates 返回 (列, 行, err)
			sc, sr, serr := excelize.CellNameToCoordinates(startAxis)
			ec, er, eerr := excelize.CellNameToCoordinates(endAxis)
			if serr != nil || eerr != nil {
				continue
			}
			// 转换为 0 基行列
			r1, c1 := sr-1, sc-1
			er, ec = er-1, ec-1
			if er < r1 {
				r1, er = er, r1
			}
			if ec < c1 {
				c1, ec = ec, c1
			}
			rowSpan := er - r1 + 1
			colSpan := ec - c1 + 1
			if rowSpan < 1 {
				rowSpan = 1
			}
			if colSpan < 1 {
				colSpan = 1
			}
			if r1 >= 0 && r1 < len(tableCells) && c1 >= 0 && c1 < maxCols {
				tableCells[r1][c1].RowSpan = rowSpan
				tableCells[r1][c1].ColSpan = colSpan
				// 标记被合并覆盖的单元格占位（不绘制内容）
				for rr := r1; rr <= er; rr++ {
					for cc := c1; cc <= ec; cc++ {
						if (rr == r1 && cc == c1) || rr >= len(tableCells) || cc >= maxCols {
							continue
						}
						tableCells[rr][cc].VMerge = 1
						tableCells[rr][cc].Inline = nil
					}
				}
			}
		}
	}

	return core.Table{
		Rows:  tableCells,
		Style: sheetName,
	}, warnings
}

// normalizeFormula 标准化公式串：去掉跨表前缀里的单引号包裹、统一大小写无关。
func normalizeFormula(f string) string {
	f = strings.TrimSpace(f)
	// xlsx 的 3D 引用形如 '销售表'!C2:C6 或 销售表!C2:C6
	// .xls 侧输出为 SheetN!...，统一保留原样以供对比。
	return f
}

// applyCellStyle 读取单元格样式写入 UDM Text（粗体/斜体/颜色/对齐/填充）
func applyCellStyle(f *excelize.File, sheetName, cellRef string, txt *core.Text) {
	// 安全网：任何意外的越界/解析异常都不应导致整个文件打不开
	defer func() { _ = recover() }()
	styleID, err := f.GetCellStyle(sheetName, cellRef)
	if err != nil {
		return
	}
	style, err := f.GetStyle(styleID)
	if err != nil || style == nil {
		return
	}
	if style.Font != nil {
		txt.Bold = style.Font.Bold
		txt.Italic = style.Font.Italic
		if style.Font.Underline != "" && style.Font.Underline != "none" {
			txt.Under = true
		}
		if style.Font.Strike {
			txt.Strike = true
		}
		// 字体颜色从原始 styles.xml 读取（excelize 对主题色返回 000000）
		if c, ok := styleFontColor(f, styleID); ok {
			txt.Color = c
		}
		if style.Font.Size > 0 {
			txt.FontSize = style.Font.Size
		}
		// 字体名：excelize 将 xlsx 的 <name> 映射到了 Font.Family 字段
		if style.Font.Family != "" {
			txt.FontFamily = style.Font.Family
		}
	}
	if style.Alignment != nil && style.Alignment.Horizontal != "" {
		switch strings.ToLower(style.Alignment.Horizontal) {
		case "center", "centercontinuous":
			txt.Align = "center"
		case "right":
			txt.Align = "right"
		case "left":
			txt.Align = "left"
		case "justify":
			txt.Align = "justify"
		}
	}
	if rgb, ok := fillRGBFromStyles(f, styleID); ok {
		txt.Bg = rgb
	}
}

// fillRGBFromStyles 从原始 styles.xml 读取单元格填充色（最可靠的方式）。
// excelize 解码后的 Style.Fill.Color 依赖主题（f.Theme）且对 WPS 的 10 位 ARGB
// 返回 000000，因此这里直接解析 xl/styles.xml 的 patternFill，并支持
// rgb/theme（含 tint）/indexed 三种颜色。
// 纯色填充用 fgColor，带图案（如细条纹）的填充用 bgColor。
func fillRGBFromStyles(f *excelize.File, styleID int) (string, bool) {
	fillID := styleFillID(f, styleID)
	if fillID < 0 {
		return "", false
	}
	pf := stylePatternFill(f, fillID)
	if pf == nil {
		return "", false
	}
	if strings.EqualFold(pf.PatternType, "none") {
		return "", false // 明确无填充
	}
	useFg := pf.PatternType == "" || strings.EqualFold(pf.PatternType, "solid")
	var col *styleColor
	if useFg && pf.FgColor != nil {
		col = pf.FgColor
	} else if !useFg && pf.BgColor != nil {
		col = pf.BgColor
	} else if pf.FgColor != nil {
		col = pf.FgColor
	}
	if col == nil {
		return "", false
	}
	return resolveStyleColor(col, themeOf(f))
}

// styleFontColor 返回某 style 索引对应的字体颜色（从原始 styles.xml 读取，
// 绕开 excelize 对主题色/10 位 ARGB 返回黑色的缺陷）。
func styleFontColor(f *excelize.File, styleID int) (string, bool) {
	ss := stylesOf(f)
	xf := xfOf(f, styleID)
	if ss == nil || xf == nil || xf.FontID == nil {
		return "", false
	}
	fid := *xf.FontID
	if fid < 0 || fid >= len(ss.Fonts.Font) {
		return "", false
	}
	return resolveStyleColor(ss.Fonts.Font[fid].Color, themeOf(f))
}

// styleBorderColor 返回某 style 索引对应的边框颜色（取第一个有色边）。
func styleBorderColor(f *excelize.File, styleID int) (string, bool) {
	ss := stylesOf(f)
	xf := xfOf(f, styleID)
	if ss == nil || xf == nil || xf.BorderID == nil {
		return "", false
	}
	bid := *xf.BorderID
	if bid < 0 || bid >= len(ss.Borders.Border) {
		return "", false
	}
	b := ss.Borders.Border[bid]
	for _, side := range []*styleBorderSide{b.Left, b.Right, b.Top, b.Bottom} {
		if side != nil && side.Color != nil {
			if c, ok := resolveStyleColor(side.Color, themeOf(f)); ok {
				return c, true
			}
		}
	}
	return "", false
}

// normalizeColor 把颜色值规整为 #RRGGBB。支持 6 位 RGB、8 位 ARGB（去掉 alpha
// 前缀）、以及 excelize 偶发的 10 位（重复 alpha 前缀）情况。
func normalizeColor(c string) (string, bool) {
	c = strings.TrimPrefix(strings.TrimSpace(c), "0x")
	c = strings.TrimPrefix(c, "#")
	switch len(c) {
	case 10:
		c = c[4:] // 去掉重复的 alpha 前缀（如 FFFFFFFFFF00）
	case 8:
		c = c[2:] // 去掉 alpha 前缀（如 FFFF00 -> FF00? 实际 FFFFFF00 -> FFFF00）
	case 6:
		// 直接使用
	default:
		return "", false
	}
	if len(c) != 6 {
		return "", false
	}
	return "#" + strings.ToUpper(c), true
}

// (填充色改由 fillRGBFromStyles 从原始 styles.xml 读取，旧的 fillRGB 已废弃移除)
