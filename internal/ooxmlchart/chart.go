// Package ooxmlchart 把 OOXML 图表部件（c:chartSpace）渲染为 SVG。
//
// SamOffice 的 docx/pptx 解析器原先直接丢弃 c:chart 引用，Word/PPT 里的
// 折线图、散点图、柱状图、饼图在编辑器里全部变成空白。这里按图表缓存
// 数据（c:cat / c:val / c:xVal / c:yVal 的 numCache/strCache）绘制一个
// 近似但数据准确的静态图，作为图片内联显示（不参与编辑）。
package ooxmlchart

import (
	"encoding/xml"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
)

type series struct {
	name  string
	cats  []string
	vals  []float64
	xs    []float64
	color string
}

type chart struct {
	kind   string
	title  string
	series []series
}

var palette = []string{
	"#4472C4", "#ED7D31", "#A5A5A5", "#FFC000", "#5B9BD5",
	"#70AD47", "#264478", "#9E480E", "#636363", "#997300",
	"#255E91", "#43682B", "#7CAFDD", "#F1975A", "#B7B7B7",
}

// Render 解析图表 XML 并返回 SVG 文本；无法识别时返回 ok=false。
func Render(chartXML []byte) (string, bool) {
	c, ok := parseChart(chartXML)
	if !ok || len(c.series) == 0 {
		return "", false
	}
	switch c.kind {
	case "pieChart", "doughnutChart":
		return renderPie(c), true
	case "radarChart":
		return renderXY(c, "radar"), true
	case "scatterChart":
		return renderXY(c, "scatter"), true
	case "barChart", "bar3DChart":
		return renderXY(c, "bar"), true
	case "areaChart", "area3DChart":
		return renderXY(c, "area"), true
	default:
		return renderXY(c, "line"), true
	}
}

var chartKinds = map[string]bool{
	"barChart": true, "bar3DChart": true, "lineChart": true, "line3DChart": true,
	"pieChart": true, "pie3DChart": true, "doughnutChart": true,
	"scatterChart": true, "radarChart": true, "areaChart": true, "area3DChart": true,
	"bubbleChart": true,
}

func parseChart(data []byte) (*chart, bool) {
	dec := xml.NewDecoder(strings.NewReader(string(data)))
	dec.Strict = false
	c := &chart{}
	var cur *series
	inTx, inCat, inVal, inXVal, inYVal := 0, 0, 0, 0, 0
	// 组合图里可能有多个 chart 元素：保留第一个类型，系列全部收下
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
			name := t.Name.Local
			switch {
			case chartKinds[name]:
				if c.kind == "" {
					c.kind = name
				}
			case name == "ser":
				s := series{}
				c.series = append(c.series, s)
				cur = &c.series[len(c.series)-1]
			case name == "tx":
				inTx++
			case name == "cat":
				inCat++
			case name == "val":
				inVal++
			case name == "xVal":
				inXVal++
			case name == "yVal":
				inYVal++
			case name == "srgbClr":
				if cur != nil && cur.color == "" {
					if v := attr(t, "val"); v != "" {
						cur.color = "#" + v
					}
				}
			case name == "v":
				text := charData(dec)
				if cur != nil {
					switch {
					case inTx > 0:
						if cur.name == "" {
							cur.name = text
						}
					case inCat > 0:
						cur.cats = append(cur.cats, text)
					case inVal > 0:
						cur.vals = append(cur.vals, parseNum(text))
					case inXVal > 0:
						cur.xs = append(cur.xs, parseNum(text))
					case inYVal > 0:
						cur.vals = append(cur.vals, parseNum(text))
					}
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "tx":
				if inTx > 0 {
					inTx--
				}
			case "cat":
				if inCat > 0 {
					inCat--
				}
			case "val":
				if inVal > 0 {
					inVal--
				}
			case "xVal":
				if inXVal > 0 {
					inXVal--
				}
			case "yVal":
				if inYVal > 0 {
					inYVal--
				}
			}
		}
	}
	// 丢弃没有数值的系列（如仅有公式引用而无缓存）
	out := c.series[:0]
	for _, s := range c.series {
		if len(s.vals) > 0 {
			out = append(out, s)
		}
	}
	c.series = out
	return c, c.kind != "" && len(c.series) > 0
}

func attr(t xml.StartElement, name string) string {
	for _, a := range t.Attr {
		if a.Name.Local == name {
			return a.Value
		}
	}
	return ""
}

func charData(dec *xml.Decoder) string {
	var sb strings.Builder
	for {
		tok, err := dec.Token()
		if err != nil {
			return sb.String()
		}
		switch v := tok.(type) {
		case xml.CharData:
			sb.Write(v)
		case xml.EndElement:
			return sb.String()
		}
	}
}

func parseNum(s string) float64 {
	v, _ := strconv.ParseFloat(strings.TrimSpace(s), 64)
	return v
}

func esc(s string) string {
	s = strings.ReplaceAll(s, "&", "&amp;")
	s = strings.ReplaceAll(s, "<", "&lt;")
	s = strings.ReplaceAll(s, ">", "&gt;")
	s = strings.ReplaceAll(s, "\"", "&quot;")
	return s
}

func colorOf(i int) string { return palette[i%len(palette)] }

const (
	cw, ch = 960.0, 540.0
)

func svgHeader() string {
	return fmt.Sprintf(`<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 %d %d">`, int(cw), int(ch), int(cw), int(ch)) +
		`<rect width="100%" height="100%" fill="#ffffff"/>`
}

func niceTicks(min, max float64) (float64, float64, float64) {
	if max <= min {
		max = min + 1
	}
	span := max - min
	raw := span / 5
	mag := math.Pow(10, math.Floor(math.Log10(raw)))
	norm := raw / mag
	step := mag
	switch {
	case norm <= 1:
		step = 1 * mag
	case norm <= 2:
		step = 2 * mag
	case norm <= 5:
		step = 5 * mag
	default:
		step = 10 * mag
	}
	lo := math.Floor(min/step) * step
	hi := math.Ceil(max/step) * step
	if lo == hi {
		hi = lo + step
	}
	return lo, hi, step
}

// renderXY 折线/散点/柱状/面积/雷达图
func renderXY(c *chart, kind string) string {
	var sb strings.Builder
	sb.WriteString(svgHeader())
	// 数据范围
	maxV := math.Inf(-1)
	minV := math.Inf(1)
	maxX, minX := math.Inf(-1), math.Inf(1)
	for _, s := range c.series {
		for _, v := range s.vals {
			if v > maxV {
				maxV = v
			}
			if v < minV {
				minV = v
			}
		}
		for _, x := range s.xs {
			if x > maxX {
				maxX = x
			}
			if x < minX {
				minX = x
			}
		}
	}
	if minV > 0 {
		minV = 0
	}
	if maxV <= minV {
		maxV = minV + 1
	}
	// 图例
	legend := len(c.series) > 1
	top := 30.0
	if legend {
		top = 62
		x := 60.0
		for i, s := range c.series {
			name := s.name
			if name == "" {
				name = fmt.Sprintf("系列 %d", i+1)
			}
			if len([]rune(name)) > 14 {
				name = string([]rune(name)[:14]) + "…"
			}
			sb.WriteString(fmt.Sprintf(`<rect x="%.0f" y="26" width="14" height="14" fill="%s"/><text x="%.0f" y="38" font-family="sans-serif" font-size="15" fill="#333">%s</text>`,
				x, colorOf(i), x+20, esc(name)))
			x += 210
		}
	}
	left, right, bottom := 78.0, 30.0, 62.0
	plotW := cw - left - right
	plotH := ch - top - bottom

	// 雷达图单独处理
	if kind == "radar" {
		return sb.String() + renderRadar(c, left, top, plotW, plotH) + `</svg>`
	}

	if kind == "scatter" && maxX > minX {
		// 数值 X 轴
	} else {
		minX, maxX = 0, 0
	}

	lo, hi, step := niceTicks(minV, maxV)
	yOf := func(v float64) float64 { return top + plotH - (v-lo)/(hi-lo)*plotH }

	// 网格 + Y 轴刻度
	for v := lo; v <= hi+step/2; v += step {
		y := yOf(v)
		sb.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#e3e3e3" stroke-width="1"/>`, left, y, left+plotW, y))
		sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="end" font-family="sans-serif" font-size="14" fill="#555">%s</text>`,
			left-8, y+5, formatTick(v)))
	}
	// 坐标轴
	sb.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#999" stroke-width="1.2"/>`, left, top, left, top+plotH))
	sb.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#999" stroke-width="1.2"/>`, left, top+plotH, left+plotW, top+plotH))

	// X 轴标签
	if kind != "scatter" || maxX <= minX {
		n := 0
		for _, s := range c.series {
			if len(s.cats) > n {
				n = len(s.cats)
			}
			if len(s.vals) > n {
				n = len(s.vals)
			}
		}
		if n > 0 {
			labelEvery := 1
			if n > 12 {
				labelEvery = int(math.Ceil(float64(n) / 12))
			}
			cats := c.series[0].cats
			for i := 0; i < n; i += labelEvery {
				x := left + (float64(i)+0.5)/float64(n)*plotW
				txt := ""
				if i < len(cats) {
					txt = cats[i]
				}
				if len([]rune(txt)) > 10 {
					txt = string([]rune(txt)[:10]) + "…"
				}
				sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#555">%s</text>`,
					x, top+plotH+20, esc(txt)))
			}
		}
	} else {
		for i := 0; i <= 5; i++ {
			xv := minX + (maxX-minX)*float64(i)/5
			x := left + float64(i)/5*plotW
			sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#555">%s</text>`,
				x, top+plotH+20, formatTick(xv)))
		}
	}

	nCat := 0
	for _, s := range c.series {
		if len(s.vals) > nCat {
			nCat = len(s.vals)
		}
	}
	// 绘制系列
	for si, s := range c.series {
		col := s.color
		if col == "" {
			col = colorOf(si)
		}
		groupW := plotW / math.Max(float64(nCat), 1)
		barW := groupW * 0.7 / math.Max(float64(len(c.series)), 1)
		var pts []string
		for i, v := range s.vals {
			var x float64
			if kind == "scatter" && i < len(s.xs) && maxX > minX {
				x = left + (s.xs[i]-minX)/(maxX-minX)*plotW
			} else {
				x = left + (float64(i)+0.5)*groupW
			}
			y := yOf(v)
			pts = append(pts, fmt.Sprintf("%.1f,%.1f", x, y))
			switch kind {
			case "bar":
				bx := left + float64(i)*groupW + groupW*0.15 + float64(si)*barW
				sb.WriteString(fmt.Sprintf(`<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" fill="%s"/>`,
					bx, y, math.Max(barW-1, 1), math.Max(top+plotH-y, 0), col))
			case "scatter":
				sb.WriteString(fmt.Sprintf(`<circle cx="%.1f" cy="%.1f" r="4" fill="%s"/>`, x, y, col))
			}
		}
		if len(pts) > 1 {
			switch kind {
			case "line":
				sb.WriteString(fmt.Sprintf(`<polyline points="%s" fill="none" stroke="%s" stroke-width="2.2"/>`, strings.Join(pts, " "), col))
				for _, p := range pts {
					parts := strings.Split(p, ",")
					sb.WriteString(fmt.Sprintf(`<circle cx="%s" cy="%s" r="3" fill="%s"/>`, parts[0], parts[1], col))
				}
			case "area":
				by := top + plotH
				poly := fmt.Sprintf("%s %.1f,%.1f %s %.1f,%.1f", pts[0], left, by, pts[len(pts)-1], left, by)
				sb.WriteString(fmt.Sprintf(`<polygon points="%s" fill="%s" fill-opacity="0.35" stroke="%s" stroke-width="1.6"/>`, poly, col, col))
			case "scatter":
				sb.WriteString(fmt.Sprintf(`<polyline points="%s" fill="none" stroke="%s" stroke-width="1.6"/>`, strings.Join(pts, " "), col))
			}
		}
	}
	sb.WriteString(`</svg>`)
	return sb.String()
}

func renderRadar(c *chart, left, top, w, h float64) string {
	var sb strings.Builder
	cx, cy := left+w/2, top+h/2
	r := math.Min(w, h) * 0.42
	n := 0
	for _, s := range c.series {
		if len(s.vals) > n {
			n = len(s.vals)
		}
	}
	if n < 3 {
		return ""
	}
	maxV := 0.0
	for _, s := range c.series {
		for _, v := range s.vals {
			if v > maxV {
				maxV = v
			}
		}
	}
	if maxV <= 0 {
		maxV = 1
	}
	// 网格环
	for ring := 1; ring <= 4; ring++ {
		rr := r * float64(ring) / 4
		var pts []string
		for i := 0; i < n; i++ {
			a := -math.Pi/2 + 2*math.Pi*float64(i)/float64(n)
			pts = append(pts, fmt.Sprintf("%.1f,%.1f", cx+rr*math.Cos(a), cy+rr*math.Sin(a)))
		}
		sb.WriteString(fmt.Sprintf(`<polygon points="%s" fill="none" stroke="#ddd"/>`, strings.Join(pts, " ")))
	}
	for si, s := range c.series {
		col := s.color
		if col == "" {
			col = colorOf(si)
		}
		var pts []string
		for i, v := range s.vals {
			a := -math.Pi/2 + 2*math.Pi*float64(i)/float64(n)
			rr := r * v / maxV
			pts = append(pts, fmt.Sprintf("%.1f,%.1f", cx+rr*math.Cos(a), cy+rr*math.Sin(a)))
		}
		sb.WriteString(fmt.Sprintf(`<polygon points="%s" fill="%s" fill-opacity="0.25" stroke="%s" stroke-width="2"/>`, strings.Join(pts, " "), col, col))
	}
	return sb.String()
}

func renderPie(c *chart) string {
	var sb strings.Builder
	sb.WriteString(svgHeader())
	s := c.series[0]
	total := 0.0
	for _, v := range s.vals {
		total += math.Abs(v)
	}
	if total == 0 {
		total = 1
	}
	cx, cy, r := 300.0, 290.0, 180.0
	angle := -math.Pi / 2
	for i, v := range s.vals {
		frac := math.Abs(v) / total
		next := angle + frac*2*math.Pi
		x1, y1 := cx+r*math.Cos(angle), cy+r*math.Sin(angle)
		x2, y2 := cx+r*math.Cos(next), cy+r*math.Sin(next)
		large := 0
		if frac > 0.5 {
			large = 1
		}
		sb.WriteString(fmt.Sprintf(`<path d="M%.1f,%.1f L%.1f,%.1f A%.1f,%.1f 0 %d,1 %.1f,%.1f Z" fill="%s" stroke="#fff" stroke-width="1.5"/>`,
			cx, cy, x1, y1, r, r, large, x2, y2, colorOf(i)))
		// 百分比标签
		mid := (angle + next) / 2
		if frac > 0.04 {
			lx, ly := cx+r*0.65*math.Cos(mid), cy+r*0.65*math.Sin(mid)
			sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#fff">%.0f%%</text>`, lx, ly, frac*100))
		}
		angle = next
	}
	// 图例
	x := 560.0
	y := 120.0
	for i := range s.vals {
		name := ""
		if i < len(s.cats) {
			name = s.cats[i]
		}
		if name == "" {
			name = fmt.Sprintf("项目 %d", i+1)
		}
		if len([]rune(name)) > 16 {
			name = string([]rune(name)[:16]) + "…"
		}
		sb.WriteString(fmt.Sprintf(`<rect x="%.0f" y="%.0f" width="14" height="14" fill="%s"/><text x="%.0f" y="%.0f" font-family="sans-serif" font-size="15" fill="#333">%s</text>`,
			x, y, colorOf(i), x+20, y+12, esc(name)))
		y += 26
		if y > ch-30 {
			break
		}
	}
	sb.WriteString(`</svg>`)
	return sb.String()
}

func formatTick(v float64) string {
	if math.Abs(v) >= 10000 {
		return fmt.Sprintf("%.0f", v)
	}
	if v == math.Trunc(v) {
		return fmt.Sprintf("%.0f", v)
	}
	return fmt.Sprintf("%.2f", v)
}
