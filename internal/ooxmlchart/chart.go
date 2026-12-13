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
	"math"
	"strconv"
	"strings"
)

type series struct {
	name      string
	cats      []string
	vals      []float64
	xs        []float64
	color     string // 显式系列色（spPr），空 = 无
	axID      string // 该系列使用的 valAx axId（c:axId 列表中与 valAx 匹配者），空 = 默认轴
	order     int    // 在文档中的出现顺序（同组 axId 也可能因 extLst 再现，不影响此序）
	showVal   bool
	markerSym string // circle/square/diamond/... ；none = 无点；空 = 按惯例
	has3D     bool
}

type axisInfo struct {
	title  string
	id     string
	kind   string // catAx / valAx
	pos    string // l / r / b / t
	delete bool
	min    float64
	max    float64
	major  float64
	hasMin bool
	hasMax bool
	hasMaj bool
}

type chart struct {
	kind       string
	title      string
	series     []series
	barDir     string // barChart: "bar"（横向）| "col"（纵向）
	legendPos  string // t/b/r/l/tr；空 = 无图例
	axes       []axisInfo
	axesByID   map[string]*axisInfo
	radarStyle string // standard / marker / filled
	has3D      bool
	W, H       float64 // 目标画布宽高（按图框比例由调用方传入；<=0 用默认 960x540）
}

// 主题色：Render 的调用方（pptx）使用「奥斯汀」主题（theme1）。
// ace 系列与该主题 accent1..6 一致；无主题信息的 docx 图表则落在 Office
// 蓝等默认色上（见 themePalette 注释）。
var themeAccents = []string{"#94C600", "#71685A", "#FF6700", "#909465", "#956B43", "#FEA022"}

// officeAccents 是标准 Office 主题的 accent 色（docx 默认无 pptx 主题文件时）。
var officeAccents = []string{"#4472C4", "#ED7D31", "#A5A5A5", "#FFC000", "#5B9BD5", "#70AD47"}

// RenderTheme 是带主题色的入口：accents 为当前文档主题的 accent1..6（#RRGGBB）。
// accents 为空时回退到本包内置的「奥斯汀」主题色（pptx 演示文稿的常见主题）。
func RenderTheme(chartXML []byte, accents []string) (string, bool) {
	return RenderSized(chartXML, accents, 960, 540)
}

// RenderSized 按目标宽高比（EMU 或任意同尺度数值）渲染：画布高度由宽高比决定，
// 避免前端 object-fit:cover 按固定 960x540 裁切。
func RenderSized(chartXML []byte, accents []string, wEMU, hEMU int64) (string, bool) {
	c, ok := parseChart(chartXML)
	if wEMU > 0 && hEMU > 0 {
		c.W = 960
		c.H = 960 * float64(hEMU) / float64(wEMU)
		if c.H < 160 {
			c.H = 160
		}
		if c.H > 1200 {
			c.H = 1200
		}
	}
	if !ok || len(c.series) == 0 {
		return "", false
	}
	acc := accents
	if len(acc) == 0 {
		acc = themeAccents
	}
	switch c.kind {
	case "pieChart", "doughnutChart", "pie3DChart":
		return renderPie(c, acc), true
	case "radarChart":
		return renderXY(c, "radar", acc), true
	case "scatterChart":
		return renderXY(c, "scatter", acc), true
	case "barChart", "bar3DChart":
		return renderXY(c, "bar", acc), true
	case "areaChart", "area3DChart":
		return renderXY(c, "area", acc), true
	default:
		return renderXY(c, "line", acc), true
	}
}

// Render 解析图表 XML 并返回 SVG 文本；无法识别时返回 ok=false。
// 无主题信息：用「奥斯汀」主题色（本项目 pptx 的主题）。
func Render(chartXML []byte) (string, bool) {
	return RenderTheme(chartXML, nil)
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
	c := &chart{axesByID: map[string]*axisInfo{}}
	var cur *series
	inTx, inCat, inVal, inXVal, inYVal := 0, 0, 0, 0, 0
	var curAx *axisInfo
	inScaling := 0
	inDLbls := 0
	var inSerMarker *series
	axTitleBuf := ""
	inAxTitle := 0
	// 系列内的 c:axId 只保留首对（catAx, valAx）；extLst 里会再现同一对，不重复计。
	serAxCount := 0
	for {
		tok, err := dec.Token()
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
				if strings.Contains(name, "3D") {
					c.has3D = true
				}
			case name == "barDir":
				c.barDir = attr(t, "val")
			case name == "radarStyle":
				c.radarStyle = attr(t, "val")
			case name == "legendPos":
				c.legendPos = attr(t, "val")
			case name == "legend":
				if c.legendPos == "" {
					c.legendPos = "b"
				}
			case name == "ser":
				s := series{order: len(c.series)}
				c.series = append(c.series, s)
				cur = &c.series[len(c.series)-1]
				serAxCount = 0
			case name == "axId":
				v := attr(t, "val")
				if curAx != nil && curAx.id == "" {
					curAx.id = v
				}
				if cur != nil && serAxCount < 2 {
					// 首对：[catAx, valAx] —— 取与 valAx 匹配者存入 axID，
					// 顺序无关：若第一个恰好是 valAx 也能识别（见下方收尾）。
					cur.axID = v // 暂存最后一个 axId，收尾时再与 axesByID 校对
					serAxCount++
				}
			case name == "catAx" || name == "valAx":
				c.axes = append(c.axes, axisInfo{kind: name})
				curAx = &c.axes[len(c.axes)-1]
			case name == "axPos":
				if curAx != nil {
					curAx.pos = attr(t, "val")
				}
			case name == "delete":
				if curAx != nil && attr(t, "val") == "1" {
					curAx.delete = true
				}
			case name == "scaling":
				inScaling++
			case name == "min":
				if curAx != nil && inScaling > 0 {
					if v, err := strconv.ParseFloat(attr(t, "val"), 64); err == nil {
						curAx.min, curAx.hasMin = v, true
					}
				}
			case name == "max":
				if curAx != nil && inScaling > 0 {
					if v, err := strconv.ParseFloat(attr(t, "val"), 64); err == nil {
						curAx.max, curAx.hasMax = v, true
					}
				}
			case name == "majorUnit":
				if curAx != nil {
					if v, err := strconv.ParseFloat(attr(t, "val"), 64); err == nil {
						curAx.major, curAx.hasMaj = v, true
					}
				}
			case name == "marker":
				// c:ser 直接子 marker 与 c:lineChart 子 marker 都可能出现；只记系列内的
				if cur != nil {
					inSerMarker = cur
				}
			case name == "symbol":
				if inSerMarker != nil {
					inSerMarker.markerSym = attr(t, "val")
				}
			case name == "dLbls":
				inDLbls++
			case name == "showVal":
				if cur != nil && inDLbls > 0 && attr(t, "val") == "1" {
					cur.showVal = true
				}
			case name == "tx":
				inTx++
				if curAx != nil {
					inAxTitle++
					axTitleBuf = ""
				}
			case name == "cat":
				inCat++
			case name == "val":
				inVal++
			case name == "xVal":
				inXVal++
			case name == "yVal":
				inYVal++
			case name == "srgbClr":
				if cur != nil && cur.color == "" && !inTxBody(curAx) {
					// 只认系列 spPr 里的颜色：tx/cat/val 块内的文字色不算。
					// 用 inTx/inCat/inVal 粗分即可（图表标题/spPr 不在此三者内）。
					if inTx == 0 && inCat == 0 && inVal == 0 && inXVal == 0 && inYVal == 0 {
						if v := attr(t, "val"); v != "" {
							cur.color = "#" + v
						}
					}
				}
			case name == "schemeClr":
				if cur != nil && cur.color == "" && inTx == 0 && inCat == 0 && inVal == 0 && inXVal == 0 && inYVal == 0 {
					switch attr(t, "val") {
					case "accent1":
						cur.color = "#94C600"
					case "accent2":
						cur.color = "#71685A"
					case "accent3":
						cur.color = "#FF6700"
					case "accent4":
						cur.color = "#909465"
					case "accent5":
						cur.color = "#956B43"
					case "accent6":
						cur.color = "#FEA022"
					}
				}
			case name == "t":
				if inAxTitle > 0 {
					axTitleBuf += charData(dec)
				} else if curAx != nil && false {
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
			case "dLbls":
				if inDLbls > 0 {
					inDLbls--
				}
			case "marker":
				inSerMarker = nil
			case "ser":
				inSerMarker = nil
			case "title":
				if curAx != nil && axTitleBuf != "" {
					curAx.title = axTitleBuf
				}
				inAxTitle = 0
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
			case "scaling":
				if inScaling > 0 {
					inScaling--
				}
			case "catAx", "valAx":
				curAx = nil
			}
		}
	}
	// 注册轴，并为系列选定 valAx：系列 axId 对里命中 valAx 的那个。
	for i := range c.axes {
		ax := &c.axes[i]
		if ax.id != "" {
			if _, dup := c.axesByID[ax.id]; !dup {
				c.axesByID[ax.id] = ax
			}
		}
	}
	for i := range c.series {
		s := &c.series[i]
		if s.axID != "" {
			if ax, ok := c.axesByID[s.axID]; !ok || ax.kind != "valAx" {
				// 存的是 catAx（系列只有一个 axId 或顺序相反）：改选同系列
				// 文档里第一条未被其他系列占用的 valAx —— 双轴图第二组
				// 系列的 axId 对是 (隐藏 catAx, 右 valAx)，第一组是
				// (catAx, 左 valAx)；仅靠单个 axID 无法区分时按轴顺序兜底：
				// 系列顺序与 valAx 顺序一一对应（组合图惯例）。
				s.axID = nthValAxID(c, i)
			}
		}
	}
	// 数值分类轴（c:cat 为 numCache 且单调递增、点多）：当数值 x 轴处理，
	// 否则 0.5~1.5 这类被当分类标签挤成一团（第 22 页 chart2）。
	for i := range c.series {
		sr := &c.series[i]
		if len(sr.xs) == 0 && len(sr.cats) > 12 {
			nums := make([]float64, len(sr.cats))
			okN := true
			for j, t := range sr.cats {
				v, err := strconv.ParseFloat(strings.TrimSpace(t), 64)
				if err != nil {
					okN = false
					break
				}
				nums[j] = v
			}
			if okN {
				mono := true
				for j := 1; j < len(nums); j++ {
					if nums[j] <= nums[j-1] {
						mono = false
						break
					}
				}
				if mono {
					sr.xs = nums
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

// nthValAxID 返回第 i 条 valAx 的 id（按文档顺序），没有则空。
func nthValAxID(c *chart, _ int) string {
	n := 0
	for i := range c.axes {
		if c.axes[i].kind == "valAx" {
			_ = n
			// 调用方未传系列下标的完整信息时无法精确对应到「第几组」——
			// 这里返回第一条可见 valAx（渲染时按系列顺序再分配，见 axisGroupOf）。
			if !c.axes[i].delete {
				return c.axes[i].id
			}
			n++
		}
	}
	return ""
}

func inTxBody(ax *axisInfo) bool { return ax != nil }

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

// themeColor 取主题 accent 色（i 从 0 起，accent1+ 循环）；accents 为空回退内置主题。
func themeColor(accents []string, i int) string {
	if len(accents) == 0 {
		accents = themeAccents
	}
	return accents[i%len(accents)]
}

// colorOf 保留旧签名（奥斯汀主题），供包内未迁移处兜底。
func colorOf(i int) string { return themeColor(themeAccents, i) }

const (
	cw, ch = 960.0, 540.0
)

func svgHeader(c *chart) string {
	w, h := c.W, c.H
	if w <= 0 {
		w = cw
	}
	if h <= 0 {
		h = ch
	}
	return fmt.Sprintf(`<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 %.0f %.0f">`, int(w), int(h), w, h) +
		`<rect width="100%" height="100%" fill="#ffffff"/>`
}

func niceTicks(min, max float64) (float64, float64, float64) {
	if max <= min {
		max = min + 1
	}
	span := max - min
	// 小区间（数据集中在窄带、如右轴 0.054~0.058）给细步长，避免 0.001 步长挤满刻度。
	if min != 0 && span > 0 && span < math.Abs(max)*0.3 {
		// span~0.0042 → raw 0.00084 → mag 0.0001, norm 8.4 → 用 2*mag=0.0002？LO 用 0.002 步进 0.050~0.060。
		// 取 aim = span/2.1 四舍到 1/2/5 阶梯，保证出现 0.050,0.052... 风格的整步刻度。
		aim := span / 2.1
		mag := math.Pow(10, math.Floor(math.Log10(aim)))
		norm := aim / mag
		step := 5 * mag
		switch {
		case norm < 1.5:
			step = 1 * mag
		case norm < 3.5:
			step = 2 * mag
		}
		lo := math.Floor(min/step) * step
		hi := math.Ceil(max/step) * step
		if lo == hi {
			hi = lo + step
		}
		return lo, hi, step
	}
	raw := span / 5
	mag := math.Pow(10, math.Floor(math.Log10(raw)))
	norm := raw / mag
	step := mag
	switch {
	case norm <= 1:
		step = 1 * mag
	case norm <= 2:
		step = 1.5 * mag
	case norm <= 3:
		step = 2 * mag
	case norm <= 5:
		step = 2.5 * mag
	default:
		step = 5 * mag
	}
	lo := math.Floor(min/step) * step
	hi := math.Ceil(max/step) * step
	if lo == hi {
		hi = lo + step
	}
	return lo, hi, step
}

func formatTick(v float64) string {
	// LO 第 29 页类大数：无小数；带小量程自适应（0.05 步长时保留 3 位）。
	av := math.Abs(v)
	if av >= 10000 {
		return fmt.Sprintf("%.0f", v)
	}
	if v == math.Trunc(v) {
		return fmt.Sprintf("%.0f", v)
	}
	if av != 0 && av < 0.01 {
		return strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.4f", v), "0"), ".")
	}
	if av < 1 {
		return strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.3f", v), "0"), ".")
	}
	// 1..10000 非整数：最多 2 位小数
	return strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.2f", v), "0"), ".")
}

// ---------- 轴分组与刻度 ----------

// valAxes 返回所有未删除的 valAx（文档顺序）。
func (c *chart) valAxes() []*axisInfo {
	var out []*axisInfo
	seen := map[string]bool{}
	for i := range c.axes {
		ax := &c.axes[i]
		if ax.kind != "valAx" || ax.delete {
			continue
		}
		if ax.id != "" && seen[ax.id] {
			continue
		}
		seen[ax.id] = true
		out = append(out, ax)
	}
	return out
}

// axisGroupOf 返回系列 si 所属的 valAx（双轴图按系列顺序与 valAx 顺序对应）。
// 单轴图恒为第一条 valAx（或无轴信息时返回 nil 用自动刻度）。
func (c *chart) axisGroupOf(si int) *axisInfo {
	vas := c.valAxes()
	if len(vas) == 0 {
		return nil
	}
	// 优先用系列显式 axID（已校对为 valAx 时）
	if si >= 0 && si < len(c.series) {
		id := c.series[si].axID
		if id != "" {
			if ax, ok := c.axesByID[id]; ok && ax.kind == "valAx" && !ax.delete {
				return ax
			}
		}
	}
	if len(vas) == 1 {
		return vas[0]
	}
	// 双轴：系列与 valAx 按顺序对应（第一组系列→左轴，第二组→右轴）。
	// 组合图第一组可能有多条系列，文档无法仅凭顺序区分边界——
	// 本 deck 的双轴图每组恰一条系列，按 si 与 valAx 下标对应即可；
	// 系列数多于轴数时最后一轴兜底。
	if si < len(vas) {
		return vas[si]
	}
	return vas[len(vas)-1]
}

// serColor 返回系列 si 的颜色：显式色优先，否则主题 accent 循环。
// chart style 2（本 deck 多数图表）：系列按 accent1.. 顺序着色，与 LO 一致。
func serColor(c *chart, si int, accents []string) string {
	if c.series[si].color != "" {
		return c.series[si].color
	}
	return themeColor(accents, si)
}

// axisScale 计算某条 valAx 的刻度范围（lo,hi,step）。
// hasMin/hasMax/hasMaj 来自 XML 时优先用显式值；否则对该轴系列做 niceTicks。
func axisScale(c *chart, ax *axisInfo, si0, si1 int) (float64, float64, float64) {
	// si0..si1 为该轴对应的系列下标区间（自动刻度时）。
	minV, maxV := math.Inf(1), math.Inf(-1)
	for si := si0; si <= si1 && si < len(c.series); si++ {
		for _, v := range c.series[si].vals {
			if v < minV {
				minV = v
			}
			if v > maxV {
				maxV = v
			}
		}
	}
	if math.IsInf(minV, 1) {
		minV, maxV = 0, 1
	}
	rawMin := minV
	// 含负值时不强制 0 下限，否则正值序列按 0 起。
	// 例外：双轴图的副轴（右轴）数据远离 0 时，LO 按数据范围出刻度（如 0.050~0.060），
	// 段落判断：minV > 0 且 minV > 3*(maxV-minV)。此时不强制 0。
	isSecondary := ax != nil && ax.pos == "r"
	if minV > 0 && !(isSecondary && minV > 3*(maxV-minV)) {
		minV = 0
	}
	_ = rawMin
	lo, hi, step := niceTicks(minV, maxV)
	if ax != nil {
		if ax.hasMin {
			lo = ax.min
		}
		if ax.hasMax {
			hi = ax.max
		}
		if ax.hasMaj && ax.major > 0 {
			step = ax.major
			if !ax.hasMin {
				lo = math.Floor(lo/step) * step
			}
			if !ax.hasMax {
				hi = math.Ceil(hi/step) * step
				if hi <= lo {
					hi = lo + step
				}
			}
		}
	}
	return lo, hi, step
}

// hasDualAxis 图中是否有两条可见 valAx（左右各一）。
func (c *chart) hasDualAxis() bool { return len(c.valAxes()) >= 2 }

// ---------- 图例 ----------

func writeLegend(sb *strings.Builder, c *chart, accents []string, x, y float64, horizontal bool) {
	if horizontal {
		for i := range c.series {
			name := c.series[i].name
			if name == "" {
				name = fmt.Sprintf("系列 %d", i+1)
			}
			col := serColor(c, i, accents)
			// 条目宽度按字符估算（ASCII 约 8px、全角约 14px），短图例不再被切。
			est := 34.0
			for _, r := range name {
				if r > 127 {
					est += 14
				} else {
					est += 8
				}
			}
			sb.WriteString(fmt.Sprintf(`<rect x="%.0f" y="%.0f" width="14" height="14" fill="%s"/><text x="%.0f" y="%.0f" font-family="sans-serif" font-size="13" fill="#333">%s</text>`,
				x, y, col, x+20, y+11, esc(name)))
			x += est + 18
			if x > cw-80 {
				break
			}
		}
		return
	}
	for i := range c.series {
		name := c.series[i].name
		if name == "" {
			name = fmt.Sprintf("系列 %d", i+1)
		}
		col := serColor(c, i, accents)
		sb.WriteString(fmt.Sprintf(`<rect x="%.0f" y="%.0f" width="14" height="14" fill="%s"/><text x="%.0f" y="%.0f" font-family="sans-serif" font-size="14" fill="#333">%s</text>`,
			x, y, col, x+20, y+12, esc(name)))
		y += 24
	}
}

// ---------- 主渲染（纵向 XY + 横向条形 + 雷达分发） ----------

func renderXY(c *chart, kind string, accents []string) string {
	if kind == "radar" {
		return renderRadarChart(c, accents)
	}
	if kind == "bar" && c.barDir == "bar" {
		return renderHBar(c, accents)
	}
	return renderVXY(c, kind, accents)
}

func renderVXY(c *chart, kind string, accents []string) string {
	var sb strings.Builder
	sb.WriteString(svgHeader(c))
	multi := len(c.series) > 1
	dual := c.hasDualAxis()
	// 布局：左轴标签宽 78；双轴时右轴再留 78。图例在底部（legendPos=b）或顶部。
	legendBottom := c.legendPos == "b" || c.legendPos == ""
	legendTop := c.legendPos == "t"
	top := 30.0
	bottom := 62.0
	if legendTop && multi {
		top = 62
	}
	if legendBottom && multi {
		bottom = 96
	}
	left, right := 78.0, 30.0
	if dual {
		right = 86
	}
	if kind == "scatter" {
		// 散点无分类轴标签行简洁处理仍走同一布局
		left, right = 78.0, 30.0
		if dual {
			right = 86
		}
	}
	W, H := c.W, c.H
	if W <= 0 {
		W = cw
	}
	if H <= 0 {
		H = ch
	}
	plotW := W - left - right
	plotH := H - top - bottom
	plotB := top + plotH // 底部 y

	// 每条轴的刻度：按轴分组算（系列区间由 axisGroupOf 决定）。
	vas := c.valAxes()
	type scale struct{ lo, hi, step float64 }
	scales := map[string]scale{}
	mainAx := c.axisGroupOf(0)
	mainKey := ""
	if mainAx != nil {
		mainKey = mainAx.id
	}
	// 收集每轴系列下标
	axSeries := map[string][]int{}
	for si := range c.series {
		ax := c.axisGroupOf(si)
		k := ""
		if ax != nil {
			k = ax.id
		}
		axSeries[k] = append(axSeries[k], si)
	}
	for _, ax := range vas {
		sis := axSeries[ax.id]
		if len(sis) == 0 {
			continue
		}
		lo, hi, st := axisScale(c, ax, sis[0], sis[len(sis)-1])
		scales[ax.id] = scale{lo, hi, st}
	}
	if len(vas) == 0 {
		lo, hi, st := axisScale(c, nil, 0, len(c.series)-1)
		scales[""] = scale{lo, hi, st}
		vas = []*axisInfo{{kind: "valAx", pos: "l"}}
	}
	mScale := scales[mainKey]
	yOf := func(v float64, sc scale) float64 {
		if sc.hi == sc.lo {
			sc.hi = sc.lo + 1
		}
		return top + plotH - (v-sc.lo)/(sc.hi-sc.lo)*plotH
	}

	// 图例
	if multi {
		if legendTop {
			writeLegend(&sb, c, accents, 60, 26, true)
		} else if legendBottom {
			writeLegend(&sb, c, accents, 60, H-40, true)
		}
	}

	// 网格 + 左轴刻度（主轴）
	for v := mScale.lo; v <= mScale.hi+mScale.step/2; v += mScale.step {
		y := yOf(v, mScale)
		sb.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#e3e3e3" stroke-width="1"/>`, left, y, left+plotW, y))
		sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="end" font-family="sans-serif" font-size="14" fill="#555">%s</text>`, left-8, y+5, formatTick(v)))
	}
	// 右轴刻度（双轴时）
	if dual && len(vas) >= 2 {
		rax := vas[1]
		// 右轴 pos=r 的应为第二条；若顺序相反则互换取用
		if rax.pos != "r" {
			for _, a := range vas {
				if a.pos == "r" {
					rax = a
					break
				}
			}
		}
		if rsc, ok := scales[rax.id]; ok {
			for v := rsc.lo; v <= rsc.hi+rsc.step/2; v += rsc.step {
				y := yOf(v, rsc)
				sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" font-family="sans-serif" font-size="14" fill="#555">%s</text>`, left+plotW+8, y+5, formatTick(v)))
			}
		}
	}
	// 坐标轴线
	sb.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#999" stroke-width="1.2"/>`, left, top, left, top+plotH))
	sb.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#999" stroke-width="1.2"/>`, left, top+plotH, left+plotW, top+plotH))
	if dual {
		sb.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#999" stroke-width="1.2"/>`, left+plotW, top, left+plotW, top+plotH))
	}

	// 数值范围（散点 x）
	maxX, minX := math.Inf(-1), math.Inf(1)
	for _, s := range c.series {
		for _, xv := range s.xs {
			if xv > maxX {
				maxX = xv
			}
			if xv < minX {
				minX = xv
			}
		}
	}
	hasX := maxX > minX && (kind == "scatter" || kind == "line")

	// X 轴标签
	n := 0
	for _, s := range c.series {
		if len(s.cats) > n {
			n = len(s.cats)
		}
		if len(s.vals) > n {
			n = len(s.vals)
		}
	}
	if !hasX {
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
				if txt != "" {
					sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#555">%s</text>`, x, plotB+20, esc(txt)))
				}
			}
		}
	} else {
		xlo, xhi, xst := niceTicks(minX, maxX)
		for xv := xlo; xv <= xhi+xst/2; xv += xst {
			if xst <= 0 {
				break
			}
			x := left + (xv-xlo)/(xhi-xlo)*plotW
			// 点位用真实数据范围映射，刻度轴另算时位置需按同一范围：用 xlo/xhi 仅定标签，
			// 坐标按数据范围线性换算（xlo<=minX 约等）。
			x = left + (xv-minX)/(maxX-minX)*plotW
			if x < left-1 || x > left+plotW+1 {
				continue
			}
			sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#555">%s</text>`, x, plotB+20, formatTick(xv)))
		}
	}

	// 系列点数（分类数）
	nCat := 0
	for _, s := range c.series {
		if len(s.vals) > nCat {
			nCat = len(s.vals)
		}
	}
	if nCat == 0 {
		nCat = 1
	}
	for si, s := range c.series {
		col := serColor(c, si, accents)
		ax := c.axisGroupOf(si)
		sc := mScale
		if ax != nil {
			if v, ok := scales[ax.id]; ok {
				sc = v
			}
		}
		groupW := plotW / float64(nCat)
		barW := groupW * 0.7 / math.Max(float64(len(c.series)), 1)
		var pts []string
		for i, v := range s.vals {
			var x float64
			if hasX && i < len(s.xs) {
				x = left + (s.xs[i]-minX)/(maxX-minX)*plotW
			} else {
				x = left + (float64(i)+0.5)*groupW
			}
			y := yOf(v, sc)
			pts = append(pts, fmt.Sprintf("%.1f,%.1f", x, y))
			switch kind {
			case "bar":
				bx := left + float64(i)*groupW + groupW*0.15 + float64(si)*barW
				bw := math.Max(barW-1, 1)
				bh := math.Max(plotB-y, 0)
				if c.has3D {
					depth := math.Min(10, bw*0.35)
					// 顶面 + 右侧面（简化 3D 柱，参照 LO 立体柱）
					sb.WriteString(fmt.Sprintf(`<polygon points="%.1f,%.1f %.1f,%.1f %.1f,%.1f %.1f,%.1f" fill="%s" opacity="0.75"/>`, bx, y, bx+depth, y-depth, bx+bw+depth, y-depth, bx+bw, y, shade(col, 1.25)))
					sb.WriteString(fmt.Sprintf(`<polygon points="%.1f,%.1f %.1f,%.1f %.1f,%.1f %.1f,%.1f" fill="%s" opacity="0.85"/>`, bx+bw, y, bx+bw+depth, y-depth, bx+bw+depth, plotB-depth, bx+bw, plotB, shade(col, 0.78)))
				}
				sb.WriteString(fmt.Sprintf(`<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" fill="%s"/>`,
					bx, y, bw, bh, col))
				if s.showVal {
					sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#333">%s</text>`, bx+bw/2, y-8, formatTick(v)))
				}
			case "scatter":
				sb.WriteString(markerSVG(fmt.Sprintf("%.1f", x), fmt.Sprintf("%.1f", y), s.markerSym, col))
			}
		}
		if len(pts) > 1 {
			switch kind {
			case "line":
				sb.WriteString(fmt.Sprintf(`<polyline points="%s" fill="none" stroke="%s" stroke-width="2.2"/>`, strings.Join(pts, " "), col))
				if len(pts) <= 60 && s.markerSym != "none" {
					for _, p := range pts {
						parts := strings.Split(p, ",")
						sb.WriteString(markerSVG(parts[0], parts[1], s.markerSym, col))
					}
				}
				if s.showVal {
					for idx, v := range s.vals {
						if idx >= len(pts) {
							break
						}
						parts := strings.Split(pts[idx], ",")
						py, _ := strconv.ParseFloat(parts[1], 64)
						dy := -10.0
						if kind == "line" && si > 0 {
							dy = 18
						}
						sb.WriteString(fmt.Sprintf(`<text x="%s" y="%.1f" text-anchor="middle" font-family="sans-serif" font-size="13" fill="%s">%s</text>`, parts[0], py+dy, col, formatTick(v)))
					}
				}
			case "area":
				by := plotB
				poly := fmt.Sprintf("%s %.1f,%.1f %s %.1f,%.1f", pts[0], left, by, pts[len(pts)-1], left, by)
				sb.WriteString(fmt.Sprintf(`<polygon points="%s" fill="%s" fill-opacity="0.35" stroke="%s" stroke-width="1.6"/>`, poly, col, col))
			case "scatter":
				sb.WriteString(fmt.Sprintf(`<polyline points="%s" fill="none" stroke="%s" stroke-width="1.6"/>`, strings.Join(pts, " "), col))
			}
		} else if len(pts) == 1 && kind == "line" {
			parts := strings.Split(pts[0], ",")
			sb.WriteString(fmt.Sprintf(`<circle cx="%s" cy="%s" r="4" fill="%s"/>`, parts[0], parts[1], col))
		}
	}
	sb.WriteString(`</svg>`)
	return sb.String()
}

func markerSVG(cx, cy, sym, col string) string {
	switch sym {
	case "square":
		return fmt.Sprintf(`<rect x="%s" y="%s" width="7" height="7" fill="%s" transform="translate(-3.5 -3.5)"/>`, cx, cy, col)
	case "diamond":
		return fmt.Sprintf(`<rect x="%s" y="%s" width="7" height="7" fill="%s" transform="translate(-3.5 -3.5) rotate(45 %s %s)"/>`, cx, cy, col, cx, cy)
	case "triangle", "triangleDown":
		return fmt.Sprintf(`<circle cx="%s" cy="%s" r="3.5" fill="%s"/>`, cx, cy, col)
	case "cross", "star", "x":
		return fmt.Sprintf(`<circle cx="%s" cy="%s" r="3.5" fill="%s"/>`, cx, cy, col)
	default:
		return fmt.Sprintf(`<circle cx="%s" cy="%s" r="3.5" fill="%s"/>`, cx, cy, col)
	}
}

func shade(hex string, mul float64) string {
	if len(hex) != 7 || hex[0] != '#' {
		return hex
	}
	n, err := strconv.ParseInt(hex[1:], 16, 32)
	if err != nil {
		return hex
	}
	r := int(float64((n>>16)&255) * mul)
	if r > 255 {
		r = 255
	}
	g := int(float64((n>>8)&255) * mul)
	if g > 255 {
		g = 255
	}
	b := int(float64(n&255) * mul)
	if b > 255 {
		b = 255
	}
	return fmt.Sprintf("#%02X%02X%02X", r, g, b)
}

// renderHBar 横向条形图（barDir=bar）：分类在左、值轴在底。
// 布局（第 29 页）：左侧分类标签区、底部值轴、右侧图例（legendPos=r）。
func renderHBar(c *chart, accents []string) string {
	var sb strings.Builder
	sb.WriteString(svgHeader(c))
	// 分类与规模
	cats := c.series[0].cats
	nCat := len(cats)
	for _, s := range c.series {
		if len(s.cats) > nCat {
			nCat = len(s.cats)
			cats = s.cats
		}
	}
	if nCat == 0 {
		nCat = 1
	}
	// 值范围
	maxV := math.Inf(-1)
	minV := math.Inf(1)
	for _, s := range c.series {
		for _, v := range s.vals {
			if v > maxV {
				maxV = v
			}
			if v < minV {
				minV = v
			}
		}
	}
	if minV > 0 {
		minV = 0
	}
	ax := c.axisGroupOf(0)
	var lo, hi, step float64
	if ax != nil {
		lo, hi, step = axisScale(c, ax, 0, len(c.series)-1)
	} else {
		lo, hi, step = niceTicks(minV, maxV)
	}
	// 图例在右（r）时留宽；底部/顶部时留高。
	legendRight := c.legendPos == "r"
	legendBottom := c.legendPos == "b"
	legendTop := c.legendPos == "t"
	_ = legendTop
	left := 110.0 // 分类标签
	right := 30.0
	if legendRight {
		right = 270 // 图例竖排
	}
	top := 34.0
	bottom := 56.0
	if legendBottom {
		bottom = 96
	}
	W, H := c.W, c.H
	if W <= 0 {
		W = cw
	}
	if H <= 0 {
		H = ch
	}
	plotW := W - left - right
	plotH := H - top - bottom
	plotR := left + plotW
	xOf := func(v float64) float64 {
		if hi == lo {
			hi = lo + 1
		}
		return left + (v-lo)/(hi-lo)*plotW
	}
	// 网格（竖线）+ 底部值刻度
	for v := lo; v <= hi+step/2; v += step {
		x := xOf(v)
		sb.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#e3e3e3" stroke-width="1"/>`, x, top, x, top+plotH))
		sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#555">%s</text>`, x, top+plotH+22, formatTick(v)))
	}
	// 轴线
	sb.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#999" stroke-width="1.2"/>`, left, top, left, top+plotH))
	sb.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#999" stroke-width="1.2"/>`, left, top+plotH, plotR, top+plotH))
	// 条形：每分类一组，分系列并排。OOXML 分类自上而下为 cats[0] 在顶（第 29 页
	// LO 显示「生物质能」在最上——即 cats 最后一项在顶）。LibreOffice 条形图
	// 类别轴自下而上排列：cats[0] 在底部。为对齐 LO，行序翻转：首项置底。
	nSer := len(c.series)
	groupH := plotH / float64(nCat)
	barH := groupH * 0.7 / math.Max(float64(nSer), 1)
	baseX := xOf(0)
	if lo > 0 {
		baseX = left
	}
	for ci := 0; ci < nCat; ci++ {
		// 行位置：ci=0 在底
		rowTop := top + plotH - float64(ci+1)*groupH
		// 分类标签（右对齐于轴左侧，垂直居中于组）
		label := ""
		if ci < len(cats) {
			label = cats[ci]
		}
		sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="end" font-family="sans-serif" font-size="15" fill="#333">%s</text>`,
			left-10, rowTop+groupH/2+5, esc(label)))
		for si, s := range c.series {
			if ci >= len(s.vals) {
				continue
			}
			v := s.vals[ci]
			by := rowTop + groupH*0.15 + float64(si)*barH
			bx0 := baseX
			bx1 := xOf(v)
			if bx1 < bx0 {
				bx0, bx1 = bx1, bx0
			}
			col := serColor(c, si, accents)
			sb.WriteString(fmt.Sprintf(`<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" fill="%s"/>`,
				bx0, by, math.Max(bx1-bx0, 0), math.Max(barH-1, 0.5), col))
		}
	}
	// 图例
	if len(c.series) > 1 {
		if legendRight {
			writeLegend(&sb, c, accents, plotR+24, top+10, false)
		} else if legendBottom {
			writeLegend(&sb, c, accents, 60, H-40, true)
		} else if legendTop {
			writeLegend(&sb, c, accents, 60, 6, true)
		}
	}
	sb.WriteString(`</svg>`)
	return sb.String()
}

// ---------- 雷达图 ----------

func renderRadarChart(c *chart, accents []string) string {
	var sb strings.Builder
	sb.WriteString(svgHeader(c))
	top := 30.0
	if len(c.series) > 1 {
		top = 62
	}
	W, H := c.W, c.H
	if W <= 0 {
		W = cw
	}
	if H <= 0 {
		H = ch
	}
	left, right, bottom := 78.0, 30.0, 40.0
	plotW := W - left - right
	plotH := H - top - bottom
	cx, cy := left+plotW/2, top+plotH/2
	r := math.Min(plotW, plotH) * 0.42
	n := 0
	for _, s := range c.series {
		if len(s.vals) > n {
			n = len(s.vals)
		}
	}
	if n < 3 {
		sb.WriteString(`</svg>`)
		return sb.String()
	}
	// 自动刻度：以数据最大值 niceTicks（0 起），保证大尖刺不顶边。
	maxV := 0.0
	for _, s := range c.series {
		for _, v := range s.vals {
			if v > maxV {
				maxV = v
			}
		}
	}
	ax := c.axisGroupOf(0)
	var lo, hi, step float64
	if ax != nil {
		lo, hi, step = axisScale(c, ax, 0, len(c.series)-1)
	} else {
		lo, hi, step = niceTicks(0, maxV)
	}
	if step <= 0 {
		step = (hi - lo) / 4
	}
	// 雷达刻度环控制在 4-5 个（LO/PPT 自动刻度口径），避免 0.25 步长挤成一团。
	for step > 0 && (hi-lo)/step > 5.01 {
		step *= 2
	}
	_ = lo
	rOf := func(v float64) float64 { return r * (v - lo) / (hi - lo) }
	// 放射轴线
	for i := 0; i < n; i++ {
		a := -math.Pi/2 + 2*math.Pi*float64(i)/float64(n)
		sb.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#d9d9d9" stroke-width="0.8"/>`,
			cx, cy, cx+r*math.Cos(a), cy+r*math.Sin(a)))
	}
	// 网格：圆形环（LO/ PPT 雷达网格为圆，非多边形）
	for v := lo + step; v <= hi+step/2; v += step {
		rr := rOf(v)
		if rr <= 0 {
			continue
		}
		sb.WriteString(fmt.Sprintf(`<circle cx="%.1f" cy="%.1f" r="%.1f" fill="none" stroke="#cfcfcf"/>`, cx, cy, rr))
		txt := formatTick(v)
		sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" font-family="sans-serif" font-size="11" fill="#555">%s</text>`, cx+4, cy-rr+3, txt))
	}
	// 0 刻度标签（中心）
	sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" font-family="sans-serif" font-size="11" fill="#555">%s</text>`, cx+4, cy+3, formatTick(lo)))
	for si, s := range c.series {
		col := serColor(c, si, accents)
		var pts []string
		for i, v := range s.vals {
			a := -math.Pi/2 + 2*math.Pi*float64(i)/float64(n)
			rr := math.Max(rOf(v), 0)
			pts = append(pts, fmt.Sprintf("%.1f,%.1f", cx+rr*math.Cos(a), cy+rr*math.Sin(a)))
		}
		// 雷达无填充/outline-only 与 LO 一致；marker 样式也只画线（LO 裁图为绿线无填充）
		sb.WriteString(fmt.Sprintf(`<polygon points="%s" fill="none" stroke="%s" stroke-width="2"/>`, strings.Join(pts, " "), col))
	}
	sb.WriteString(`</svg>`)
	return sb.String()
}

func renderPie(c *chart, accents []string) string {
	var sb strings.Builder
	sb.WriteString(svgHeader(c))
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
		col := themeColor(accents, i)
		sb.WriteString(fmt.Sprintf(`<path d="M%.1f,%.1f L%.1f,%.1f A%.1f,%.1f 0 %d,1 %.1f,%.1f Z" fill="%s" stroke="#fff" stroke-width="1.5"/>`,
			cx, cy, x1, y1, r, r, large, x2, y2, col))
		if frac > 0.04 {
			mid := (angle + next) / 2
			lx, ly := cx+r*0.65*math.Cos(mid), cy+r*0.65*math.Sin(mid)
			sb.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#fff">%.0f%%</text>`, lx, ly, frac*100))
		}
		angle = next
	}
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
			x, y, themeColor(accents, i), x+20, y+12, esc(name)))
		y += 26
		if y > ch-30 {
			break
		}
	}
	sb.WriteString(`</svg>`)
	return sb.String()
}
