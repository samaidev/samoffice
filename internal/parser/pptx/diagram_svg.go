package pptx

import (
	"archive/zip"
	"encoding/xml"
	"fmt"
	"math"
	"strings"
)

// SmartArtSVG 复用 PPT 的 SmartArt 解析（dsp:drawing 预渲染形状）生成 SVG 字符串。
// Word（docx）的 SmartArt 与 PPT 一样，微软保存时会写一份 diagrams/drawingN.xml
// 预渲染结果；docx 解析器把该 SVG 作为行内图片放回文档，流程图即可显示。
// frameW/frameH 为图形显示尺寸（EMU），SVG 用 px（96dpi）坐标系。
func SmartArtSVG(files map[string]*zip.File, drawingPath string, frameW, frameH int64) (string, bool) {
	if drawingPath == "" || frameW <= 0 || frameH <= 0 {
		return "", false
	}
	f, ok := files[drawingPath]
	if !ok {
		return "", false
	}
	rc, err := f.Open()
	if err != nil {
		return "", false
	}
	defer rc.Close()
	theme := parseTheme(files)
	shapes := parseDiagramDrawing(rc, theme, 0, 0, frameW, frameH)
	if len(shapes) == 0 {
		return "", false
	}
	return shapesToDiagramSVG(shapes, frameW, frameH), true
}

func shapesToDiagramSVG(shapes []shapeDef, frameW, frameH int64) string {
	wPx := float64(frameW) / 9525.0
	hPx := float64(frameH) / 9525.0
	var b strings.Builder
	fmt.Fprintf(&b, `<svg xmlns="http://www.w3.org/2000/svg" width="%.2f" height="%.2f" viewBox="0 0 %.2f %.2f">`, wPx, hPx, wPx, hPx)
	for _, s := range shapes {
		renderDiagramShape(&b, s)
	}
	b.WriteString(`</svg>`)
	return b.String()
}

func svgEsc(s string) string {
	var b strings.Builder
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

// renderDiagramShape 绘制单个形状（几何 + 文本），所有坐标换算为 px。
func renderDiagramShape(b *strings.Builder, s shapeDef) {
	fill := s.Fill
	if fill == "" && s.Gradient != "" {
		parts := strings.Split(s.Gradient, ",")
		if len(parts) > 0 && parts[0] != "" {
			fill = "#" + strings.TrimPrefix(parts[0], "#")
		}
	}
	stroke := s.LineColor
	sw := float64(s.LineWpt) * 96.0 / 72.0
	if stroke != "" && sw <= 0 {
		sw = 1
	}
	x, y := float64(s.X)/9525.0, float64(s.Y)/9525.0
	w, h := float64(s.Cx)/9525.0, float64(s.Cy)/9525.0
	if w <= 0 || h <= 0 {
		return
	}

	geom := diagramGeomSVG(s, x, y, w, h, fill, stroke, sw)
	if geom != "" {
		if s.Rotation != 0 {
			fmt.Fprintf(b, `<g transform="rotate(%.3f %.1f %.1f)">%s</g>`, s.Rotation, x+w/2, y+h/2, geom)
		} else {
			b.WriteString(geom)
		}
	}

	// 文本（SmartArt 文字在独立 txXfrm 中，不随形状旋转）
	if len(s.Paras) > 0 || strings.TrimSpace(s.Text) != "" {
		renderDiagramText(b, s, x, y, w, h)
	}
}

func paintAttrs(fill, stroke string, sw float64) string {
	f := fill
	if f == "" {
		f = "none"
	}
	if stroke == "" {
		return fmt.Sprintf(`fill="%s" stroke="none"`, f)
	}
	return fmt.Sprintf(`fill="%s" stroke="%s" stroke-width="%.2f"`, f, stroke, sw)
}

// pickAttrs: 无填充（FillNone）时用 none，避免把无填充形状涂成黑块
func pickAttrs(s shapeDef, fill, stroke string, sw float64) string {
	if s.FillNone {
		fill = ""
	}
	return paintAttrs(fill, stroke, sw)
}

func polygonSVG(pts [][2]float64, attrs string) string {
	var sb strings.Builder
	for i, p := range pts {
		if i > 0 {
			sb.WriteByte(' ')
		}
		fmt.Fprintf(&sb, "%.1f,%.1f", p[0], p[1])
	}
	return fmt.Sprintf(`<polygon points="%s" %s/>`, sb.String(), attrs)
}

func diagramGeomSVG(s shapeDef, x, y, w, h float64, fill, stroke string, sw float64) string {
	attrs := pickAttrs(s, fill, stroke, sw)
	// 预解析的 SVG 路径（弧线等）：局部坐标 PathW×PathH 映射到外框
	if s.Path != "" && s.PathW > 0 && s.PathH > 0 {
		a := pickAttrs(s, fill, stroke, sw)
		if s.PathStroke > 0 {
			a = fmt.Sprintf(`fill="none" stroke="%s" stroke-width="%.2f"`, stroke, float64(s.PathStroke)/9525.0)
		}
		return fmt.Sprintf(`<path d="%s" transform="translate(%.2f %.2f) scale(%.6f %.6f)" %s/>`,
			svgEsc(s.Path), x, y, w/float64(s.PathW), h/float64(s.PathH), a)
	}
	hc, vc := x+w/2, y+h/2
	ss := math.Min(w, h)
	switch s.Geom {
	case "ellipse", "circle", "flowChartConnector":
		return fmt.Sprintf(`<ellipse cx="%.2f" cy="%.2f" rx="%.2f" ry="%.2f" %s/>`, hc, vc, w/2, h/2, attrs)
	case "roundRect":
		return fmt.Sprintf(`<rect x="%.2f" y="%.2f" width="%.2f" height="%.2f" rx="%.2f" ry="%.2f" %s/>`,
			x, y, w, h, ss*0.1667, ss*0.1667, attrs)
	case "triangle":
		return polygonSVG([][2]float64{{hc, y}, {x + w, y + h}, {x, y + h}}, attrs)
	case "rtTriangle":
		return polygonSVG([][2]float64{{x, y}, {x + w, y + h}, {x, y + h}}, attrs)
	case "diamond", "flowChartDecision":
		return polygonSVG([][2]float64{{hc, y}, {x + w, vc}, {hc, y + h}, {x, vc}}, attrs)
	case "parallelogram", "flowChartInputOutput":
		d := ss * 0.25
		return polygonSVG([][2]float64{{x + d, y}, {x + w, y}, {x + w - d, y + h}, {x, y + h}}, attrs)
	case "trapezoid":
		d := ss * 0.25
		return polygonSVG([][2]float64{{x + d, y}, {x + w - d, y}, {x + w, y + h}, {x, y + h}}, attrs)
	case "hexagon":
		d := ss * 0.25
		return polygonSVG([][2]float64{{x + d, y}, {x + w - d, y}, {x + w, vc}, {x + w - d, y + h}, {x + d, y + h}, {x, vc}}, attrs)
	case "pentagon":
		d := ss * 0.25
		return polygonSVG([][2]float64{{hc, y}, {x + w, y + d}, {x + w - d/2, y + h}, {x + d/2, y + h}, {x, y + d}}, attrs)
	case "chevron":
		d := ss * 0.25
		return polygonSVG([][2]float64{{x, y}, {x + w - d, y}, {x + w, vc}, {x + w - d, y + h}, {x, y + h}, {x + d, vc}}, attrs)
	case "rightArrow":
		d := ss * 0.35
		return polygonSVG([][2]float64{{x, y + h*0.25}, {x + w - d, y + h*0.25}, {x + w - d, y}, {x + w, vc}, {x + w - d, y + h}, {x + w - d, y + h*0.75}, {x, y + h*0.75}}, attrs)
	case "leftArrow":
		d := ss * 0.35
		return polygonSVG([][2]float64{{x + w, y + h*0.25}, {x + d, y + h*0.25}, {x + d, y}, {x, vc}, {x + d, y + h}, {x + d, y + h*0.75}, {x + w, y + h*0.75}}, attrs)
	case "upArrow":
		d := ss * 0.35
		return polygonSVG([][2]float64{{x + w*0.25, y + h}, {x + w*0.25, y + d}, {x, y + d}, {hc, y}, {x + w, y + d}, {x + w*0.75, y + d}, {x + w*0.75, y + h}}, attrs)
	case "downArrow":
		d := ss * 0.35
		return polygonSVG([][2]float64{{x + w*0.25, y}, {x + w*0.25, y + h - d}, {x, y + h - d}, {hc, y + h}, {x + w, y + h - d}, {x + w*0.75, y + h - d}, {x + w*0.75, y}}, attrs)
	case "upArrowCallout", "downArrowCallout":
		return fmt.Sprintf(`<path d="%s" %s/>`, upArrowCalloutPath(x, y, w, h), attrs)
	case "can":
		return fmt.Sprintf(`<rect x="%.2f" y="%.2f" width="%.2f" height="%.2f" rx="%.2f" ry="%.2f" %s/>`, x, y, w, h, w/2, h*0.12, attrs)
	case "flowChartTerminator":
		rx := ss * 0.5
		return fmt.Sprintf(`<rect x="%.2f" y="%.2f" width="%.2f" height="%.2f" rx="%.2f" ry="%.2f" %s/>`, x, y, w, h, rx, rx, attrs)
	case "flowChartDocument":
		// 文档形：矩形 + 底部波浪（简化为弧底）
		return fmt.Sprintf(`<path d="M%.2f %.2f H%.2f V%.2f C%.2f %.2f %.2f %.2f %.2f %.2f C%.2f %.2f %.2f %.2f %.2f %.2f Z" %s/>`,
			x, y, x+w, y+h*0.82, x+w*0.75, y+h*0.98, x+w*0.25, y+h*0.62, x, y+h*0.86,
			x+w*0.2, y+h*0.72, x+w*0.4, y+h*0.98, x, y+h*0.86, attrs)
	default:
		return fmt.Sprintf(`<rect x="%.2f" y="%.2f" width="%.2f" height="%.2f" %s/>`, x, y, w, h, attrs)
	}
}

// upArrowCalloutPath: ECMA-376 preset upArrowCallout（默认调整值）。
// 外框上方/下方为箭头，主体矩形占 adj4（默认 64.977%）高度；配合 xfrm rot=180°
// 即 SmartArt process4 布局里的「横条 + 向下小箭头」。
func upArrowCalloutPath(x, y, w, h float64) string {
	ss := math.Min(w, h)
	// 默认 adj：head 半宽 = 25% ss，shaft 半宽 = 12.5% ss，head 长 = 25% ss
	headHalf := 0.25 * ss
	shaftHalf := 0.125 * ss
	headLen := 0.25 * ss
	boxTop := h - math.Min(0.64977*h, math.Max(0, h-0.25*ss))
	hc := x + w/2
	x1, x2 := hc-headHalf, hc-shaftHalf
	x3, x4 := hc+shaftHalf, hc+headHalf
	y1 := y + headLen
	y2 := y + boxTop
	return fmt.Sprintf("M%.2f %.2f L%.2f %.2f L%.2f %.2f L%.2f %.2f L%.2f %.2f L%.2f %.2f L%.2f %.2f L%.2f %.2f L%.2f %.2f L%.2f %.2f L%.2f %.2f Z",
		x, y2, x2, y2, x2, y1, x1, y1, hc, y, x4, y1, x3, y1, x3, y2, x+w, y2, x+w, y+h, x, y+h)
}

// runeWidthEm 估算字符宽度（以字号为单位）：CJK/全角 = 1，西文 = 0.55。
func runeWidthEm(r rune) float64 {
	if r == ' ' {
		return 0.3
	}
	if r >= 0x2E80 && r <= 0xFFEF {
		return 1.0
	}
	return 0.55
}

type svgTextLine struct {
	text  string
	color string
	size  float64 // px
	bold  bool
}

// renderDiagramText 在形状内绘制段落文本（自动换行、水平对齐、垂直居中），单位 px。
func renderDiagramText(b *strings.Builder, s shapeDef, x, y, w, h float64) {
	padL := float64(s.PadL) / 9525.0
	padR := padL
	if padL <= 0 {
		padL, padR = 4.8, 4.8
	}
	availW := math.Max(4, w-padL-padR)
	var lines []svgTextLine
	pushPara := func(p paraDef) {
		if len(p.Runs) == 0 {
			return
		}
		defSize := 12.0
		if s.SizePt > 0 {
			defSize = float64(s.SizePt) * 96.0 / 72.0
		}
		var cur strings.Builder
		curW, curSize, curColor, curBold := 0.0, 0.0, "", false
		lineColor := s.Color
		if lineColor == "" {
			lineColor = "#000000"
		}
		flush := func() {
			txt := strings.TrimRight(cur.String(), " ")
			if strings.TrimSpace(txt) != "" {
				lines = append(lines, svgTextLine{text: txt, color: curColor, size: curSize, bold: curBold})
			}
			cur.Reset()
			curW = 0
		}
		for _, r := range p.Runs {
			size := defSize
			if r.SizePt > 0 {
				size = float64(r.SizePt) * 96.0 / 72.0
			}
			color := r.Color
			if color == "" {
				color = lineColor
			}
			txt := strings.ReplaceAll(r.Text, "\t", "  ")
			for _, ch := range txt {
				cw := runeWidthEm(ch) * size
				if cur.Len() > 0 && curW+cw > availW {
					flush()
				}
				if cur.Len() == 0 {
					curSize, curColor, curBold = size, color, r.Bold
				}
				cur.WriteRune(ch)
				curW += cw
			}
		}
		flush()
	}
	if len(s.Paras) > 0 {
		for _, p := range s.Paras {
			pushPara(p)
		}
	} else {
		// 兜底：只有扁平 Text（按 \n 拆行）
		for _, ln := range strings.Split(s.Text, "\n") {
			pushPara(paraDef{Runs: []runDef{{Text: ln, SizePt: s.SizePt, Color: s.Color, Bold: s.Bold, Font: s.Font}}})
		}
	}
	if len(lines) == 0 {
		return
	}
	totalH := 0.0
	lineHs := make([]float64, len(lines))
	for i, ln := range lines {
		lh := ln.size * 1.28
		lineHs[i] = lh
		totalH += lh
	}
	anchor := "start"
	tx := x + padL
	switch strings.ToLower(s.Align) {
	case "ctr", "c", "center", "middle":
		anchor = "middle"
		tx = x + w/2
	case "r", "right":
		anchor = "end"
		tx = x + w - padR
	}
	cy := y + math.Max(0, (h-totalH)/2)
	for i, ln := range lines {
		lh := lineHs[i]
		baseline := cy + lh*0.78
		fam := `"Microsoft YaHei","PingFang SC","Noto Sans CJK SC","Segoe UI",Arial,sans-serif`
		if s.Font != "" {
			fam = `"` + strings.ReplaceAll(s.Font, `"`, ``) + `",` + fam
		}
		fw := ""
		if ln.bold {
			fw = ` font-weight="700"`
		}
		fmt.Fprintf(b, `<text x="%.2f" y="%.2f" font-size="%.2f" font-family='%s' fill="%s" text-anchor="%s"%s>%s</text>`,
			tx, baseline, ln.size, fam, ln.color, anchor, fw, svgEsc(ln.text))
		cy += lh
	}
}
