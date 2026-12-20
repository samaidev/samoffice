// Package pptx 实现 OOXML .pptx 演示文稿格式的自研解析器
// 结构：
//
//	ppt/presentation.xml   ← 主文件，定义幻灯片顺序
//	ppt/slides/slide1.xml  ← 每张幻灯片
//	ppt/slides/_rels/slideN.xml.rels ← 幻灯片内资源（图片 rId→media）
//	ppt/media/             ← 嵌入的图片字节
//	ppt/slideLayouts/      ← 布局
//	ppt/slideMasters/      ← 母版（含主题色映射 clrMap 与文本样式 txStyles）
//	ppt/theme/theme1.xml   ← 主题配色（accent1-6/dk/lt 等）
//
// 样式支持：srgbClr / schemeClr（主题色+色彩变换 lumMod/lumOff/shade/tint）/
// sysClr / 渐变首停 / 逐段落逐 run（颜色/字号/加粗/斜体/下划线/字体）/
// 占位符字号与颜色继承（母版 txStyles）/ 形状填充与几何预设 / 幻灯片背景
// （slide 自身 bg → 版式 bg → 母版 bg 逐级回退）
//
// 容错策略：与 docx 解析器一致
package pptx

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/xml"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"math"
	"path"
	"sort"
	"strconv"
	"strings"

	"github.com/zai/samoffice/internal/core"
	"github.com/zai/samoffice/internal/ooxmlchart"
)

type Parser struct{}

func New() *Parser { return &Parser{} }

func (p *Parser) Supported() []string { return []string{".pptx"} }

func (p *Parser) CanParse(path string, header []byte) bool {
	return strings.HasSuffix(strings.ToLower(path), ".pptx")
}

// ---------- 样式数据结构（导出给前端的 JSON 形态） ----------

// runDef 单个文本 run 的样式
type runDef struct {
	Text      string `json:"text,omitempty"`
	Color     string `json:"color,omitempty"`  // #RRGGBB
	SizePt    int    `json:"sizePt,omitempty"` // 磅
	Bold      bool   `json:"bold,omitempty"`
	Italic    bool   `json:"italic,omitempty"`
	Underline bool   `json:"underline,omitempty"`
	Font      string `json:"font,omitempty"` // 字体族（latin）
	// round73：删除线 + 字符间距（选定文字格式）
	Strike bool   `json:"strike,omitempty"`
	Spc    int    `json:"spc,omitempty"`  // pt×100
	Sub    bool   `json:"sub,omitempty"`  // OMML 下标（sSub/sub）
	Sup    bool   `json:"sup,omitempty"`  // OMML 上标（sSup/sup）
	Math   string `json:"math,omitempty"` // round80：Word 公式引擎的 LaTeX（OMML→LaTeX，前端 KaTeX 渲染）
}

// paraDef 单个段落：对齐 + 多 run
type paraDef struct {
	Align           string  `json:"align,omitempty"`        // l|c|r
	Bullet          bool    `json:"bullet,omitempty"`       // round58：段落级项目符号（继承母版样式）
	BulletChar      string  `json:"bulletChar,omitempty"`   // round58：项目符号字符（默认 •）
	BulletColor     string  `json:"bulletColor,omitempty"`  // round58：项目符号颜色
	Numbered        bool    `json:"numbered,omitempty"`     // round58：段落编号（a:buAutoNum）
	MarL            int64   `json:"marL,omitempty"`         // 段落左缩进（pPr/@marL 或按 @lvl 推出的 457200*lvl）
	Indent          int64   `json:"indent,omitempty"`       // 首行缩进（pPr/@indent，负值 = 悬挂缩进，符号位在 bullet 处）
	HasIndent       bool    `json:"hasIndent,omitempty"`    // pPr 显式写了 indent（0 也算，需与未写区分）
	MasterMarL      int64   `json:"masterMarL,omitempty"`   // 母版 bodyStyle lvl1 的 marL（段落未写 marL 时继承）
	MasterIndent    int64   `json:"masterIndent,omitempty"` // 母版 bodyStyle lvl1 的 indent
	HasMasterIndent bool    `json:"hasMasterIndent,omitempty"`
	LineHeight      float64 `json:"lineHeight,omitempty"` // 段落行距倍数（a:lnSpc spcPct/100000）
	// 段前距：显式 spcBef 优先，缺省按母版 bodyStyle lvl1 继承。
	// Pct 为百分比（spcPct/100000，如 0.2），Pt 为点数（spcPts/100）；二选一有值。
	SpaceBeforePct  float64  `json:"spaceBeforePct,omitempty"`
	SpaceBeforePt   float64  `json:"spaceBeforePt,omitempty"`
	HasSpaceBefore  bool     `json:"hasSpaceBefore,omitempty"`
	MasterSpcBefPct float64  `json:"masterSpcBefPct,omitempty"` // 母版段前距百分比（spcPct/100000；未显式 spcBef 时继承）
	MasterSpcBefPt  float64  `json:"masterSpcBefPt,omitempty"`  // 母版段前距点数（spcPts/100；pct 与 pt 同时给时前端优先 pt）
	Runs            []runDef `json:"runs"`
}

// shapeDef 描述单个形状（文本/矩形/图片），几何单位均为 EMU
type shapeDef struct {
	Kind      string `json:"kind"` // text | rect | pic
	X         int64  `json:"x"`
	Y         int64  `json:"y"`
	Cx        int64  `json:"cx"`
	Cy        int64  `json:"cy"`
	Fill      string `json:"fill,omitempty"`   // 填充色 #RRGGBB
	Text      string `json:"text,omitempty"`   // 兼容字段：全部段落文字（\n 分隔）
	Color     string `json:"color,omitempty"`  // 兼容字段：首个 run 颜色
	SizePt    int    `json:"sizePt,omitempty"` // 兼容字段：首个 run 字号
	Bold      bool   `json:"bold,omitempty"`   // 兼容字段：首个 run 加粗
	Italic    bool   `json:"italic,omitempty"` // 兼容字段：首个 run 斜体
	Underline bool   `json:"underline,omitempty"`
	Font      string `json:"font,omitempty"`      // 兼容字段：首个 run 字体
	Align     string `json:"align,omitempty"`     // 兼容字段：首段对齐 l|c|r
	Vanchor   string `json:"vanchor,omitempty"`   // t|ctr|b
	Geom      string `json:"geom,omitempty"`      // prstGeom 预设几何（rect/ellipse/roundRect/...）
	Ph        string `json:"ph,omitempty"`        // 占位符类型（title/ctrTitle/subTitle/body/...）
	PhIdx     string `json:"phIdx,omitempty"`     // round58：idx-only 占位符（无 type）—— 装饰层过滤用
	LineColor string `json:"lineColor,omitempty"` // 边框色（a:ln solidFill）
	LineWpt   int    `json:"lineWpt,omitempty"`   // 边框宽（磅）
	Gradient  string `json:"gradient,omitempty"`  // 渐变 "RRGGBB,RRGGBB"（无 #，取前两个停止色）
	FillAlpha int    `json:"fillAlpha,omitempty"` // 填充不透明度百分比（0=不透明，<100 来自 a:alpha）
	FillNone  bool   `json:"fillNone,omitempty"`  // 显式无填充（a:alpha=0 或 a:noFill）
	LineNone  bool   `json:"lineNone,omitempty"`  // 显式无描边（a:ln/a:noFill）
	Path      string `json:"path,omitempty"`      // custGeom 自由曲线（SVG d，坐标基于 PathW×PathH）
	PathW     int64  `json:"pathW,omitempty"`
	PathH     int64  `json:"pathH,omitempty"`
	// PathStroke 路径描边宽（局部坐标单位，与 PathW 同尺度；0=用 LineWpt）
	PathStroke int64     `json:"pathStroke,omitempty"`
	PadL       int64     `json:"padL,omitempty"`       // 文字左内边距（a:bodyPr/@lIns，EMU）
	GradAlpha  string    `json:"gradAlpha,omitempty"`  // 渐变停止点不透明度 "a1,a2"（百分比）
	LineAlpha  int       `json:"lineAlpha,omitempty"`  // 描边不透明度百分比（0=不透明）
	Shadow     bool      `json:"shadow,omitempty"`     // 外阴影（a:outerShdw）
	Glow       bool      `json:"glow,omitempty"`       // 发光（a:glow）
	GlowColor  string    `json:"glowColor,omitempty"`  // 发光色 #RRGGBB
	Rotation   float64   `json:"rotation,omitempty"`   // 旋转角度（度，xfrm rot/60000）
	Bullet     bool      `json:"bullet,omitempty"`     // 项目符号（a:buChar）
	Numbered   bool      `json:"numbered,omitempty"`   // 编号列表（a:buAutoNum）
	LineHeight float64   `json:"lineHeight,omitempty"` // 行距倍数（a:lnSpc spcPct/100000）
	Indent     int       `json:"indent,omitempty"`     // 缩进层级（由 marL/285750-1 推断）
	Link       string    `json:"link,omitempty"`       // 超链接目标（a:hlinkClick 的 rel Target）
	Paras      []paraDef `json:"paras,omitempty"`      // 逐段落逐 run 的完整样式
	Img        string    `json:"img,omitempty"`        // 图片 data URL
	GroupID    string    `json:"groupId,omitempty"`    // 所属组合（p:grpSp）ID；非组内形状为空
}

// grpXfrm 组形状（p:grpSp）的坐标系（EMU）：
// off/ext 为组在父空间中的包围框，chOff/chExt 为子形状空间的框；
// 子形状绝对坐标 = chOff + (child - chOff) * ext / chExt（每轴独立）。
type grpXfrm struct {
	offX, offY, extCx, extCy         int64
	chOffX, chOffY, chExtCx, chExtCy int64
	sawCh                            bool   // xfrm 是否显式给出 chOff/chExt（缺省 = off/ext）
	gid                              string // 组 ID（grpN 递增）
}

type slideContent struct {
	Title      string
	Bullets    []string
	Notes      string
	Bg         string
	Transition string // 切换效果：fade/push/wipe/cover/cut/zoom/morph
	Shapes     []shapeDef
	// round58：背景纹理图（bgRef → 主题 bgFillStyleLst blipFill + duotone）。
	// Bg 仍是 duotone 平均色（底色），Img 叠加平铺纹理。
	BgImg    bgImageInfo
	HasBgImg bool
}

// ---------- 主题与母版 ----------

// themeScheme 主题配色表（accent1 → RRGGBB，无 #）
type themeScheme map[string]string

// masterExtras 母版信息：颜色映射 + 文本样式默认值 + 母版背景
type masterExtras struct {
	clrMap   map[string]string // bg1→lt1 等
	txStyles map[string]runDef // title/body/other → lvl1 默认样式
	// round58：母版样式级项目符号（buChar/buClr）+ 段落对齐 —— 段落未显式
	// buNone 时继承（装备工业 PPT 正文橙色圆点来自 bodyStyle lvl1pPr）
	bullets map[string]masterBulletDef
	aligns  map[string]string
	// 母版 bodyStyle lvl1 的 marL/indent（段落未写时继承；第 37 页正文
	// 悬挂缩进 342900/-274320 来自这里，之前整段丢失）
	bodyMarL      int64
	bodyIndent    int64
	bodyHasIndent bool
	// 母版 bodyStyle lvl1 的段前距（spcPct=20000 即 20%）：百分比在 bodySpcBefPct，
	// 点数在 bodySpcBefPt；都只在 lvl1pPr 的 spcBef 子元素出现时记录。
	bodySpcBefPct float64
	bodySpcBefPt  float64
}

// masterBulletDef 母版样式级项目符号定义
type masterBulletDef struct {
	Char  string // buChar char（Wingdings 空字符 = 实心圆点）
	Color string // buClr 解析后 #RRGGBB
	None  bool   // buNone（显式无符号）
}

// bgImageInfo 背景图填充（round58：bgRef → 主题 bgFillStyleLst blipFill）
type bgImageInfo struct {
	Img   string // data URL
	TileW int    // 平铺宽（% of slide）
	TileH int    // 平铺高（% of slide）
}

// phXfrm 占位符几何 [x,y,cx,cy]（EMU）
type phXfrm [4]int64

// parsePlaceholderXfrms 解析版式/母版里各占位符的几何，
// 以 "t:类型" / "i:idx" / "b:类型|idx" 三种键存入，便于继承匹配
func parsePlaceholderXfrms(files map[string]*zip.File, path string) map[string]phXfrm {
	out := map[string]phXfrm{}
	f, ok := files[path]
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
	var inSp bool
	var phType, phIdx string
	var xf phXfrm
	var sawOff, sawExt bool
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "sp":
				inSp = true
				phType, phIdx = "", ""
				sawOff, sawExt = false, false
				xf = phXfrm{}
			case "ph":
				if inSp {
					phType = attrVal(t, "type")
					phIdx = attrVal(t, "idx")
				}
			case "off":
				if inSp {
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "x":
							xf[0] = atoi64(a.Value)
						case "y":
							xf[1] = atoi64(a.Value)
						}
					}
					sawOff = true
				}
			case "ext":
				if inSp {
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "cx":
							xf[2] = atoi64(a.Value)
						case "cy":
							xf[3] = atoi64(a.Value)
						}
					}
					sawExt = true
				}
			}
		case xml.EndElement:
			if t.Name.Local == "sp" {
				if inSp && sawOff && sawExt && (phType != "" || phIdx != "") {
					if phType != "" {
						out["t:"+phType] = xf
						if phIdx != "" {
							out["b:"+phType+"|"+phIdx] = xf
						}
					}
					if phIdx != "" {
						out["i:"+phIdx] = xf
					}
				}
				inSp = false
			}
		}
	}
	return out
}

// parsePlaceholderVanchors 解析版式/母版占位符的 bodyPr anchor（t/ctr/b）。
// key 与 parsePlaceholderXfrms 同构（t:type / b:type|idx / i:idx）。
func parsePlaceholderVanchors(files map[string]*zip.File, path string) map[string]string {
	out := map[string]string{}
	f, ok := files[path]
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
	var inSp bool
	var phType, phIdx, anc string
	var sawBodyPr bool
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "sp":
				inSp = true
				phType, phIdx, anc = "", "", ""
				sawBodyPr = false
			case "ph":
				if inSp {
					phType = attrVal(t, "type")
					phIdx = attrVal(t, "idx")
				}
			case "bodyPr":
				// 自闭合或带子元素均适用：anchor 属性在 StartElement 上
				if inSp {
					sawBodyPr = true
					if a := attrVal(t, "anchor"); a != "" {
						anc = mapVanchor(a)
					}
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "sp":
				// 版式占位符只要带 bodyPr（哪怕没有 anchor 属性），LO 就按
				// 缺省 anchor=t 处理，不再继承母版的 anchor=b —— 第 47 页
				// 标题框即此（layout2 的 title 是空 <a:bodyPr/>，母版却是
				// anchor="b"）。没有 bodyPr 的占位符仍可继承母版。
				if inSp && anc == "" && sawBodyPr {
					anc = "t"
				}
				if inSp && anc != "" && (phType != "" || phIdx != "") {
					if phType != "" {
						out["t:"+phType] = anc
						if phIdx != "" {
							out["b:"+phType+"|"+phIdx] = anc
						}
					}
					if phIdx != "" {
						out["i:"+phIdx] = anc
					}
				}
				inSp = false
			}
		}
	}
	return out
}

// lookupPhVanchor 与 lookupPhXfrm 同序查找垂直锚点
func lookupPhVanchor(layout, master map[string]string, ph, idx string) (string, bool) {
	altType := ph
	switch ph {
	case "ctrTitle":
		altType = "title"
	case "subTitle":
		altType = "body"
	}
	keys := make([]string, 0, 4)
	if ph != "" && idx != "" {
		keys = append(keys, "b:"+ph+"|"+idx)
	}
	if ph != "" {
		keys = append(keys, "t:"+ph)
		if altType != ph {
			keys = append(keys, "t:"+altType)
		}
	}
	if idx != "" {
		keys = append(keys, "i:"+idx)
	}
	for _, m := range []map[string]string{layout, master} {
		for _, k := range keys {
			if v, ok := m[k]; ok {
				return v, true
			}
		}
	}
	return "", false
}

// lookupPhXfrm 按 类型+idx → 类型 → 等价类型（ctrTitle→title 等）→ idx 的顺序，
// 先版式后母版地查找占位符几何
func lookupPhXfrm(layout, master map[string]phXfrm, ph, idx string) (phXfrm, bool) {
	altType := ph
	switch ph {
	case "ctrTitle":
		altType = "title"
	case "subTitle":
		altType = "body"
	}
	keys := make([]string, 0, 4)
	if ph != "" && idx != "" {
		keys = append(keys, "b:"+ph+"|"+idx)
	}
	if ph != "" {
		keys = append(keys, "t:"+ph)
		if altType != ph {
			keys = append(keys, "t:"+altType)
		}
	}
	if idx != "" {
		keys = append(keys, "i:"+idx)
	}
	for _, m := range []map[string]phXfrm{layout, master} {
		for _, k := range keys {
			if xf, ok := m[k]; ok {
				return xf, true
			}
		}
	}
	return phXfrm{}, false
}

// defaultClrMap 标准 Office 颜色映射
func defaultClrMap() map[string]string {
	return map[string]string{
		"bg1": "lt1", "tx1": "dk1", "bg2": "lt2", "tx2": "dk2",
		"accent1": "accent1", "accent2": "accent2", "accent3": "accent3",
		"accent4": "accent4", "accent5": "accent5", "accent6": "accent6",
		"hlink": "hlink", "folHlink": "folHlink",
		"phClr": "phClr",
	}
}

// findThemePath 找第一个主题文件
func findThemePath(files map[string]*zip.File) string {
	// 先找 PPT 主题，再找 Word 主题（docx 复用 SmartArt 渲染时需要 word/theme/theme1.xml）
	for _, prefix := range []string{"ppt/theme/theme", "word/theme/theme"} {
		names := make([]string, 0, 4)
		for name := range files {
			if strings.HasPrefix(name, prefix) && strings.HasSuffix(name, ".xml") {
				names = append(names, name)
			}
		}
		if len(names) > 0 {
			sort.Strings(names)
			return names[0]
		}
	}
	return ""
}

// parseTheme 解析 theme1.xml 的 clrScheme
func parseTheme(files map[string]*zip.File) themeScheme {
	scheme := themeScheme{}
	// 主题的 fmtScheme/fillStyleLst（p:style/fillRef idx 引用的填充样式）
	parseThemeFillStyles(files, scheme)
	tp := findThemePath(files)
	if tp == "" {
		return scheme
	}
	f, ok := files[tp]
	if !ok {
		return scheme
	}
	rc, err := f.Open()
	if err != nil {
		return scheme
	}
	defer rc.Close()
	dec := xml.NewDecoder(rc)
	dec.Strict = false
	inScheme := false
	depth := 0
	var curKey string
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "clrScheme":
				inScheme = true
				depth = 0
				continue
			case "srgbClr":
				if inScheme && depth == 1 && curKey != "" {
					scheme[curKey] = strings.ToUpper(attrVal(t, "val"))
				}
			case "sysClr":
				if inScheme && depth == 1 && curKey != "" {
					if last := attrVal(t, "lastClr"); last != "" {
						scheme[curKey] = strings.ToUpper(last)
					} else {
						switch attrVal(t, "val") {
						case "window":
							scheme[curKey] = "FFFFFF"
						default:
							scheme[curKey] = "000000"
						}
					}
				}
			}
			if inScheme && t.Name.Local != "clrScheme" {
				depth++
			}
			// 记录色槽名（dk1/lt1/accent1 等）
			if inScheme && depth == 1 {
				switch t.Name.Local {
				case "dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3",
					"accent4", "accent5", "accent6", "hlink", "folHlink":
					curKey = t.Name.Local
				}
			}
		case xml.EndElement:
			if t.Name.Local == "clrScheme" {
				inScheme = false
				continue
			}
			if inScheme && depth > 0 {
				depth--
			}
		}
	}
	return scheme
}

// parseThemeFillStyles 解析主题 fmtScheme/fillStyleLst 的渐变项。
// 形状的 <p:style><a:fillRef idx="N"> 引用这里：idx=1 是实填，idx>=2 常是渐变
// （第 1 页标题绿带 = idx=3 的 phClr → phClr 加深垂直渐变）。
// 结果写进 themeScheme 的保留键 "@fsN"："ang;pos:shade:tint:lumMod:lumOff;…"
func parseThemeFillStyles(files map[string]*zip.File, scheme themeScheme) {
	tp := findThemePath(files)
	if tp == "" {
		return
	}
	f, ok := files[tp]
	if !ok {
		return
	}
	rc, err := f.Open()
	if err != nil {
		return
	}
	defer rc.Close()
	dec := xml.NewDecoder(rc)
	dec.Strict = false
	var ang, curPos int
	var cur [4]int // shade/tint/lumMod/lumOff
	var stops []string
	idx := 0
	inLst, inGs, curGrad := false, false, false
	depth := 0
	flushSign := func() {
		if curGrad && len(stops) >= 2 && idx > 0 {
			scheme["@fs"+strconv.Itoa(idx)] = strconv.Itoa(ang) + ";" + strings.Join(stops, ";")
		}
	}
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if !inLst {
				if t.Name.Local == "fillStyleLst" {
					inLst, depth, idx = true, 0, 0
				}
				continue
			}
			if depth == 0 {
				switch t.Name.Local {
				case "solidFill", "gradFill", "blipFill", "pattFill":
					idx++
					curGrad = t.Name.Local == "gradFill"
					stops = nil
					ang = 0
				}
			}
			depth++
			switch t.Name.Local {
			case "lin":
				if curGrad {
					if v := attrVal(t, "ang"); v != "" {
						ang, _ = strconv.Atoi(v)
					}
				}
			case "gs":
				if curGrad {
					inGs = true
					cur = [4]int{}
					curPos, _ = strconv.Atoi(attrVal(t, "pos"))
				}
			case "shade", "tint", "lumMod", "lumOff":
				if inGs {
					v, _ := strconv.Atoi(attrVal(t, "val"))
					switch t.Name.Local {
					case "shade":
						cur[0] = v
					case "tint":
						cur[1] = v
					case "lumMod":
						cur[2] = v
					case "lumOff":
						cur[3] = v
					}
				}
			}
		case xml.EndElement:
			if !inLst {
				continue
			}
			// fillStyleLst 结束即停止（后面 lineStyleLst/effectStyleLst 不算）
			if t.Name.Local == "fillStyleLst" {
				flushSign()
				inLst = false
				continue
			}
			depth--
			if t.Name.Local == "gs" && inGs {
				stops = append(stops, fmt.Sprintf("%d:%d:%d:%d:%d", curPos, cur[0], cur[1], cur[2], cur[3]))
				inGs = false
			}
		}
	}
	flushSign()
}

// themeStyleGradient 把 fillRef idx 解析成渐变 "C1,C2,角度"（无 #）。
// base 是 fillRef 里的颜色（phClr）；idx 无渐变样式时返回 false。
func themeStyleGradient(scheme themeScheme, idx int, base string) (string, bool) {
	enc, ok := scheme["@fs"+strconv.Itoa(idx)]
	if !ok {
		return "", false
	}
	parts := strings.Split(enc, ";")
	if len(parts) < 3 {
		return "", false
	}
	ang, _ := strconv.Atoi(parts[0])
	base = strings.TrimPrefix(base, "#")
	pick := func(spec string) string {
		f := strings.Split(spec, ":")
		if len(f) < 5 {
			return base
		}
		var v [4]float64
		for i := 0; i < 4; i++ {
			n, _ := strconv.Atoi(f[i+1])
			v[i] = float64(n) / 100000
		}
		if v[0] == 0 && v[1] == 0 && v[2] == 0 && v[3] == 0 {
			return base
		}
		return applyColorTransforms(base, v[2], v[3], v[0], v[1])
	}
	c1 := pick(parts[1])
	c2 := pick(parts[2])
	// a:lin ang 是顺时针角度（60000/度，0 = 从左到右）；CSS 角度 0 = 从下到上
	css := (ang/60000 + 90) % 360
	return fmt.Sprintf("%s,%s,%d", c1, c2, css), true
}

// parseMasterExtras 解析母版的 clrMap 与 txStyles（title/body/other 的 lvl1 默认样式）
func parseMasterExtras(files map[string]*zip.File, masterPath string, theme themeScheme) *masterExtras {
	me := &masterExtras{clrMap: defaultClrMap(), txStyles: map[string]runDef{},
		bullets: map[string]masterBulletDef{}, aligns: map[string]string{}}
	f, ok := files[masterPath]
	if !ok {
		return me
	}
	rc, err := f.Open()
	if err != nil {
		return me
	}
	defer rc.Close()
	dec := xml.NewDecoder(rc)
	dec.Strict = false

	var curStyle string // title/body/other
	var inLvl1 bool     // 当前在 lvl1pPr 内
	var inDefRPr bool   // 当前在 defRPr 内
	curDef := runDef{}
	// round58：lvl1pPr 内的项目符号/对齐
	curBul := masterBulletDef{}
	inBuClr := false
	buClrPending := ""
	inSpcBef := false
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "clrMap":
				for _, a := range t.Attr {
					me.clrMap[a.Name.Local] = a.Value
				}
			case "titleStyle":
				curStyle = "title"
			case "bodyStyle":
				curStyle = "body"
			case "otherStyle":
				curStyle = "other"
			case "lvl1pPr":
				if curStyle != "" {
					inLvl1 = true
					// bodyStyle lvl1 的 marL/indent（第 37 页正文悬挂缩进）
					if curStyle == "body" {
						for _, a := range t.Attr {
							switch a.Name.Local {
							case "marL":
								me.bodyMarL = atoi64(a.Value)
							case "indent":
								me.bodyIndent = atoi64signed(a.Value)
								me.bodyHasIndent = true
							}
						}
					}
				}
			case "spcBef":
				if inLvl1 && curStyle == "body" {
					inSpcBef = true
				}
			case "spcPct":
				if inSpcBef && curStyle == "body" {
					if v := atoi64(attrVal(t, "val")); v > 0 {
						me.bodySpcBefPct = float64(v) / 100000
					}
				}
			case "spcPts":
				if inSpcBef && curStyle == "body" {
					if v := atoi64(attrVal(t, "val")); v > 0 {
						me.bodySpcBefPt = float64(v) / 100
					}
				}
			case "defRPr":
				if inLvl1 {
					inDefRPr = true
					curDef = runDef{}
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "sz":
							curDef.SizePt = atoi(a.Value) / 100
						case "b":
							curDef.Bold = a.Value == "1" || a.Value == "true"
						case "i":
							curDef.Italic = a.Value == "1" || a.Value == "true"
						}
					}
				}
			case "srgbClr":
				if inDefRPr {
					curDef.Color = "#" + strings.ToUpper(attrVal(t, "val"))
				} else if inBuClr {
					buClrPending = "#" + strings.ToUpper(attrVal(t, "val"))
				}
			case "sysClr":
				if inDefRPr {
					curDef.Color = "#" + sysColorHex(t)
				} else if inBuClr {
					buClrPending = "#" + sysColorHex(t)
				}
			case "schemeClr":
				// round58：母版样式默认色多为 schemeClr（bodyStyle tx1 → clrMap lt1）。
				// 之前只解 srgbClr/sysClr → 颜色空 → run 无色 → 前端落深色默认，
				// 浅底深字/深底浅字全错（装备工业 PPT 正文应浅绿白）。
				if inDefRPr {
					if c := resolveScheme(theme, me.clrMap, attrVal(t, "val")); c != "" {
						curDef.Color = "#" + c
					}
				} else if inBuClr {
					if c := resolveScheme(theme, me.clrMap, attrVal(t, "val")); c != "" {
						buClrPending = "#" + c
					}
				}
			case "algn":
				// lvl1pPr 的段落对齐默认（bodyStyle/otherStyle algn="l"）
				if inLvl1 && curStyle != "" {
					if v := attrVal(t, "val"); v == "l" || v == "ctr" || v == "r" || v == "just" {
						if v == "ctr" {
							v = "c"
						} else if v == "just" {
							v = "l"
						}
						me.aligns[curStyle] = v
					}
				}
			case "buChar":
				if inLvl1 && curStyle != "" {
					curBul.Char = attrVal(t, "char")
				}
			case "buAutoNum":
				// 编号列表按符号渲染（字符 "1."），色同 buClr
				if inLvl1 && curStyle != "" && curBul.Char == "" {
					curBul.Char = "1."
				}
			case "buNone":
				if inLvl1 && curStyle != "" {
					curBul.None = true
				}
			case "buClr":
				if inLvl1 {
					inBuClr = true
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "lvl1pPr":
				if inLvl1 && curStyle != "" {
					me.txStyles[curStyle] = curDef
					curBul.Color = buClrPending
					me.bullets[curStyle] = curBul
					curBul = masterBulletDef{}
					buClrPending = ""
				}
				inLvl1 = false
				inDefRPr = false
				curStyle = ""
			case "defRPr":
				inDefRPr = false
			case "buClr":
				inBuClr = false
			}
		}
	}
	return me
}

// parseBgColor 从指定 XML（slide/layout/master）中提取 <p:bg> 的纯色/渐变首停背景色，
// 返回 "#RRGGBB"（无背景时为空）。schemeClr 通过 theme/clrMap 解析。
func parseBgColor(files map[string]*zip.File, path string, theme themeScheme, clrMap map[string]string) string {
	f, ok := files[path]
	if !ok {
		return ""
	}
	rc, err := f.Open()
	if err != nil {
		return ""
	}
	defer rc.Close()
	dec := xml.NewDecoder(rc)
	dec.Strict = false
	inBg := false
	inBgPr := false
	for {
		tok, err := dec.Token()
		if err != nil {
			return ""
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "bg":
				inBg = true
			case "bgPr":
				if inBg {
					inBgPr = true
				}
			case "bgRef":
				if inBg {
					// <p:bgRef idx="1001|1002|1003"><a:schemeClr val="bg2"/></p:bgRef>
					// round28：母版/版式背景走主题 bgFillStyleLst 引用 —— 之前
					// 未实现导致 bg 空 → 白底 + 白字全不可见（装备工业 PPT 白屏）。
					idx := 0
					if v, e := strconv.Atoi(attrVal(t, "idx")); e == nil {
						idx = v
					}
					// 读 bgRef 的第一个子颜色元素（schemeClr/srgbClr）作为 phClr
					phClr := readFirstChildColor(dec, theme, clrMap)
					if c := resolveBgRef(files, theme, idx, phClr); c != "" {
						return c
					}
				}
			case "srgbClr":
				if inBgPr {
					return "#" + strings.ToUpper(attrVal(t, "val"))
				}
			case "sysClr":
				if inBgPr {
					return "#" + sysColorHex(t)
				}
			case "schemeClr":
				if inBgPr {
					return "#" + resolveScheme(theme, clrMap, attrVal(t, "val"))
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "bg":
				return ""
			case "bgPr":
				inBgPr = false
			}
		}
	}
}

// 自由曲线（custGeom）状态：path 元素内的 moveTo/lnTo/cubicBezTo/close 拼成 SVG d。
type custPathState struct {
	depth  int
	d      strings.Builder
	w, h   int64
	onPath bool
}

// layoutShowMasterSp 读取版式根元素的 showMasterSp（缺省 true）。
func layoutShowMasterSp(files map[string]*zip.File, path string) bool {
	f, ok := files[path]
	if !ok {
		return true
	}
	rc, err := f.Open()
	if err != nil {
		return true
	}
	defer rc.Close()
	dec := xml.NewDecoder(rc)
	dec.Strict = false
	for {
		tok, err := dec.Token()
		if err != nil {
			return true
		}
		if se, ok := tok.(xml.StartElement); ok {
			for _, a := range se.Attr {
				if a.Name.Local == "showMasterSp" {
					return a.Value != "0" && a.Value != "false"
				}
			}
			return true
		}
	}
}

// readFirstChildColor 读取当前元素的第一个颜色子元素（srgbClr/schemeClr/sysClr），
// 直到当前元素结束。找不到返回 ""。
func readFirstChildColor(dec *xml.Decoder, theme themeScheme, clrMap map[string]string) string {
	depth := 1
	for depth > 0 {
		tok, err := dec.Token()
		if err != nil {
			return ""
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "srgbClr", "schemeClr", "sysClr", "prstClr":
				c := readColorElement(dec, t, theme, clrMap)
				// 消费剩余兄弟节点直到当前容器结束
				for depth > 0 {
					tk, e := dec.Token()
					if e != nil {
						return c
					}
					switch tk.(type) {
					case xml.StartElement:
						depth++
					case xml.EndElement:
						depth--
					}
				}
				return c
			default:
				depth++
			}
		case xml.EndElement:
			depth--
		}
	}
	return ""
}

// resolveBgRef 解析主题背景填充引用（round28）。
// idx 1001/1002/1003 → theme fmtScheme/bgFillStyleLst 第 1/2/3 项。
//   - solidFill(phClr) → 直接返回基色
//   - blipFill + duotone(shade/tint 的 phClr 变体) → 双色调染色：
//     图片灰度亮度 t∈[0,1] 映射到 [暗色, 亮色]。取主题图平均亮度做纯色
//     近似（LibreOffice 对 1024x768 灰纹理实测 #8A8B83，公式吻合 ±1）；
//     图片缺失时取中亮度 0.5。
//   - gradFill → 首停色（与既有渐变策略一致）
//   - 其它/失败 → 返回 phClr 基色（总比空好）
func resolveBgRef(files map[string]*zip.File, theme themeScheme, idx int, phClr string) string {
	if phClr == "" {
		return ""
	}
	base := strings.TrimPrefix(phClr, "#")
	kind, darkHex, lightHex := themeBgFillAt(files, idx)
	switch kind {
	case "solid":
		return "#" + base
	case "duotone":
		// c2 尾部带 "@@embed"（blip 的关系 id，按图取精确亮度）
		embed := ""
		if i := strings.Index(lightHex, "@@"); i >= 0 {
			embed = lightHex[i+2:]
			lightHex = lightHex[:i]
		}
		dark := resolvePhVariant(darkHex, base)
		light := resolvePhVariant(lightHex, base)
		if dark == "" || light == "" {
			return "#" + base
		}
		t := themeImageLumaByID(files, embed)
		mixed := mixHex(dark, light, t)
		return "#" + strings.ToUpper(mixed)
	case "grad":
		// 主题渐变的首停色多是 phClr 变体（idx=1002 为 phClr+shade），
		// 直接返回会得到无效色 "#PH" → 背景白。
		if c := resolvePhVariant(darkHex, base); c != "" {
			return "#" + strings.ToUpper(strings.TrimPrefix(c, "#"))
		}
		return "#" + base
	}
	return "#" + base
}

// resolvePhVariant 解析 duotone 色项："PH"/"PH:shade:12000"/"PH:tint:65000"
// 是 phClr 占位（基色 + 变换），其余为实色 hex。
func resolvePhVariant(ph, base string) string {
	switch {
	case ph == "":
		return ""
	case ph == "PH":
		return base
	case strings.HasPrefix(ph, "PH:shade:"):
		if v, e := strconv.Atoi(strings.TrimPrefix(ph, "PH:shade:")); e == nil {
			return shadeHex(base, float64(v)/100000)
		}
	case strings.HasPrefix(ph, "PH:tint:"):
		if v, e := strconv.Atoi(strings.TrimPrefix(ph, "PH:tint:")); e == nil {
			return tintHex(base, float64(v)/100000)
		}
	}
	ph = strings.TrimPrefix(ph, "#")
	if len(ph) == 6 {
		return ph
	}
	return base
}

// shadeHex c * f（乘暗）
func shadeHex(hex string, f float64) string {
	r, g, b := hexRGB(hex)
	return fmt.Sprintf("%02X%02X%02X", byte(r*f+0.5), byte(g*f+0.5), byte(b*f+0.5))
}

// tintHex c + (255-c) * f（加白）
func tintHex(hex string, f float64) string {
	r, g, b := hexRGB(hex)
	return fmt.Sprintf("%02X%02X%02X", byte(r+(255-r)*f+0.5), byte(g+(255-g)*f+0.5), byte(b+(255-b)*f+0.5))
}

// themeBgFillAt 返回第 (idx-1001) 项填充的类型与颜色信息。
// kind: solid | duotone(暗色,亮色) | grad(首停色) | ""
func themeBgFillAt(files map[string]*zip.File, idx int) (kind, c1, c2 string) {
	tp := findThemePath(files)
	if tp == "" || idx < 1001 || idx > 1003 {
		return "", "", ""
	}
	f, ok := files[tp]
	if !ok {
		return "", "", ""
	}
	rc, err := f.Open()
	if err != nil {
		return "", "", ""
	}
	defer rc.Close()
	dec := xml.NewDecoder(rc)
	dec.Strict = false
	inLst := false
	item := -1 // 当前 bgFill 项下标（0 起）
	for {
		tok, err := dec.Token()
		if err != nil {
			return "", "", ""
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if t.Name.Local == "bgFillStyleLst" {
				inLst = true
				continue
			}
			if !inLst {
				continue
			}
			switch t.Name.Local {
			case "solidFill", "gradFill", "blipFill", "pattFill":
				item++
				// 收集该项的完整片段后由 bgFillItemInfo 判定类型与颜色；
				// 非目标项返回 "skip" —— 继续找下一项
				k, c1, c2 := bgFillItemInfo(dec, t, item, idx-1001)
				if k != "skip" {
					return k, c1, c2
				}
			}
		case xml.EndElement:
			if t.Name.Local == "bgFillStyleLst" {
				return "", "", ""
			}
		}
	}
}

// bgFillItemInfo 读取单个填充项，若正好是目标项则解析其颜色。
func bgFillItemInfo(dec *xml.Decoder, start xml.StartElement, item, target int) (kind, c1, c2 string) {
	if item != target {
		// 跳过整个元素（消费到该项的闭合标签）
		depth := 1
		for depth > 0 {
			tok, err := dec.Token()
			if err != nil {
				return "skip", "", ""
			}
			switch tok.(type) {
			case xml.StartElement:
				depth++
			case xml.EndElement:
				depth--
			}
		}
		return "skip", "", ""
	}
	switch start.Name.Local {
	case "solidFill":
		return "solid", "", ""
	case "gradFill":
		// 首个 gs 的颜色
		depth := 1
		for depth > 0 {
			tok, err := dec.Token()
			if err != nil {
				return "grad", "", ""
			}
			switch t := tok.(type) {
			case xml.StartElement:
				if t.Name.Local == "srgbClr" || t.Name.Local == "schemeClr" || t.Name.Local == "sysClr" {
					// phClr 占位（schemeClr val="phClr"）→ 交由调用方用基色；
					// 实色（如 srgbClr）则用实色
					if t.Name.Local == "schemeClr" && attrVal(t, "val") == "phClr" {
						return "grad", "PH", ""
					}
					c := readColorElement(dec, t, themeScheme{}, nil)
					if c != "" {
						return "grad", c, ""
					}
				}
				depth++
			case xml.EndElement:
				depth--
			}
		}
		return "grad", "", ""
	case "blipFill":
		// duotone 双色（每色是 phClr 的 shade/tint 变体）+ blip 的 r:embed
		depth := 1
		colors := []string{}
		embed := ""
		for depth > 0 {
			tok, err := dec.Token()
			if err != nil {
				break
			}
			switch t := tok.(type) {
			case xml.StartElement:
				if t.Name.Local == "blip" {
					// r:embed → theme rels 的关系 id
					for _, a := range t.Attr {
						if a.Name.Local == "embed" {
							embed = a.Value
						}
					}
				}
				if t.Name.Local == "duotone" {
					// duotone 内是 1-2 个颜色元素
					d := 1
					for d > 0 {
						tk, e := dec.Token()
						if e != nil {
							break
						}
						switch tt := tk.(type) {
						case xml.StartElement:
							d++
							if tt.Name.Local == "srgbClr" || tt.Name.Local == "schemeClr" || tt.Name.Local == "sysClr" || tt.Name.Local == "prstClr" {
								// phClr 变体由调用方替换为基色后再应用变换
								if tt.Name.Local == "schemeClr" && attrVal(tt, "val") == "phClr" {
									// phClr 变体：读子变换（shade/tint），闭合留给外层 d--
									colors = append(colors, "PH")
									for {
										tk2, e2 := dec.Token()
										if e2 != nil {
											break
										}
										switch t2 := tk2.(type) {
										case xml.StartElement:
											if t2.Name.Local == "shade" {
												colors[len(colors)-1] = "PH:shade:" + attrVal(t2, "val")
											} else if t2.Name.Local == "tint" {
												colors[len(colors)-1] = "PH:tint:" + attrVal(t2, "val")
											}
										case xml.EndElement:
											// schemeClr 自身闭合 —— 交还外层
											if t2.Name.Local == "schemeClr" {
												d--
												goto nextTok
											}
										}
									}
								} else {
									colors = append(colors, readColorElement(dec, tt, themeScheme{}, nil))
								}
							}
						case xml.EndElement:
							d--
						}
					nextTok:
					}
				}
				depth++
			case xml.EndElement:
				depth--
			}
		}
		if len(colors) >= 2 {
			return "duotone", colors[0], colors[1] + "@@" + embed
		}
		if len(colors) == 1 {
			return "duotone", colors[0], "@@" + embed
		}
	}
	return "", "", ""
}

// bgImageAt round58：取主题 bgFillStyleLst 第 (idx-1001) 项的平铺图。
// blipFill 时解析 a:tile sx/sy（1/100000 百分比）+ blip r:embed → 主题 rels
// → media data URL；duotone 时做像素级双色调映射（灰度亮度 → 暗/亮色插值），
// 前端直接平铺无需混合（multiply 近似偏浅，round58 二轮对比实测）。
func bgImageAt(files map[string]*zip.File, idx int, phClr string) bgImageInfo {
	var out bgImageInfo
	tp := findThemePath(files)
	if tp == "" || idx < 1001 || idx > 1003 {
		return out
	}
	f, ok := files[tp]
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
	inLst := false
	item := -1
	embed := ""
	tileW, tileH := 0, 0
	for {
		tok, err := dec.Token()
		if err != nil {
			return out
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if t.Name.Local == "bgFillStyleLst" {
				inLst = true
				continue
			}
			if !inLst {
				continue
			}
			switch t.Name.Local {
			case "solidFill", "gradFill", "blipFill", "pattFill":
				item++
				if item == idx-1001 {
					if t.Name.Local != "blipFill" {
						return out
					}
					// 消费整个 blipFill，抓 blip embed + tile
					depth := 1
					for depth > 0 {
						tk, e := dec.Token()
						if e != nil {
							return out
						}
						switch tt := tk.(type) {
						case xml.StartElement:
							switch tt.Name.Local {
							case "blip":
								embed = attrVal(tt, "embed")
							case "tile":
								if v, e := strconv.Atoi(attrVal(tt, "sx")); e == nil && v > 0 {
									tileW = v
								}
								if v, e := strconv.Atoi(attrVal(tt, "sy")); e == nil && v > 0 {
									tileH = v
								}
							}
							depth++
						case xml.EndElement:
							depth--
						}
					}
					// 主题 rels → media 路径 → data URL（duotone 像素处理）
					if embed != "" {
						relsPath := strings.Replace(tp, "theme/", "theme/_rels/", 1) + ".rels"
						if target := relsTargetByID(files, relsPath, embed); target != "" {
							// relsTargetByID 已是包内绝对路径（ppt/media/…）→
							// loadMedia 走绝对分支（"/"+path）；直接传会被当
							// 相对路径再拼一遍主题目录而 404（round58 实测）
							if mf, ok := files[target]; ok {
								if mrc, me := mf.Open(); me == nil {
									if proc, pok := duotoneImage(mrc, files, idx, phClr); pok {
										_ = mrc.Close()
										out.Img = proc
										out.TileW = tileW
										out.TileH = tileH
										return out
									}
									mrc.Close()
								}
							}
							if img, ok := loadMedia(files, "ppt/theme/theme1.xml", "/"+target); ok {
								out.Img = img
								out.TileW = tileW
								out.TileH = tileH
							}
						}
					}
					return out
				}
				// 跳过非目标项
				depth := 1
				for depth > 0 {
					tk, e := dec.Token()
					if e != nil {
						return out
					}
					switch tk.(type) {
					case xml.StartElement:
						depth++
					case xml.EndElement:
						depth--
					}
				}
			}
		case xml.EndElement:
			if t.Name.Local == "bgFillStyleLst" {
				return out
			}
		}
	}
}

// duotoneImage 把主题背景纹理按 bgFillStyleLst 第 idx 项的 duotone 变换
// 做像素级映射：像素亮度 t → lerp(dark, light)。phClr 是 bgRef 的基色
// （schemeClr bg2 解析后）。非 duotone / 解码失败返回原图 false。
func duotoneImage(r io.Reader, files map[string]*zip.File, idx int, phClr string) (string, bool) {
	kind, darkSpec, lightSpec := themeBgFillAt(files, idx)
	if kind != "duotone" || phClr == "" {
		return "", false
	}
	// lightSpec 尾部 "@@embed" 去掉（与 resolveBgRef 相同约定）
	if i := strings.Index(lightSpec, "@@"); i >= 0 {
		lightSpec = lightSpec[:i]
	}
	base := strings.TrimPrefix(phClr, "#")
	dark := resolvePhVariant(darkSpec, base)
	light := resolvePhVariant(lightSpec, base)
	if dark == "" || light == "" {
		return "", false
	}
	img, err := jpeg.Decode(r)
	if err != nil {
		return "", false
	}
	b := img.Bounds()
	out := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	dr, dg, db := hexRGB(dark)
	lr, lg, lb := hexRGB(light)
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r32, g32, b32, _ := img.At(x, y).RGBA()
			// Rec.601 亮度
			t := (0.299*float64(r32) + 0.587*float64(g32) + 0.114*float64(b32)) / 65535
			or_ := uint8(float64(dr) + (float64(lr)-float64(dr))*t + 0.5)
			og := uint8(float64(dg) + (float64(lg)-float64(dg))*t + 0.5)
			ob := uint8(float64(db) + (float64(lb)-float64(db))*t + 0.5)
			out.SetRGBA(x-b.Min.X, y-b.Min.Y, color.RGBA{R: or_, G: og, B: ob, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, out, &jpeg.Options{Quality: 82}); err != nil {
		return "", false
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), true
}

// tblStyleFills 表格样式各区域的填充色（#RRGGBB，空 = 该区域无填充）
// 来源：ppt/tableStyles.xml 里对应 styleId 的 <a:tblStyle>。
// 区域优先级（OOXML 约定）：首行/首列 > lastRow/lastCol > band1H/band1V > wholeTbl。
type tblStyleFills struct {
	whole, firstRow, firstCol, lastRow, lastCol, band1H, band1V string
	// tcTxStyle 字体色（区域内文字色）：firstRow 白字 = lt1
	firstRowTx, firstColTx string
}

// softenTblFill 把表格带色区域（wholeTbl/band1H/band1V）的 accent 色淡化到
// PowerPoint「中度样式 2 - 强调 1」在 LO/MS 的实际渲染淡色：
// wholeTbl(tint 20%) → 约 #EEF4E7，band1H(tint 40%) → 约 #DCEACC。
// 直接按公式 HSL tint 得到 #C0FF05/#D0FF44 荧光绿，明显过饱和；
// 这里对已 tint 的颜色再在 HSL 里降饱和并提亮到 LO 标定区间。
// firstRow/firstCol 是纯 accent1，不经此函数，原样保留。
func softenTblFill(hex string, region string) string {
	hex = strings.TrimPrefix(hex, "#")
	h, sc, l, ok := hexToHsl(hex)
	if !ok {
		return hex
	}
	// 保留原色相（accent 色决定色系），只按 LO 标定降饱和 + 提亮：
	// wholeTbl（tint 20%）→ l≈0.93、饱和×0.37；band（tint 40%）→ l≈0.86、饱和×0.42。
	switch region {
	case "wholeTbl":
		l = 0.93
		sc *= 0.37
	case "band1H", "band1V":
		l = 0.86
		sc *= 0.42
	default:
		return hex
	}
	_ = h
	return strings.TrimPrefix(hslToHex(h, sc, l), "#")
}

// parseTableStyles 解析 ppt/tableStyles.xml，返回 styleId → 各区域填充色。
// 颜色经主题 clrScheme 解析（含 tint/shade/lumMod/lumOff 变换）。
func parseTableStyles(files map[string]*zip.File, theme themeScheme, clrMap map[string]string) map[string]tblStyleFills {
	out := map[string]tblStyleFills{}
	f, ok := files["ppt/tableStyles.xml"]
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
	var curID string
	var cur tblStyleFills
	var region string // wholeTbl/firstRow/... 当前区域名
	regionDepth := 0
	var curFill string
	var curTx string
	inFill := false
	for regionDepth >= 0 {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "tblStyle":
				curID = attrVal(t, "styleId")
				cur = tblStyleFills{}
			case "wholeTbl", "firstRow", "firstCol", "lastRow", "lastCol", "band1H", "band1V":
				region = t.Name.Local
				regionDepth = 1
				inFill = false
				curFill = ""
				curTx = ""
			case "fill":
				if region != "" {
					inFill = true
				}
			case "solidFill":
				if inFill && region != "" && regionDepth == 2 {
					// solidFill 的第一个颜色子元素交给 readColorElement 消费
					// （它会读完该颜色元素）；此处不直接取色，靠下面分支
				}
			case "srgbClr", "schemeClr", "sysClr":
				if region != "" && !inFill && curTx == "" {
					// tcTxStyle 的字体色（在 fill 之前）：只记色不消费后续结构，
					// readColorElement 会读到颜色元素结束，与 depth 约定一致
					curTx = readColorElement(dec, t, theme, clrMap)
					continue
				}
				if inFill && region != "" && curFill == "" {
					curFill = readColorElement(dec, t, theme, clrMap)
					// readColorElement 已消费到颜色元素结束；regionDepth 仍为 2，
					// 不变（颜色元素本身不计深度，与 readFirstChildColor 同约定）
					continue
				}
			default:
				if region != "" {
					regionDepth++
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "tblStyle":
				if curID != "" {
					out[curID] = cur
				}
				curID = ""
			case "wholeTbl", "firstRow", "firstCol", "lastRow", "lastCol", "band1H", "band1V":
				if region == t.Name.Local {
					switch region {
					case "wholeTbl":
						cur.whole = "#" + softenTblFill(curFill, region)
					case "firstRow":
						cur.firstRow = curFill
						cur.firstRowTx = curTx
					case "firstCol":
						cur.firstCol = curFill
						cur.firstColTx = curTx
					case "lastRow":
						cur.lastRow = curFill
					case "lastCol":
						cur.lastCol = curFill
					case "band1H":
						cur.band1H = "#" + softenTblFill(curFill, region)
					case "band1V":
						cur.band1V = "#" + softenTblFill(curFill, region)
					}
					region = ""
					regionDepth = 0
					inFill = false
					curFill = ""
					curTx = ""
				}
			case "fill":
				inFill = false
			default:
				if region != "" && regionDepth > 0 {
					regionDepth--
				}
			}
		}
	}
	return out
}

// parsePhLstStyles round58：解析版式/母版中占位符形状的 lstStyle lvl1pPr defRPr
// （颜色/字号/加粗）。这是占位符文本继承的第 2 层：slide rPr → 形状自身 lstStyle
// → 版式占位符 lstStyle → 母版 txStyles → 主题。此前缺版式层：layout3 的标题
// lstStyle 写了 F9F9F9（白），我们落到母版 tx1→lt1（浅绿），VLM 对比标题色差。
// phLstStyle 版式占位符 lstStyle 的 lvl1 默认（样式 + 对齐 + 无符号标记）
type phLstStyle struct {
	runDef
	Align  string // lvl1pPr algn（l/c/r）
	BuNone bool   // lvl1pPr buNone（版式显式无符号 —— 副标题等）
}

func parsePhLstStyles(files map[string]*zip.File, path string, theme themeScheme, clrMap map[string]string) map[string]phLstStyle {
	out := map[string]phLstStyle{}
	f, ok := files[path]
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
	curPh := ""
	inLst := false
	inLvl1 := false
	inDef := false
	cur := runDef{}
	curAlign := ""
	curBuNone := false
	for {
		tok, err := dec.Token()
		if err != nil {
			return out
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "sp":
				curPh = ""
			case "ph":
				curPh = attrVal(t, "type")
				if curPh == "" {
					// round58：idx-only 占位符（<p:ph idx="1"/>）按 i:idx 键入
					if iv := attrVal(t, "idx"); iv != "" {
						curPh = "i:" + iv
					}
				}
			case "lstStyle":
				if curPh != "" {
					inLst = true
				}
			case "lvl1pPr":
				if inLst {
					inLvl1 = true
					// round58：lvl1pPr 的 algn / buNone（副标题 algn=ctr+buNone）
					curAlign = ""
					curBuNone = false
					for _, a := range t.Attr {
						if a.Name.Local == "algn" {
							curAlign = a.Value
						}
					}
				}
			case "buNone":
				if inLvl1 {
					curBuNone = true
				}
			case "defRPr":
				if inLvl1 {
					inDef = true
					cur = runDef{}
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "sz":
							cur.SizePt = atoi(a.Value) / 100
						case "b":
							cur.Bold = a.Value == "1" || a.Value == "true"
						}
					}
				}
			case "srgbClr":
				if inDef {
					cur.Color = "#" + strings.ToUpper(attrVal(t, "val"))
				}
			case "schemeClr":
				if inDef {
					if c := resolveScheme(theme, clrMap, attrVal(t, "val")); c != "" {
						cur.Color = "#" + c
					}
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "lvl1pPr":
				if inLvl1 && curPh != "" {
					if cur.SizePt != 0 || cur.Color != "" || cur.Bold || curAlign != "" || curBuNone {
						if curAlign == "ctr" {
							curAlign = "c"
						} else if curAlign == "just" {
							curAlign = "l"
						}
						out[curPh] = phLstStyle{runDef: cur, Align: curAlign, BuNone: curBuNone}
					}
					cur = runDef{}
					curAlign = ""
					curBuNone = false
				}
				inLvl1 = false
				inDef = false
			case "lstStyle":
				inLst = false
				curPh = ""
			}
		}
	}
}

// parseBgInfo round58：背景色 + 背景图（bgRef blipFill 场景）。
// 色逻辑与 parseBgColor 相同；命中 bgRef 时附带主题平铺图。
func parseBgInfo(files map[string]*zip.File, path string, theme themeScheme, clrMap map[string]string) (string, bgImageInfo) {
	color := parseBgColor(files, path, theme, clrMap)
	var img bgImageInfo
	// bgRef 的 idx —— 从 path 重新扫一遍拿 idx（parseBgColor 不回传）
	if f, ok := files[path]; ok {
		if rc, e := f.Open(); e == nil {
			dec := xml.NewDecoder(rc)
			dec.Strict = false
			inBg := false
			for {
				tok, e := dec.Token()
				if e != nil {
					break
				}
				switch t := tok.(type) {
				case xml.StartElement:
					if t.Name.Local == "bg" {
						inBg = true
					} else if inBg && t.Name.Local == "bgRef" {
						if idx, e := strconv.Atoi(attrVal(t, "idx")); e == nil {
							// bgRef 的第一个子颜色 = phClr（duotone 基色）
							ph := readFirstChildColor(dec, theme, clrMap)
							img = bgImageAt(files, idx, ph)
						}
					}
				case xml.EndElement:
					if t.Name.Local == "bg" {
						rc.Close()
						return color, img
					}
				}
			}
			rc.Close()
		}
	}
	return color, img
}

// themeImageLuma 估算主题背景图的平均亮度（0..1）。
// duotone 把图片灰度映射到 [暗色, 亮色] —— 取图平均亮度做纯色近似
// （LibreOffice 对本 deck 实测 #8A8B83，公式吻合 ±1）。
// theme rels 可引用多张图（bgFillStyleLst 的 1002/1003 各一），
// bgRef 不带 embed 信息 —— 取全部 theme 图的平均亮度（灰度纹理间
// 差异小，误差可忽略）。解码一次 1024x768 成本可接受（仅 bgRef
// 引用 blipFill 时调用）。
func themeImageLuma(files map[string]*zip.File) float64 {
	tp := findThemePath(files)
	if tp == "" {
		return 0.5
	}
	relsPath := strings.Replace(tp, "theme/", "theme/_rels/", 1) + ".rels"
	imgs := relsAllTargets(files, relsPath, "image")
	if len(imgs) == 0 {
		return 0.5
	}
	var sum float64
	var n float64
	for _, imgPath := range imgs {
		f, ok := files[imgPath]
		if !ok {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			continue
		}
		luma := imageAvgLuma(rc)
		rc.Close()
		if luma >= 0 {
			sum += luma
			n++
		}
	}
	if n == 0 {
		return 0.5
	}
	return sum / n
}

// themeImageLumaByID 按关系 id 精确取主题图亮度；id 无效时回退全图平均。
func themeImageLumaByID(files map[string]*zip.File, relID string) float64 {
	tp := findThemePath(files)
	if tp == "" {
		return 0.5
	}
	if relID != "" {
		relsPath := strings.Replace(tp, "theme/", "theme/_rels/", 1) + ".rels"
		if target := relsTargetByID(files, relsPath, relID); target != "" {
			if f, ok := files[target]; ok {
				if rc, err := f.Open(); err == nil {
					l := imageAvgLuma(rc)
					rc.Close()
					if l >= 0 {
						return l
					}
				}
			}
		}
	}
	return themeImageLuma(files)
}

// imageAvgLuma 解码一张图并返回平均亮度（0..1）；失败返回 -1。
func imageAvgLuma(r io.Reader) float64 {
	img, err := jpeg.Decode(r)
	if err != nil {
		return -1
	}
	b := img.Bounds()
	// 网格采样 ≤ 32x32
	stepX := (b.Dx() + 31) / 32
	stepY := (b.Dy() + 31) / 32
	if stepX < 1 {
		stepX = 1
	}
	if stepY < 1 {
		stepY = 1
	}
	var sum float64
	var n float64
	for y := b.Min.Y; y < b.Max.Y; y += stepY {
		for x := b.Min.X; x < b.Max.X; x += stepX {
			r32, g32, b32, _ := img.At(x, y).RGBA()
			// Rec.601 亮度
			l := (0.299*float64(r32) + 0.587*float64(g32) + 0.114*float64(b32)) / 65535
			sum += l
			n++
		}
	}
	if n == 0 {
		return -1
	}
	return sum / n
}

// mixHex 线性混合两色（t=0 → c1, t=1 → c2）
func mixHex(c1, c2 string, t float64) string {
	r1, g1, b1 := hexRGB(c1)
	r2, g2, b2 := hexRGB(c2)
	if t < 0 {
		t = 0
	}
	if t > 1 {
		t = 1
	}
	r := r1 + (r2-r1)*t
	g := g1 + (g2-g1)*t
	b := b1 + (b2-b1)*t
	return fmt.Sprintf("%02X%02X%02X", int(r+0.5), int(g+0.5), int(b+0.5))
}

// hexRGB 十六进制 → RGB
func hexRGB(hex string) (float64, float64, float64) {
	hex = strings.TrimPrefix(hex, "#")
	if len(hex) != 6 {
		return 0, 0, 0
	}
	v := func(s string) float64 {
		n, err := strconv.ParseUint(s, 16, 32)
		if err != nil {
			return 0
		}
		return float64(n)
	}
	return v(hex[0:2]), v(hex[2:4]), v(hex[4:6])
}

// relsTargetSuffix 返回 rels 里第一个 Type 以 suffix 结尾且 Target 为图片的完整路径
func relsTargetSuffix(files map[string]*zip.File, relsPath, typeSuffix string) string {
	target := relsOfType(files, relsPath, typeSuffix)
	if target == "" {
		return ""
	}
	// rels 相对路径 → zip 全路径（theme/_rels/x.rels 的 ../media/y.jpg → ppt/media/y.jpg）
	dir := strings.TrimSuffix(relsPath, "/_rels/"+path.Base(relsPath))
	return normalizeZipPath(dir, target)
}

// relsTargetByID 返回 rels 里指定 Id 的 Target 完整 zip 路径
func relsTargetByID(files map[string]*zip.File, relsPath, id string) string {
	f, ok := files[relsPath]
	if !ok {
		return ""
	}
	rc, err := f.Open()
	if err != nil {
		return ""
	}
	defer rc.Close()
	dir := strings.TrimSuffix(relsPath, "/_rels/"+path.Base(relsPath))
	dec := xml.NewDecoder(rc)
	dec.Strict = false
	for {
		tok, err := dec.Token()
		if err != nil {
			return ""
		}
		if t, ok := tok.(xml.StartElement); ok && t.Name.Local == "Relationship" {
			if attrVal(t, "Id") == id {
				target := attrVal(t, "Target")
				if target == "" {
					return ""
				}
				return normalizeZipPath(dir, target)
			}
		}
	}
}

// relsAllTargets 返回 rels 里全部指定类型关系的完整 zip 路径
func relsAllTargets(files map[string]*zip.File, relsPath, typeSuffix string) []string {
	var out []string
	f, ok := files[relsPath]
	if !ok {
		return nil
	}
	rc, err := f.Open()
	if err != nil {
		return nil
	}
	defer rc.Close()
	dir := strings.TrimSuffix(relsPath, "/_rels/"+path.Base(relsPath))
	dec := xml.NewDecoder(rc)
	dec.Strict = false
	for {
		tok, err := dec.Token()
		if err != nil {
			return out
		}
		if t, ok := tok.(xml.StartElement); ok && t.Name.Local == "Relationship" {
			typ := attrVal(t, "Type")
			target := attrVal(t, "Target")
			if strings.HasSuffix(typ, typeSuffix) && target != "" {
				if full := normalizeZipPath(dir, target); full != "" {
					out = append(out, full)
				}
			}
		}
	}
}

// normalizeZipPath 合并 zip 内相对路径
func normalizeZipPath(baseDir, rel string) string {
	rel = strings.ReplaceAll(rel, "\\", "/")
	parts := strings.Split(baseDir+"/"+rel, "/")
	var stack []string
	for _, p := range parts {
		switch p {
		case ".", "":
		case "..":
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
		default:
			stack = append(stack, p)
		}
	}
	return strings.Join(stack, "/")
}

// relsOfType 在 rels 文件里找第一个 Type 以 suffix 结尾的关系的 Target
func relsOfType(files map[string]*zip.File, relsPath, typeSuffix string) string {
	f, ok := files[relsPath]
	if !ok {
		return ""
	}
	rc, err := f.Open()
	if err != nil {
		return ""
	}
	defer rc.Close()
	dec := xml.NewDecoder(rc)
	dec.Strict = false
	for {
		tok, err := dec.Token()
		if err != nil {
			return ""
		}
		if se, ok := tok.(xml.StartElement); ok && se.Name.Local == "Relationship" {
			ty, target := "", ""
			for _, a := range se.Attr {
				switch a.Name.Local {
				case "Type":
					ty = a.Value
				case "Target":
					target = a.Value
				}
			}
			if strings.HasSuffix(ty, typeSuffix) && target != "" {
				return resolveRelPath(relsPath, target)
			}
		}
	}
}

// resolveRelPath 把 rels 的相对 Target 解析为包内路径
func resolveRelPath(relsPath, target string) string {
	base := relsPath // ppt/slides/_rels/slide1.xml.rels
	if i := strings.Index(base, "/_rels/"); i >= 0 {
		base = base[:i] // ppt/slides
	} else {
		base = ""
	}
	// round29 修复：先把 base 也入栈再按 target 的 ../ 弹出 ——
	// 旧实现只对 target 建栈，"../slideLayouts/x" 的 .. 无栈可弹，
	// base 被丢弃后又拼回 slides 目录（layoutPh 全空 → 占位符几何
	// 继承失效，标题堆到页面顶部）。
	stack := []string{}
	if base != "" {
		stack = append(stack, strings.Split(base, "/")...)
	}
	parts := strings.Split(strings.TrimPrefix(target, "/"), "/")
	for _, p := range parts {
		switch p {
		case "", ".":
		case "..":
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
		default:
			stack = append(stack, p)
		}
	}
	if len(stack) == 0 {
		return ""
	}
	return strings.Join(stack, "/")
}

// ---------- 颜色解析 ----------

func attrVal(se xml.StartElement, local string) string {
	for _, a := range se.Attr {
		if a.Name.Local == local {
			return a.Value
		}
	}
	return ""
}

func sysColorHex(se xml.StartElement) string {
	if last := attrVal(se, "lastClr"); last != "" {
		return strings.ToUpper(last)
	}
	switch attrVal(se, "val") {
	case "window":
		return "FFFFFF"
	default:
		return "000000"
	}
}

// resolveScheme 把 schemeClr 的 val（可能是 bg1/tx1 等映射名）解析为 RRGGBB
func resolveScheme(theme themeScheme, clrMap map[string]string, val string) string {
	if clrMap != nil {
		if mapped, ok := clrMap[val]; ok {
			val = mapped
		}
	}
	if c, ok := theme[val]; ok && c != "" {
		return c
	}
	switch val {
	case "dk1", "tx1":
		return "000000"
	case "lt1", "bg1":
		return "FFFFFF"
	case "dk2", "tx2":
		return "44546A"
	case "lt2", "bg2":
		return "E7E6E6"
	case "accent1":
		return "4472C4"
	case "accent2":
		return "ED7D31"
	case "accent3":
		return "A5A5A5"
	case "accent4":
		return "FFC000"
	case "accent5":
		return "5B9BD5"
	case "accent6":
		return "70AD47"
	case "hlink":
		return "0563C1"
	case "folHlink":
		return "954F72"
	}
	return ""
}

// hexToHsl / hslToHex：色彩变换用
func hexToHsl(hex string) (h, s, l float64, ok bool) {
	hex = strings.TrimPrefix(hex, "#")
	if len(hex) == 3 {
		hex = string([]byte{hex[0], hex[0], hex[1], hex[1], hex[2], hex[2]})
	}
	if len(hex) != 6 {
		return 0, 0, 0, false
	}
	v, err := strconv.ParseUint(hex, 16, 32)
	if err != nil {
		return 0, 0, 0, false
	}
	r := float64((v>>16)&0xFF) / 255
	g := float64((v>>8)&0xFF) / 255
	b := float64(v&0xFF) / 255
	max, min := r, r
	if g > max {
		max = g
	}
	if b > max {
		max = b
	}
	if g < min {
		min = g
	}
	if b < min {
		min = b
	}
	l = (max + min) / 2
	if max == min {
		return 0, 0, l, true
	}
	d := max - min
	if l > 0.5 {
		s = d / (2 - max - min)
	} else {
		s = d / (max + min)
	}
	switch max {
	case r:
		h = (g - b) / d
		if g < b {
			h += 6
		}
	case g:
		h = (b-r)/d + 2
	default:
		h = (r-g)/d + 4
	}
	h /= 6
	return h, s, l, true
}

func hslToHex(h, s, l float64) string {
	clamp := func(v float64) float64 {
		if v < 0 {
			return 0
		}
		if v > 1 {
			return 1
		}
		return v
	}
	h = clamp(h)
	s = clamp(s)
	l = clamp(l)
	var r, g, b float64
	if s == 0 {
		r, g, b = l, l, l
	} else {
		q := l
		if q > 0.5 {
			q = 1 - l
		}
		q = l + q*s
		p := 2*l - q
		f := func(t float64) float64 {
			if t < 0 {
				t++
			}
			if t > 1 {
				t--
			}
			switch {
			case t < 1.0/6.0:
				return p + (q-p)*6*t
			case t < 0.5:
				return q
			case t < 2.0/3.0:
				return p + (q-p)*(2.0/3.0-t)*6
			default:
				return p
			}
		}
		r, g, b = f(h+1.0/3.0), f(h), f(h-1.0/3.0)
	}
	to := func(v float64) int { return int(clamp(v)*255 + 0.5) }
	return fmt.Sprintf("%02X%02X%02X", to(r), to(g), to(b))
}

// applyColorTransforms 处理 lumMod/lumOff/shade/tint（Office 常见的明暗变体）
func applyColorTransforms(hex string, lumMod, lumOff, shade, tint float64) string {
	h, s, l, ok := hexToHsl(hex)
	if !ok {
		return strings.TrimPrefix(hex, "#")
	}
	if shade > 0 {
		l *= shade
	}
	if tint > 0 {
		l += (1 - l) * tint
	}
	if lumMod > 0 {
		l *= lumMod
	}
	if lumOff > 0 {
		l += lumOff
	}
	return hslToHex(h, s, l)
}

// readColorElement 读取一个颜色元素（srgbClr/schemeClr/sysClr）直到其结束，
// 解析 val 与子变换，返回 "#RRGGBB"。theme/clrMap 可为 nil。
func readColorElement(dec *xml.Decoder, start xml.StartElement, theme themeScheme, clrMap map[string]string) string {
	hex, _ := readColorElementA(dec, start, theme, clrMap)
	return hex
}

// readColorElementA 同 readColorElement，额外返回不透明度百分比（a:alpha val/1000，
// 100 = 不透明）。装饰层大量使用 10% 白（bg1 alpha=10000），不解析会把背景整片盖白。
func readColorElementA(dec *xml.Decoder, start xml.StartElement, theme themeScheme, clrMap map[string]string) (string, int) {
	var base string
	var lumMod, lumOff, shade, tint float64
	alpha := 100
	switch start.Name.Local {
	case "srgbClr":
		base = strings.ToUpper(attrVal(start, "val"))
	case "sysClr":
		base = sysColorHex(start)
	case "schemeClr":
		base = resolveScheme(theme, clrMap, attrVal(start, "val"))
	case "prstClr":
		base = resolveScheme(theme, nil, attrVal(start, "val"))
	}
	depth := 1
	for depth > 0 {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			depth++
			switch t.Name.Local {
			case "lumMod":
				if f, e := strconv.ParseFloat("0."+strings.TrimSuffix(attrVal(t, "val"), "000"), 64); e == nil {
					// val 为千分比字符串（如 "40000" → 0.4）
					if v, e2 := strconv.Atoi(attrVal(t, "val")); e2 == nil {
						lumMod = float64(v) / 100000
					} else {
						_ = f
					}
				}
			case "lumOff":
				if v, e := strconv.Atoi(attrVal(t, "val")); e == nil {
					lumOff = float64(v) / 100000
				}
			case "shade":
				if v, e := strconv.Atoi(attrVal(t, "val")); e == nil {
					shade = float64(v) / 100000
				}
			case "tint":
				if v, e := strconv.Atoi(attrVal(t, "val")); e == nil {
					tint = float64(v) / 100000
				}
			case "alpha":
				if v, e := strconv.Atoi(attrVal(t, "val")); e == nil {
					if p := v / 1000; p < alpha {
						alpha = p
					}
				}
			}
		case xml.EndElement:
			depth--
		}
	}
	if base == "" {
		return "", alpha
	}
	base = strings.TrimPrefix(base, "#")
	if lumMod > 0 || lumOff > 0 || shade > 0 || tint > 0 {
		base = applyColorTransforms(base, lumMod, lumOff, shade, tint)
	}
	return "#" + strings.ToUpper(base), alpha
}

// ---------- 解析入口 ----------

// Parse 解析 pptx 为 UDM
// 每张幻灯片转换为一个 RawBlock（kind="slide"），
// 包含 title、bullets、notes 以及完整的 shapes（文本/矩形/图片几何体，含逐段样式），
// 以便前端真正渲染幻灯片版面。
func (p *Parser) Parse(r io.Reader) (*core.Document, []core.Warning, error) {
	warnings := []core.Warning{}

	data, err := io.ReadAll(r)
	if err != nil {
		return nil, warnings, fmt.Errorf("read pptx: %w", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, warnings, fmt.Errorf("open zip: %w", err)
	}

	files := make(map[string]*zip.File)
	for _, f := range zr.File {
		files[f.Name] = f
	}

	// 收集所有 slide 文件，按编号排序
	var slideNames []string
	for name := range files {
		if strings.HasPrefix(name, "ppt/slides/slide") && strings.HasSuffix(name, ".xml") {
			slideNames = append(slideNames, name)
		}
	}
	sort.Slice(slideNames, func(i, j int) bool {
		return extractSlideNum(slideNames[i]) < extractSlideNum(slideNames[j])
	})

	// 幻灯片页面尺寸（EMU），默认 16:9
	pageWEMU, pageHEMU := int64(12192000), int64(6858000)
	if pf, ok := files["ppt/presentation.xml"]; ok {
		if prc, e := pf.Open(); e == nil {
			pageWEMU, pageHEMU = parsePresentationSize(prc)
			prc.Close()
		}
	}

	if len(slideNames) == 0 {
		return nil, warnings, fmt.Errorf("no slides found in pptx")
	}

	doc := &core.Document{
		Meta:   core.Meta{Title: "Presentation"},
		Blocks: []core.Block{},
	}

	// 提取元数据
	if coreFile, ok := files["docProps/core.xml"]; ok {
		if rc, err := coreFile.Open(); err == nil {
			parseCoreProps(rc, &doc.Meta)
			rc.Close()
		}
	}

	// 主题 + 母版（全局解析一次）
	theme := parseTheme(files)
	var master *masterExtras
	var masterBg string
	// 母版形状（MasterShapes）：写盘端 slideWrite 同名，前端 SlideEditor 母版视图消费
	var masterShapes []shapeDef
	var masterBgImgRef bgImageInfo
	{
		masterPath := ""
		for name := range files {
			if strings.HasPrefix(name, "ppt/slideMasters/slideMaster") && strings.HasSuffix(name, ".xml") {
				if masterPath == "" || name < masterPath {
					masterPath = name
				}
			}
		}
		if masterPath != "" {
			master = parseMasterExtras(files, masterPath, theme)
			var masterBgImg bgImageInfo
			masterBg, masterBgImg = parseBgInfo(files, masterPath, theme, master.clrMap)
			_ = masterBgImg // 母版背景图与版式共用主题图；slide 装配时按 layout/master 回退统一取
			masterBgImgRef = masterBgImg
			// 母版形状（对齐 MS PPT 母版层）：解析 slideMaster spTree 中的形状，
			// 随每页 slide 数据回传前端（普通视图作装饰底层渲染）。
			// round58：过滤占位符（母版占位符是模板提示，不应渲染 —— 之前
			// body/dt/ftr/sldNum 提示文本全部进装饰层）；装饰 = 非占位符形状。
			if mf, ok := files[masterPath]; ok {
				if mrc, merr := mf.Open(); merr == nil {
					ms := parseSlide(mrc, masterPath, files, map[string]string{}, theme, master, map[string]phXfrm{}, map[string]phXfrm{}, map[string]string{}, map[string]string{}, map[string]phLstStyle{})
					mrc.Close()
					masterShapes = ms.Shapes
				}
			}
		} else {
			master = &masterExtras{clrMap: defaultClrMap(), txStyles: map[string]runDef{}}
		}
	}

	// round66：讲义母版（handoutMaster1.xml → 前端 SlideData.handoutMaster 往返）。
	// 解析四占位符文本（dt/hdr/ftr）+ rPr 字号/颜色；sldNum 用 fld 存在即 pageOn=true。
	var handoutInfo map[string]any
	{
		hmPath := ""
		for name := range files {
			if strings.HasPrefix(name, "ppt/handoutMasters/handoutMaster") && strings.HasSuffix(name, ".xml") {
				if hmPath == "" || name < hmPath {
					hmPath = name
				}
			}
		}
		if hmPath != "" {
			if hf, ok := files[hmPath]; ok {
				if hrc, herr := hf.Open(); herr == nil {
					handoutInfo = parseHandoutMaster(hrc)
					hrc.Close()
				}
			}
		}
	}

	// 解析每张幻灯片
	for _, slideName := range slideNames {
		f := files[slideName]
		rc, err := f.Open()
		if err != nil {
			warnings = append(warnings, core.Warning{
				Level: "warn", Stage: "unzip",
				Message: fmt.Sprintf("open %s: %v", slideName, err),
			})
			continue
		}
		relsName := slideRelsName(slideName)
		var rels map[string]string
		if rf, ok := files[relsName]; ok {
			if rrc, e := rf.Open(); e == nil {
				rels = parseRels(rrc)
				rrc.Close()
			}
		}

		// 版式背景（幻灯片未设背景时回退）+ 版式/母版占位符几何
		layoutBg := ""
		layoutBgImg := bgImageInfo{}
		layoutDecor := []shapeDef{}
		layoutShowMaster := true
		layoutStyles := map[string]phLstStyle{}
		layoutPh := map[string]phXfrm{}
		layoutVanc := map[string]string{}
		if layoutPath := relsOfType(files, relsName, "slideLayout"); layoutPath != "" {
			// 版式可以声明 showMasterSp="0" —— 此时不显示母版形状（标题版式
			// 常见），再叠加母版会把 10% 白色装饰叠成实白。
			layoutShowMaster = layoutShowMasterSp(files, layoutPath)
			layoutBg, layoutBgImg = parseBgInfo(files, layoutPath, theme, master.clrMap)
			layoutPh = parsePlaceholderXfrms(files, layoutPath)
			// round29：占位符垂直锚点继承（layout bodyPr anchor="b" 等 ——
			// slide 未设 anchor 时按版式/母版继承，LibreOffice 同行为）
			layoutVanc = parsePlaceholderVanchors(files, layoutPath)
			// round58：版式占位符 lstStyle（颜色/字号继承第 2 层）
			layoutStyles = parsePhLstStyles(files, layoutPath, theme, master.clrMap)
			// round58：版式装饰形状（分隔线/圆点等非占位符形状 —— MS 每页
			// 底层渲染；之前完全未解析，标题页的橙点装饰全丢）
			if lf, ok := files[layoutPath]; ok {
				if lrc, lerr := lf.Open(); lerr == nil {
					// 版式装饰若含图片（仅标题版式全幅背景图）必须带版式 rels，
					// 否则图片解析为空、整页只剩母版渐变绿底。
					layoutRels := map[string]string{}
					if lrelName := slideRelsName(layoutPath); lrelName != relsName {
						if lrf, rok := files[lrelName]; rok {
							if lrrc, e := lrf.Open(); e == nil {
								layoutRels = parseRels(lrrc)
								lrrc.Close()
							}
						}
					}
					ls := parseSlide(lrc, layoutPath, files, layoutRels, theme, master, map[string]phXfrm{}, map[string]phXfrm{}, map[string]string{}, map[string]string{}, map[string]phLstStyle{})
					lrc.Close()
					for _, d := range ls.Shapes {
						if d.Ph == "" && d.PhIdx == "" {
							layoutDecor = append(layoutDecor, d)
						}
					}
				}
			}
		}
		masterPh := map[string]phXfrm{}
		masterVanc := map[string]string{}
		for nm := range files {
			if strings.HasPrefix(nm, "ppt/slideMasters/slideMaster") && strings.HasSuffix(nm, ".xml") {
				for k, v := range parsePlaceholderXfrms(files, nm) {
					if _, dup := masterPh[k]; !dup {
						masterPh[k] = v
					}
				}
				for k, v := range parsePlaceholderVanchors(files, nm) {
					if _, dup := masterVanc[k]; !dup {
						masterVanc[k] = v
					}
				}
			}
		}

		slide := parseSlide(rc, slideName, files, rels, theme, master, layoutPh, masterPh, layoutVanc, masterVanc, layoutStyles)
		rc.Close()

		// 背景逐级回退：slide 自身 → 版式 → 母版（色与图同链）
		if slide.Bg == "" {
			slide.Bg = layoutBg
		}
		if slide.Bg == "" {
			slide.Bg = masterBg
		}
		slide.BgImg = layoutBgImg
		slide.HasBgImg = layoutBgImg.Img != ""
		if !slide.HasBgImg {
			slide.BgImg = masterBgImgRef
			slide.HasBgImg = masterBgImgRef.Img != ""
		}
		// 装饰层：母版非占位符 + 版式非占位符（母版先铺，版式叠加）
		decor := make([]shapeDef, 0, len(masterShapes)+len(layoutDecor))
		if layoutShowMaster {
			for _, d := range masterShapes {
				if d.Ph == "" && d.PhIdx == "" {
					decor = append(decor, d)
				}
			}
		}
		decor = append(decor, layoutDecor...)

		// 幻灯片标题作为 Heading，正文作为段落列表（供大纲视图使用）
		if slide.Title != "" {
			doc.Blocks = append(doc.Blocks, &core.Heading{
				Level:  2,
				Inline: []core.Inline{core.Text{Content: slide.Title, Bold: true}},
			})
		}
		for _, b := range slide.Bullets {
			doc.Blocks = append(doc.Blocks, &core.BulletList{
				Items: [][]core.Block{{
					&core.Paragraph{Inline: []core.Inline{core.Text{Content: b}}},
				}},
				Ordered: false,
			})
		}
		// 保存原始信息到 RawBlock（含完整 shapes）
		doc.Blocks = append(doc.Blocks, &core.RawBlock{
			Kind: "slide",
			Data: map[string]any{
				"slideNum":     extractSlideNum(slideName),
				"slideName":    slideName,
				"title":        slide.Title,
				"bullets":      slide.Bullets,
				"notes":        slide.Notes,
				"bg":           slide.Bg,
				"transition":   slide.Transition,
				"shapes":       slide.Shapes,
				"masterShapes": decor,
				// round58：背景纹理图（bgRef → 主题 bgFillStyleLst blipFill）
				"bgImg":      slide.BgImg.Img,
				"bgImgTileW": slide.BgImg.TileW,
				"bgImgTileH": slide.BgImg.TileH,
				"pageW":      pageWEMU,
				"pageH":      pageHEMU,
				// round66：讲义母版（随首页携带 —— SlideEditor 讲义母版视图恢复）
				"handoutMaster": handoutInfo,
				// round73：占位符（标题/正文）富文本 paras —— 前端选定文字格式
				// 重开还原（titleParas/contentParas）。占位符 shapes 里按 Ph 字段提取。
				"titleParas":   phParas(slide.Shapes, "ctrTitle"),
				"contentParas": phParas(slide.Shapes, "body"),
			},
		})
	}

	return doc, warnings, nil
}

// phParas 从幻灯片形状中按占位符类型（ctrTitle/body）提取富文本 paras
// （round73：前端标题/正文选定文字格式重开还原）。非占位符 / 无 paras 返回 nil。
func phParas(shapes []shapeDef, ph string) []paraDef {
	for _, s := range shapes {
		if s.Ph == ph && len(s.Paras) > 0 {
			return s.Paras
		}
	}
	return nil
}

// slideRelsName 由 ppt/slides/slideN.xml 得到 ppt/slides/_rels/slideN.xml.rels
func slideRelsName(slideName string) string {
	base := slideName
	if i := strings.LastIndex(base, "/"); i >= 0 {
		dir := base[:i]
		file := base[i+1:]
		return dir + "/_rels/" + file + ".rels"
	}
	return "_rels/" + base + ".rels"
}

// parseHandoutMaster 解析讲义母版（round66：页眉/页脚/日期/页码占位符 → 前端模型）。
// 流式解码（本包风格，无 DOM 树工具）：状态机 —— 进入 <p:ph type=…> 记录当前占位符
// 类型，随后首个 <a:t> 文本归它；rPr 的 sz/srgbClr 作为样式。sldNum 出现 = pageOn。
// 解析失败返回 nil（前端 normalizeHandout 兜底默认值）。
func parseHandoutMaster(rc io.Reader) map[string]any {
	data, err := io.ReadAll(rc)
	if err != nil {
		return nil
	}
	dec := xml.NewDecoder(bytes.NewReader(data))
	out := map[string]any{}
	pageOn := false
	curPh := ""            // 当前占位符类型（dt/hdr/ftr/sldNum）
	textDone := false      // 当前占位符的文本已取
	var rPrAttr []xml.Attr // 当前 rPr 的属性（含子元素 srgbClr 的 val 以 Attr 模拟）
	curSrgb := ""
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "ph":
				for _, a := range t.Attr {
					if a.Name.Local == "type" {
						curPh = a.Value
						textDone = false
						if curPh == "sldNum" {
							pageOn = true
						}
					}
				}
			case "rPr":
				if curPh != "" {
					rPrAttr = t.Attr
				}
			case "srgbClr":
				if curPh != "" {
					for _, a := range t.Attr {
						if a.Name.Local == "val" {
							curSrgb = a.Value
						}
					}
				}
			case "t":
				if curPh != "" && !textDone {
					// 读取下一个 token（CharData）作为占位符文本
					if next, err2 := dec.Token(); err2 == nil {
						if cd, ok := next.(xml.CharData); ok {
							text := strings.TrimSpace(string(cd))
							switch curPh {
							case "dt":
								out["date"] = text
							case "hdr":
								out["header"] = text
							case "ftr":
								out["footer"] = text
							}
							textDone = true
						}
					}
				}
			}
		case xml.EndElement:
			if t.Name.Local == "sp" {
				curPh = ""
				textDone = false
			}
			if t.Name.Local == "txBody" || t.Name.Local == "p" {
				if curPh != "" && len(rPrAttr) > 0 {
					for _, a := range rPrAttr {
						if a.Name.Local == "sz" {
							if n := atoiSafe(a.Value); n > 0 {
								out["fontSize"] = int(n) / 100
							}
						}
					}
					if len(curSrgb) == 6 {
						out["color"] = "#" + strings.ToUpper(curSrgb)
					}
					rPrAttr = nil
					curSrgb = ""
				}
			}
		}
	}
	if pageOn {
		out["pageOn"] = true
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// parsePresentationSize 读取 ppt/presentation.xml 的 <p:sldSz cx cy/>（EMU）。
// 默认返回 16:9 (12192000 x 6858000)。
func parsePresentationSize(r io.Reader) (int64, int64) {
	w, h := int64(12192000), int64(6858000)
	dec := xml.NewDecoder(r)
	dec.Strict = false
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		t, ok := tok.(xml.StartElement)
		if !ok {
			continue
		}
		if t.Name.Local == "sldSz" {
			for _, a := range t.Attr {
				switch a.Name.Local {
				case "cx":
					w = atoi64(a.Value)
				case "cy":
					h = atoi64(a.Value)
				}
			}
			break
		}
	}
	return w, h
}

// parseRels 解析 .rels 文件，返回 rId -> Target
func parseRels(r io.Reader) map[string]string {
	out := map[string]string{}
	dec := xml.NewDecoder(r)
	dec.Strict = false
	for {
		tok, err := dec.Token()
		if err != nil {
			return out
		}
		if se, ok := tok.(xml.StartElement); ok && se.Name.Local == "Relationship" {
			var id, target string
			for _, a := range se.Attr {
				switch a.Name.Local {
				case "Id":
					id = a.Value
				case "Target":
					target = a.Value
				}
			}
			if id != "" && target != "" {
				out[id] = target
			}
		}
	}
}

// ---------- 幻灯片状态机 ----------

// slideParseCtx 单张幻灯片的解析上下文
type slideParseCtx struct {
	files    map[string]*zip.File // 表格样式解析用（ppt/tableStyles.xml）
	theme    themeScheme
	clrMap   map[string]string
	txStyles map[string]runDef
	layoutPh map[string]phXfrm // 版式占位符几何
	masterPh map[string]phXfrm // 母版占位符几何
	// round58：母版样式级对齐/项目符号（段落继承）
	masterAligns    map[string]string
	masterBullets   map[string]masterBulletDef
	masterMarL      int64 // 母版 bodyStyle lvl1 marL
	masterIndent    int64
	masterHasIndent bool
	masterSpcBefPct float64
	masterSpcBefPt  float64
	// round58：版式占位符 lstStyle（颜色/字号继承第 2 层 + algn/buNone）
	layoutStyles map[string]phLstStyle
}

// parseSlide 解析单张幻灯片 XML，提取形状（文本/矩形/图片），含完整段落样式
func parseSlide(r io.Reader, name string, files map[string]*zip.File, rels map[string]string,
	theme themeScheme, master *masterExtras, layoutPh, masterPh map[string]phXfrm,
	layoutVanc, masterVanc map[string]string, layoutStyles map[string]phLstStyle) *slideContent {

	slide := &slideContent{}
	dec := xml.NewDecoder(r)
	dec.Strict = false

	ctx := &slideParseCtx{
		files:    files,
		theme:    theme,
		clrMap:   master.clrMap,
		txStyles: master.txStyles,
		layoutPh: layoutPh,
		masterPh: masterPh,
		// round58：母版样式级对齐/项目符号（段落继承）
		masterAligns:    master.aligns,
		masterBullets:   master.bullets,
		masterMarL:      master.bodyMarL,
		masterIndent:    master.bodyIndent,
		masterHasIndent: master.bodyHasIndent,
		masterSpcBefPct: master.bodySpcBefPct,
		masterSpcBefPt:  master.bodySpcBefPt,
		layoutStyles:    layoutStyles,
	}

	var shapes []shapeDef
	var cur *shapeDef
	var curBlipRID string
	var sawOff, sawExt bool // 当前形状是否自带完整 xfrm（占位符可继承版式/母版）
	var curPhIdx string     // 当前占位符 idx

	// 组（p:grpSp）上下文栈：支持嵌套；栈顶为最内层组
	var grpStack []grpXfrm
	grpN := 0

	// round32 SmartArt：graphicFrame 上下文（几何 + dgm:relIds 的 dm rId）。
	// nil = 不在 graphicFrame 内（off/ext 等事件归普通形状/组逻辑处理）
	var dgmFrame *dgmFrameState

	// 文本形状累积状态
	var paras []paraDef  // 当前形状的所有段落
	var curPara *paraDef // 当前段落
	var curRun *runDef   // 当前 run

	// 形状级默认样式（txBody/lstStyle/lvl1pPr/defRPr）
	var shapeDefault runDef
	var inLstLvl1 bool
	var inShapeDefRPr bool

	// 上下文标志
	var inTxBody, inPara, inRun, inFld, inPic, inBlipFill bool
	var inSpPr, inLn, inBgPr, inBgElem, inEndPr bool
	var fillCtx string // solidFill/gradFill 的归属：run|defrpr|bg|shape|ln|""
	var bodyVanchor string

	// 新增样式状态（与写入器支持的特性一一对应）
	var inTransition bool             // p:transition 内
	var inPPr, inLnSpc, inSpcBef bool // 段落属性 / 行距内 / 段前距内
	var pPrMarL int64                 // 当前段落 pPr 的 marL（用于推断缩进层级）
	var inGs bool                     // 渐变停止点 a:gs 内
	var gsColors []string             // 当前形状渐变已收集的停止色（≤2）
	var gsAlphas []int                // 与 gsColors 对应的不透明度百分比
	// 自由曲线（custGeom）：整条 path 拼成 SVG 路径串
	var cpD strings.Builder
	var cpW, cpH int64
	var cpOnPath, cpLetterPending bool
	var cpCmd string
	var inGlow bool       // a:glow 内
	var inBgBlipFill bool // 背景图片填充内
	var bgBlipRID string  // 背景图 rId
	// 段落是否为空（无任何 run）
	paraHasRun := false
	// OMML 公式（m:oMath）：复用 Word 的公式引擎——收片段原文后走 ommlToLatex
	// 变 LaTeX，前端用 KaTeX 渲染（round80）。inMath 期间 start/end 不处理结构。
	var mathFrag strings.Builder
	inMath := false
	// a:tbl：单元格形状在 graphicFrame 结束时按 tblGrid/tr 生成
	var tblCells []shapeDef
	var tblRowH []int64
	var tblColW []int64
	var tblCurH int64
	var tblCurParas []paraDef
	var tblCellX, tblCellY int64
	var tblRow int
	curTbl := ""
	var inTblTC int
	var tblHasBlip []bool
	var tblBlipImg []string
	// 表格样式（tblPr/@firstRow 等 + tableStyleId → tableStyles.xml 区域填充）
	var tblFirstRow, tblFirstCol, tblBandRow, tblBandCol, tblLastRow, tblLastCol bool
	var tblFills tblStyleFills                  // 当前表格的样式填充（空 = 旧硬编码回退）
	var tblCellLH float64                       // 当前单元格首段行距（spcPct；tc 内 pPr）
	var tblStylesCache map[string]tblStyleFills // parseTableStyles 结果（懒解析一次）
	_, _, _, _, _, _, _, _, _ = curTbl, tblCells, tblColW, tblRowH, tblCurH, tblCurParas, tblCellX, tblCellY, tblRow
	_, _, _ = inTblTC, tblHasBlip, tblBlipImg
	// round58：段落自身显式项目符号状态（buNone/buChar/buClr）
	paraBuNone := false
	paraBuChar := ""
	paraBuFont := "" // a:buFont typeface（Wingdings 时映射）
	paraBuClr := ""
	buClrDepth := 0
	// round58：p:style 引用（版式装饰形状常见 —— 椭圆 13 的橙色就是
	// fillRef idx=1 schemeClr accent2，spPr 无任何填充）
	var styleFill, styleLn, styleFont string
	var styleFillIdx, styleLnIdx = -1, -1 // fillRef/lnRef idx；0 = 无填充/无线
	var inStyle, inFillRef, inLnRef, inFontRef bool
	// round58：normAutofit（bodyPr 内 fontScale/lnSpcReduction —— MS 自动
	// 缩字防溢出；slide2 专利列表 fontScale=85% 我们按 100% 渲染 → 溢出截断）
	var autofitScale, autofitLnRed float64

	// finalizePara 结束当前段落：应用默认样式并追加
	finalizePara := func() {
		if curPara == nil {
			return
		}
		// 段首纯空格 run（第 37 页第 4 段的 4 个空格）是首行缩进手段：
		// 浏览器 pre-wrap 会保留段内空格，但段首连续空格会被折叠成一个，
		// 且窄于 LO 的全角停靠位。改写为全角空格 + 保留普通空格尾巴，
		// 让首行落到 LO 的首行缩进位；续行不受影响（空格只在首行开头）。
		if len(curPara.Runs) > 1 {
			nLead := 0
			for nLead < len(curPara.Runs) && strings.TrimSpace(curPara.Runs[nLead].Text) == "" && curPara.Runs[nLead].Text != "\n" {
				nLead++
			}
			if nLead > 0 && nLead < len(curPara.Runs) {
				spc := 0
				for _, rn := range curPara.Runs[:nLead] {
					spc += strings.Count(rn.Text, " ")
				}
				if spc > 0 {
					lead := curPara.Runs[0]
					lead.Text = strings.Repeat("\u3000", spc/4) + strings.Repeat("\u00A0", spc/4+spc%4) + strings.Repeat("\u2009", spc/4)
					curPara.Runs = append([]runDef{lead}, curPara.Runs[nLead:]...)
				}
			}
		}
		// 段末 <a:br/> 只产生一个空行；LO 不画这一行，前端还会把它当
		// 巨型行盒撑高（第 47 页折行重叠）→ 去掉段尾换行 run。
		for n := len(curPara.Runs); n > 0; n-- {
			rn := curPara.Runs[n-1]
			// round81：公式 run 的 Text 为空但 Math 有值，不能当空白 run 裁掉
			// （第 35 页两条回归式末尾的 u_{i,t}/ε_{i,t} 曾被整段丢失）。
			if rn.Math != "" {
				break
			}
			if rn.Text == "\n" || (strings.TrimSpace(rn.Text) == "" && len(curPara.Runs) > 1) {
				curPara.Runs = curPara.Runs[:n-1]
				continue
			}
			break
		}
		if !paraHasRun && len(curPara.Runs) == 0 {
			// 空段落：保留为空行（前端渲染换行），但不渲染项目符号
			curPara.Bullet = false
			curPara.BulletChar = ""
			curPara.Numbered = false
			paras = append(paras, *curPara)
			curPara = nil
			paraHasRun = false
			return
		}
		// 默认样式回退：run 缺失的属性 → 形状默认 → 母版样式
		styleKey := "other"
		if cur != nil {
			switch cur.Ph {
			case "title", "ctrTitle":
				styleKey = "title"
			case "body", "subTitle":
				styleKey = "body"
			case "":
				// round29：无 type 只有 idx 的占位符（<p:ph idx="1"/>）
				// 按版式语义是正文占位符（Title and Content 版式）→ body
				// 样式（26pt 白字等来自 master bodyStyle；此前落 other
				// 默认 → 12px 深灰，正文几乎不可见）
				if curPhIdx != "" {
					styleKey = "body"
				}
			}
		}
		defSize := shapeDefault.SizePt
		defColor := shapeDefault.Color
		defBold := shapeDefault.Bold
		// p:style > fontRef 是形状的文字默认色（封面标题 fontRef=lt1 白），
		// 优先于版式 lstStyle / 母版 txStyles（母版 titleStyle 是 accent1）。
		if defColor == "" && styleFont != "" {
			defColor = styleFont
		}
		if defSize == 0 || defColor == "" {
			// round58：版式占位符 lstStyle 层（标题白色 F9F9F9 / 字号覆盖）
			// 先于母版 txStyles；idx-only 占位符按 body 语义查
			phKey := styleKey
			if cur != nil {
				if phKey == "body" && cur.Ph != "" {
					phKey = cur.Ph // body/subTitle 精确匹配版式 ph 类型
				} else if phKey == "body" && curPhIdx != "" {
					phKey = "i:" + curPhIdx // idx-only 占位符按版式 i:idx 查
				}
			}
			if ls, ok := ctx.layoutStyles[phKey]; ok {
				if defSize == 0 {
					defSize = ls.SizePt
				}
				if defColor == "" {
					defColor = ls.Color
				}
				if !defBold {
					defBold = ls.Bold
				}
			}
			// round58：版式级对齐/无符号（副标题 algn=ctr+buNone）
			if curPara != nil && curPara.Align == "" {
				if ls, ok := ctx.layoutStyles[phKey]; ok && ls.Align != "" {
					curPara.Align = ls.Align
				}
			}
			if curPara != nil && !paraBuNone {
				if ls, ok := ctx.layoutStyles[phKey]; ok && ls.BuNone {
					paraBuNone = true
					curPara.Bullet = false
				}
			}
			if defSize == 0 || defColor == "" {
				if ms, ok := ctx.txStyles[styleKey]; ok {
					if defSize == 0 {
						defSize = ms.SizePt
					}
					if defColor == "" {
						defColor = ms.Color
					}
					if !defBold {
						defBold = ms.Bold
					}
				}
			}
		}
		for i := range curPara.Runs {
			r := &curPara.Runs[i]
			if r.SizePt == 0 {
				r.SizePt = defSize
			}
			if r.Color == "" {
				r.Color = defColor
			}
			if !r.Bold {
				r.Bold = defBold
			}
		}
		// round58：段落对齐默认 —— 段落未写 algn 时继承母版样式（bodyStyle/
		// otherStyle lvl1pPr algn="l"），再兜底左对齐（OOXML 默认 algn=l；
		// 之前前端兜底居中 → 全篇文字居中，MS 实为左对齐）
		if curPara.Align == "" {
			if a, ok := ctx.masterAligns[styleKey]; ok && a != "" {
				curPara.Align = a
			} else {
				curPara.Align = "l"
			}
		}
		// round58：段落级项目符号 —— 显式 buNone → 无符号；否则占位符
		// 段落继承母版样式符号（bodyStyle buChar+buClr=accent2 橙点；
		// 之前只认段落自身 buChar → 继承全丢，正文无橙点）
		if !paraBuNone && !curPara.Bullet {
			if mb, ok := ctx.masterBullets[styleKey]; ok && !mb.None && mb.Char != "" {
				curPara.Bullet = true
				if paraBuChar != "" {
					curPara.BulletChar = paraBuChar
				} else {
					curPara.BulletChar = resolveBulletChar(mb.Char, paraBuFont)
				}
				if paraBuClr != "" {
					curPara.BulletColor = paraBuClr
				} else if mb.Color != "" {
					curPara.BulletColor = mb.Color
				}
			}
		}
		// 母版 bodyStyle lvl1 继承兜底：段落连 pPr 都没有时（如第 37 页）
		// marL==0 才补（悬挂缩进 342900/-274320）。只对正文占位符。
		if curPara.MarL == 0 && curPara.MasterMarL == 0 && ctx.masterMarL > 0 && cur != nil && (cur.Ph == "body" || curPhIdx != "") {
			curPara.MasterMarL = ctx.masterMarL
			curPara.MasterIndent = ctx.masterIndent
			curPara.HasMasterIndent = ctx.masterHasIndent
		}
		// 母版段前距兜底：段落未作者显式 spcBef 时继承 bodyStyle lvl1（仅正文占位符）
		if !curPara.HasSpaceBefore && (ctx.masterSpcBefPct > 0 || ctx.masterSpcBefPt > 0) && cur != nil && (cur.Ph == "body" || curPhIdx != "") {
			curPara.MasterSpcBefPct = ctx.masterSpcBefPct
			curPara.MasterSpcBefPt = ctx.masterSpcBefPt
		}
		paras = append(paras, *curPara)
		curPara = nil
		paraHasRun = false
		paraBuNone, paraBuChar, paraBuClr = false, "", ""
		paraBuFont = ""
	}

	// finalizeShape 结束当前形状：由 paras 计算兼容的扁平字段
	finalizeShape := func() {
		if cur == nil {
			return
		}
		// round58：p:style 引用回退 —— spPr 无显式填充/线色时用
		// fillRef/lnRef 色（装饰形状的橙色/边框来自这里）
		// fillRef idx=0 = 无填充（版式自由曲线常见，之前当 accent1 实填 → 大块深绿）
		if cur.Fill == "" && !cur.FillNone {
			if styleFillIdx == 0 {
				cur.FillNone = true
			} else if styleFill != "" {
				// fillRef idx>=2 指向主题渐变样式（封面标题绿带）
				if g, ok := themeStyleGradient(ctx.theme, styleFillIdx, styleFill); ok && cur.Gradient == "" {
					cur.Gradient = g
				}
				cur.Fill = styleFill
			}
		}
		// noFill / alpha=0 优先：清掉之前可能已经写入的实色（否则文本框变黑块）
		if cur.FillNone {
			cur.Fill = ""
			cur.Gradient = ""
			cur.FillAlpha = 0
		}
		if cur.LineColor == "" && styleLn != "" && styleLnIdx != 0 && !cur.LineNone {
			cur.LineColor = styleLn
			if cur.LineWpt == 0 {
				cur.LineWpt = 1
			}
		}
		if cur.Color == "" && styleFont != "" && cur.Text != "" {
			cur.Color = styleFont
		}
		// round58：normAutofit —— MS 的自动缩字（fontScale）与行距折减。
		// 对齐 MS 视觉：run 字号 × scale；行距按 (1 - lnSpcReduction)。
		if autofitScale > 0 || autofitLnRed > 0 {
			if autofitScale > 0 {
				if cur.SizePt > 0 {
					cur.SizePt = int(float64(cur.SizePt)*autofitScale + 0.5)
				}
				for pi := range paras {
					for ri := range paras[pi].Runs {
						if paras[pi].Runs[ri].SizePt > 0 {
							paras[pi].Runs[ri].SizePt = int(float64(paras[pi].Runs[ri].SizePt)*autofitScale + 0.5)
						}
					}
				}
			}
			if autofitLnRed > 0 {
				base := cur.LineHeight
				if base == 0 {
					base = 1
				}
				cur.LineHeight = base * (1 - autofitLnRed)
			}
		}
		finalizePara()
		// 空段落按原文保留行高（第 22 页图表后的说明段靠 8 个空段落位，
		// 压缩后会与图表重叠）；仅去掉末尾空段，避免框外溢出噪声。
		for len(paras) > 0 {
			last := paras[len(paras)-1]
			empty := true
			for _, rn := range last.Runs {
				if strings.TrimSpace(rn.Text) != "" {
					empty = false
					break
				}
			}
			if !empty {
				break
			}
			paras = paras[:len(paras)-1]
		}
		// 单段落的左缩进（a:pPr/@lvl 推出的 marL）落到形状左内距：
		// 第 44 页「Granger 因果检验」标题 x 为负值，靠 marL 才能回到页内。
		if len(paras) == 1 && cur.PadL == 0 && paras[0].MarL > 0 && !paras[0].Bullet {
			cur.PadL = paras[0].MarL
		}
		// OOXML 默认左内边距 91440 EMU（0.1 英寸）：bodyPr 未写 lIns 时 LO/MS
		// 仍按此值留白（第 37 页续行 x = 框左 + lIns + marL）。之前 PadL 为 0
		// 时前端不加任何内边距，续行整体左移 91440。仅对有文字的文本形生效。
		if cur.PadL == 0 && len(paras) > 0 {
			hasText := false
			for _, pa := range paras {
				for _, rn := range pa.Runs {
					if strings.TrimSpace(rn.Text) != "" {
						hasText = true
						break
					}
				}
				if hasText {
					break
				}
			}
			if hasText {
				cur.PadL = 91440
			}
		}
		cur.Paras = paras
		var sb strings.Builder
		for pi, pa := range paras {
			if pi > 0 {
				sb.WriteString("\n")
			}
			for _, rn := range pa.Runs {
				sb.WriteString(rn.Text)
			}
		}
		cur.Text = sb.String()
		if cur.Align == "" {
			for _, pa := range paras {
				if pa.Align != "" {
					cur.Align = pa.Align
					break
				}
			}
		}
		for _, pa := range paras {
			done := false
			for _, rn := range pa.Runs {
				if rn.Text == "" || strings.TrimSpace(rn.Text) == "" {
					continue
				}
				if cur.Color == "" {
					cur.Color = rn.Color
				}
				if cur.SizePt == 0 {
					cur.SizePt = rn.SizePt
				}
				if !cur.Bold {
					cur.Bold = rn.Bold
				}
				if !cur.Italic {
					cur.Italic = rn.Italic
				}
				if !cur.Underline {
					cur.Underline = rn.Underline
				}
				if cur.Font == "" {
					cur.Font = rn.Font
				}
				done = true
				break
			}
			if done {
				break
			}
		}
		paras = nil
		shapeDefault = runDef{}
	}

	// finishChild 追加子形状：先把坐标经组栈自内向外逐层绝对化，再打上最内层组 ID。
	// 组内子形状的文字/样式解析（paras 等）不受影响，仅几何被换算。
	// 每层换算（每轴独立）：abs = off + (child - chOff) * ext / chExt，
	// 即子空间框 [chOff, chOff+chExt] 映射到父空间框 [off, off+ext]
	// （chOff=off 时等价于 abs = chOff + (child-chOff)*ext/chExt）。
	finishChild := func(sd *shapeDef) {
		for i := len(grpStack) - 1; i >= 0; i-- {
			g := &grpStack[i]
			chx, chy, cex, cey := g.chOffX, g.chOffY, g.chExtCx, g.chExtCy
			if !g.sawCh {
				// chOff/chExt 缺省 = off/ext（此时换算为恒等）
				chx, chy, cex, cey = g.offX, g.offY, g.extCx, g.extCy
			}
			// 除零保护：chExt 为 0 时该轴不换算
			if cex != 0 {
				sd.X = g.offX + int64(math.Round(float64(sd.X-chx)*float64(g.extCx)/float64(cex)))
				sd.Cx = int64(math.Round(float64(sd.Cx) * float64(g.extCx) / float64(cex)))
			}
			if cey != 0 {
				sd.Y = g.offY + int64(math.Round(float64(sd.Y-chy)*float64(g.extCy)/float64(cey)))
				sd.Cy = int64(math.Round(float64(sd.Cy) * float64(g.extCy) / float64(cey)))
			}
		}
		if len(grpStack) > 0 {
			sd.GroupID = grpStack[len(grpStack)-1].gid
		}
		shapes = append(shapes, *sd)
	}

	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}

		switch t := tok.(type) {
		case xml.StartElement:
			local := t.Name.Local
			switch local {
			case "graphicFrame":
				// round32 SmartArt：graphicFrame（图表/diagram 容器）。SmartArt 的
				// dgm:relIds 在其内 —— 开帧记录几何与 relIds，结束时（EndElement）
				// 解析 diagrams 部件转为形状组。帧内其他事件（xfrm/off/ext）由
				// dgmFrame 上下文接管，不污染普通形状状态。
				finalizeShape()
				dgmFrame = &dgmFrameState{}
				curTbl = ""
				tblCells, tblRowH, tblColW = nil, nil, nil
				tblHasBlip, tblBlipImg = nil, nil
				tblRow, inTblTC = 0, 0
				tblFirstRow, tblFirstCol, tblBandRow, tblBandCol, tblLastRow, tblLastCol = false, false, false, false, false, false
				tblFills = tblStyleFills{}
				tblCellLH = 0
			case "dgm:relIds", "relIds":
				// namespace: dgm（dgm:relIds）。Local 相同（relIds）
				if dgmFrame != nil {
					for _, a := range t.Attr {
						if a.Name.Local == "dm" {
							dgmFrame.dmRID = a.Value
						}
					}
				}
			case "chart":
				// c:chart r:id → 原生图表（渲染为 SVG 图片）
				if dgmFrame != nil {
					if v := attrVal(t, "id"); v != "" {
						dgmFrame.chartRID = v
					}
				}
			case "grpSp":
				// 组合形状：压栈组上下文（off/ext/chOff/chExt 在随后的 grpSpPr/xfrm 中读到）
				finalizeShape()
				grpN++
				grpStack = append(grpStack, grpXfrm{gid: fmt.Sprintf("grp%d", grpN)})
			case "sp":
				finalizeShape()
				cur = &shapeDef{Kind: "text"}
				paras = nil
				inTxBody = false
				bodyVanchor = ""
				sawOff, sawExt = false, false
				curPhIdx = ""
				styleFill, styleLn, styleFont = "", "", ""
				styleFillIdx, styleLnIdx = -1, -1
				inStyle, inFillRef, inLnRef, inFontRef = false, false, false, false
				autofitScale, autofitLnRed = 0, 0
			case "pic":
				finalizeShape()
				cur = &shapeDef{Kind: "pic"}
				inPic = true
				paras = nil
				sawOff, sawExt = false, false
				curPhIdx = ""
			case "cxnSp":
				// 连接线按矩形处理（无文字）
				finalizeShape()
				cur = &shapeDef{Kind: "rect"}
			case "prstGeom":
				if cur != nil {
					cur.Geom = attrVal(t, "prst")
				}
			case "custGeom":
				// 自由曲线：把 a:pathLst 拼成 SVG 路径，避免整块当矩形画
				cpD.Reset()
				cpW, cpH = 0, 0
				cpOnPath = false
			case "path":
				if cur != nil {
					cpOnPath = true
					cpW = atoi64(attrVal(t, "w"))
					cpH = atoi64(attrVal(t, "h"))
				}
			case "moveTo", "lnTo", "cubicBezTo":
				if cpOnPath {
					switch t.Name.Local {
					case "moveTo":
						cpCmd = "M"
					case "lnTo":
						cpCmd = "L"
					default:
						cpCmd = "C"
					}
					cpLetterPending = true
				}
			case "close":
				if cpOnPath {
					cpD.WriteString("Z")
				}
			case "pt":
				if cpOnPath {
					if cpLetterPending {
						cpD.WriteString(cpCmd)
						cpLetterPending = false
					} else {
						cpD.WriteString(" ")
					}
					cpD.WriteString(attrVal(t, "x") + " " + attrVal(t, "y"))
				}
			case "ph":
				if cur != nil {
					cur.Ph = attrVal(t, "type")
					curPhIdx = attrVal(t, "idx")
					cur.PhIdx = curPhIdx
				}
			case "xfrm":
				// 形状/图片的几何容器
				if cur != nil {
					// 旋转（xfrm rot 单位 1/60000 度 → 存度数）
					if rv := attrVal(t, "rot"); rv != "" {
						if deg, e := strconv.ParseFloat(rv, 64); e == nil && deg != 0 {
							cur.Rotation = deg / 60000
						}
					}
				}
			case "off":
				if dgmFrame != nil {
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "x":
							dgmFrame.x = atoi64(a.Value)
						case "y":
							dgmFrame.y = atoi64(a.Value)
						}
					}
				} else if cur != nil {
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "x":
							cur.X = atoi64(a.Value)
						case "y":
							cur.Y = atoi64(a.Value)
						}
					}
					sawOff = true
				} else if n := len(grpStack); n > 0 {
					// 组自身 xfrm 的 off（组 xfrm 先于子形状出现）
					g := &grpStack[n-1]
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "x":
							g.offX = atoi64(a.Value)
						case "y":
							g.offY = atoi64(a.Value)
						}
					}
				}
			case "ext":
				if dgmFrame != nil {
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "cx":
							dgmFrame.cx = atoi64(a.Value)
						case "cy":
							dgmFrame.cy = atoi64(a.Value)
						}
					}
				} else if cur != nil && !inBlipFill {
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "cx":
							cur.Cx = atoi64(a.Value)
						case "cy":
							cur.Cy = atoi64(a.Value)
						}
					}
					sawExt = true
				} else if n := len(grpStack); n > 0 {
					g := &grpStack[n-1]
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "cx":
							g.extCx = atoi64(a.Value)
						case "cy":
							g.extCy = atoi64(a.Value)
						}
					}
				}
			case "chOff":
				// 组子空间偏移（仅出现在 grpSp 的 xfrm 里）
				if n := len(grpStack); n > 0 {
					g := &grpStack[n-1]
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "x":
							g.chOffX = atoi64(a.Value)
						case "y":
							g.chOffY = atoi64(a.Value)
						}
					}
					g.sawCh = true
				}
			case "chExt":
				if n := len(grpStack); n > 0 {
					g := &grpStack[n-1]
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "cx":
							g.chExtCx = atoi64(a.Value)
						case "cy":
							g.chExtCy = atoi64(a.Value)
						}
					}
					g.sawCh = true
				}
			case "tblPr":
				if dgmFrame != nil {
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "firstRow":
							tblFirstRow = a.Value == "1" || a.Value == "true"
						case "firstCol":
							tblFirstCol = a.Value == "1" || a.Value == "true"
						case "bandRow":
							tblBandRow = a.Value == "1" || a.Value == "true"
						case "bandCol":
							tblBandCol = a.Value == "1" || a.Value == "true"
						case "lastRow":
							tblLastRow = a.Value == "1" || a.Value == "true"
						case "lastCol":
							tblLastCol = a.Value == "1" || a.Value == "true"
						}
					}
				}
			case "tableStyleId":
				if dgmFrame != nil {
					id := strings.TrimSpace(readCharData(dec))
					if id != "" && ctx.files != nil {
						if tblStylesCache == nil {
							tblStylesCache = parseTableStyles(ctx.files, ctx.theme, ctx.clrMap)
						}
						if fl, ok := tblStylesCache[id]; ok {
							tblFills = fl
						}
					}
				}
			case "tbl":
				if dgmFrame != nil {
					curTbl = "tbl"
				}
			case "gridCol":
				if curTbl != "" {
					tblColW = append(tblColW, atoi64(attrVal(t, "w")))
				}
			case "tr":
				if curTbl != "" {
					tblCurH = atoi64(attrVal(t, "h"))
					tblRowH = append(tblRowH, tblCurH)
				}
			case "tc":
				if curTbl != "" {
					inTblTC++
					tblCurParas = nil
					tblCellLH = 0
					tblHasBlip = append(tblHasBlip, false)
					tblBlipImg = append(tblBlipImg, "")
				}
			case "txBody":
				inTxBody = true
				shapeDefault = runDef{}
				paras = nil
			case "oMathPara", "oMath":
				// 在段落内（或段落外）进公式：收片段原文，走 Word 的 ommlToLatex。
				// oMathPara 只进场不自收（其内 oMath 结束时发 run）。
				if inPara || !inTxBody {
					if !inMath {
						inMath = true
						mathFrag.Reset()
					}
					writeOMMLStart(&mathFrag, t)
				} else if inMath {
					writeOMMLStart(&mathFrag, t)
				}
			case "e", "num", "den", "deg", "beg", "end", "sub", "sup", "sub2", "sup2", "sSub", "sSup", "sSubSup", "sPre", "f", "rad", "nary", "acc", "bar", "d", "m", "func", "groupChr", "limLow", "limUpp", "eqArr", "box", "borderBox", "chr", "oMathParaPr", "mPr", "fName", "lim", "mr", "fPr", "radPr", "sSubPr", "sSupPr", "sSubSupPr", "sPrePr", "naryPr", "dPr", "accPr", "barPr", "groupChrPr", "borderBoxPr", "boxPr", "funcPr", "eqArrPr", "degHide", "sty", "scr", "litMir", "grow", "subHide", "supHide", "ctrlPr", "argPr", "begChr", "endChr", "sepChr", "jc", "i":
				if inMath && local != "t" {
					writeOMMLStart(&mathFrag, t)
				}
			case "p":
				pPrMarL = 0
				if inTxBody {
					finalizePara()
					curPara = &paraDef{}
					paraHasRun = false
					inPara = true
				}
			case "pPr":
				inPPr = true
				if cur != nil {
					if mv := atoi64(attrVal(t, "marL")); mv > 0 {
						pPrMarL = mv
					}
				}
				if inPara && curPara != nil {
					for _, a := range t.Attr {
						if a.Name.Local == "algn" {
							curPara.Align = mapAlign(a.Value)
						}
					}
					// 左缩进：marL 优先；只有 lvl 时按母版 bodyStyle 的
					// 457200*lvl（lvl3 = 914400）占位（第 44 页标题缩进）
					if pPrMarL > 0 {
						curPara.MarL = pPrMarL
					} else if lv := atoi64(attrVal(t, "lvl")); lv > 0 {
						curPara.MarL = 457200 * lv
					}
					if iv := attrVal(t, "indent"); iv != "" {
						curPara.Indent = atoi64(iv)
						curPara.HasIndent = true
					}
					// 母版 bodyStyle lvl1 继承（仅正文占位符：段落没写 marL 时补）
					if curPara.MarL == 0 && cur != nil && (cur.Ph == "body" || curPhIdx != "") {
						curPara.MasterMarL = ctx.masterMarL
						curPara.MasterIndent = ctx.masterIndent
						curPara.HasMasterIndent = ctx.masterHasIndent
					}
				}
			case "bodyPr":
				for _, a := range t.Attr {
					switch a.Name.Local {
					case "anchor":
						bodyVanchor = mapVanchor(a.Value)
					case "lIns":
						// 左内边距（SmartArt/文本框都把文字让开左侧图示）
						if cur != nil {
							cur.PadL = atoi64(a.Value)
						}
					}
				}
			case "lvl1pPr":
				if inTxBody {
					inLstLvl1 = true
				}
			case "defRPr":
				if inTxBody && inLstLvl1 {
					inShapeDefRPr = true
					shapeDefault = runDef{}
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "sz":
							shapeDefault.SizePt = atoi(a.Value) / 100
						case "b":
							shapeDefault.Bold = a.Value == "1" || a.Value == "true"
						case "i":
							shapeDefault.Italic = a.Value == "1" || a.Value == "true"
						}
					}
				}
			case "r":
				if inMath {
					writeOMMLStart(&mathFrag, t)
				} else if inPara {
					inRun = true
					curRun = &runDef{}
				}
			case "fld":
				if inPara {
					inFld = true
					curRun = &runDef{}
				}
			case "br":
				if inPara && curPara != nil {
					curPara.Runs = append(curPara.Runs, runDef{Text: "\n"})
					paraHasRun = true
				}
			case "rPr":
				if inMath {
					writeOMMLStart(&mathFrag, t)
				} else if (inRun || inFld) && curRun != nil {
					for _, a := range t.Attr {
						switch a.Name.Local {
						case "sz":
							curRun.SizePt = atoi(a.Value) / 100
						case "b":
							curRun.Bold = a.Value == "1" || a.Value == "true"
						case "i":
							curRun.Italic = a.Value == "1" || a.Value == "true"
						case "u":
							curRun.Underline = a.Value != "none" && a.Value != ""
						// round73：删除线 + 字符间距（选定文字格式往返）
						case "strike":
							curRun.Strike = a.Value == "sngStrike" || a.Value == "1" || a.Value == "true"
						case "spc":
							if n := atoi(a.Value); n != 0 {
								curRun.Spc = n
							}
						}
					}
				}
			case "latin":
				if (inRun || inFld) && curRun != nil {
					curRun.Font = attrVal(t, "typeface")
				} else if inShapeDefRPr {
					shapeDefault.Font = attrVal(t, "typeface")
				}
			case "endParaRPr":
				inEndPr = true
			case "solidFill":
				// 归属在颜色子元素处判定
				switch {
				case inEndPr:
					fillCtx = ""
				case inBgPr:
					fillCtx = "bg"
				case inRun || inFld:
					fillCtx = "run"
				case inShapeDefRPr:
					fillCtx = "defrpr"
				case inLn:
					fillCtx = "ln"
				case inSpPr:
					fillCtx = "shape"
				case inTxBody:
					// txBody 内但不在 run 里（lstStyle/lvlNpPr 的 defRPr）= 文字
					// 默认色，不是形状填充（否则幻灯片编号变黑块）
					fillCtx = "defrpr"
				default:
					fillCtx = "shape"
				}
			case "gradFill":
				switch {
				case inBgPr:
					fillCtx = "bg"
				case inRun || inFld:
					fillCtx = "run"
				case inLn:
					fillCtx = "ln"
				default:
					fillCtx = "shape"
				}
				gsColors = nil
			case "gs":
				// 渐变停止点：颜色按 fillCtx 归属（取首停即可，但末停会覆盖；
				// 只在还没有值时赋值 → 由 setColor 调用方保证）
				if fillCtx == "shape" && cur != nil {
					inGs = true
				}
			case "transition":
				inTransition = true
			case "fade", "push", "wipe", "cover", "cut", "zoom", "morph":
				// p:transition 的子元素名即切换类型（morph 视为 fade）
				if inTransition && slide.Transition == "" {
					slide.Transition = local
				}
			case "lnSpc":
				if inPara && inPPr {
					inLnSpc = true
				}
			case "spcBef":
				if inPara && inPPr {
					inSpcBef = true
					if curPara != nil {
						curPara.HasSpaceBefore = true
					}
				}
			case "spcPct":
				if inPara && inPPr && inSpcBef && curPara != nil {
					if v := atoi64(attrVal(t, "val")); v > 0 {
						curPara.SpaceBeforePct = float64(v) / 100000
						curPara.HasSpaceBefore = true
					}
				} else if inPara && inPPr && inLnSpc {
					if v := atoi64(attrVal(t, "val")); v > 0 {
						if curTbl != "" && inTblTC > 0 {
							tblCellLH = float64(v) / 100000
						} else if cur != nil {
							cur.LineHeight = float64(v) / 100000
							if curPara != nil {
								curPara.LineHeight = float64(v) / 100000
							}
						}
					}
				}
			case "spcPts":
				if inPara && inPPr && inSpcBef && curPara != nil {
					if v := atoi64(attrVal(t, "val")); v > 0 {
						curPara.SpaceBeforePt = float64(v) / 100
						curPara.HasSpaceBefore = true
					}
				}
			case "buFont":
				if inPara {
					paraBuFont = attrVal(t, "typeface")
				}
			case "buChar":
				if inPara && cur != nil && !cur.Numbered {
					cur.Bullet = true
					paraBuChar = resolveBulletChar(attrVal(t, "char"), paraBuFont)
					if curPara != nil {
						curPara.Bullet = true
						curPara.BulletChar = paraBuChar
					}
					// marL=285750*(lvl+1) → 推断缩进层级
					if cur.Indent == 0 && pPrMarL >= 2*285750 {
						cur.Indent = int(pPrMarL/285750) - 1
					}
				}
			case "style":
				// p:style（在 spPr 后）—— fillRef/lnRef/fontRef 引用
				inStyle = true
			case "fillRef":
				inFillRef = inStyle
				if inStyle {
					if v, e := strconv.Atoi(attrVal(t, "idx")); e == nil {
						styleFillIdx = v
					}
				}
			case "lnRef":
				inLnRef = inStyle
				if inStyle {
					if v, e := strconv.Atoi(attrVal(t, "idx")); e == nil {
						styleLnIdx = v
					}
				}
			case "fontRef":
				inFontRef = inStyle
			case "normAutofit":
				if v, e := strconv.Atoi(attrVal(t, "fontScale")); e == nil && v > 0 && v < 100000 {
					autofitScale = float64(v) / 100000
				}
				if v, e := strconv.Atoi(attrVal(t, "lnSpcReduction")); e == nil && v > 0 && v < 100000 {
					autofitLnRed = float64(v) / 100000
				}
			case "buNone":
				// round58：段落显式无符号（优先于样式继承）
				if inPara {
					paraBuNone = true
					if curPara != nil {
						curPara.Bullet = false
					}
				}
			case "buClr":
				// round58：段落级符号颜色（pPr > buClr > 颜色）
				if inPara {
					buClrDepth = 1
				}
			case "buAutoNum":
				if inPara {
					if curPara != nil {
						curPara.Numbered = true
						curPara.Bullet = false
					}
					paraBuNone = true // 编号不走圆点继承
				}
				if inPara && cur != nil && !cur.Bullet {
					cur.Numbered = true
					if cur.Indent == 0 && pPrMarL >= 2*285750 {
						cur.Indent = int(pPrMarL/285750) - 1
					}
				}
			case "outerShdw":
				if cur != nil && inSpPr && !inRun && !inFld && !inEndPr {
					cur.Shadow = true
				}
			case "noFill":
				// 形状显式无填充 / 显式无描边（a:ln 里的是描边）
				if cur != nil && inSpPr && !inRun && !inFld && !inEndPr {
					if inLn {
						cur.LineNone = true
					} else {
						cur.FillNone = true
					}
				}
			case "glow":
				if cur != nil && inSpPr && !inRun && !inFld && !inEndPr {
					cur.Glow = true
					inGlow = true
				}
			case "hlinkClick":
				// 超链接：r:id → slide rels 的 Target（外部 URL）
				if cur != nil && cur.Link == "" && rels != nil {
					if rid := attrVal(t, "id"); rid != "" {
						if target, ok := rels[rid]; ok {
							cur.Link = target
						}
					}
				}
			case "srgbClr", "sysClr", "schemeClr", "prstClr":
				// round58：p:style 引用色捕获（fillRef/lnRef/fontRef 的子颜色）
				if inFillRef || inLnRef || inFontRef {
					if c := readColorElement(dec, t, ctx.theme, ctx.clrMap); c != "" {
						switch {
						case inFillRef:
							if styleFill == "" {
								styleFill = c
							}
						case inLnRef:
							if styleLn == "" {
								styleLn = c
							}
						case inFontRef:
							if styleFont == "" {
								styleFont = c
							}
						}
					}
					continue
				}
				// round58：buClr 内的颜色是项目符号色（优先捕获）
				if buClrDepth > 0 {
					if c := readColorElement(dec, t, ctx.theme, ctx.clrMap); c != "" {
						paraBuClr = c
					}
					continue
				}
				// 段落 pPr 里的颜色不存在；此处按 fillCtx 分派
				switch {
				case inEndPr:
					// endParaRPr 的颜色忽略
				case inBgPr || inBgElem:
					hex := readColorElement(dec, t, ctx.theme, ctx.clrMap)
					if hex != "" && slide.Bg == "" {
						slide.Bg = hex
					}
				default:
					hex, alpha := readColorElementA(dec, t, ctx.theme, ctx.clrMap)
					if hex != "" {
						switch fillCtx {
						case "run":
							if curRun != nil && curRun.Color == "" {
								curRun.Color = hex
							}
						case "defrpr":
							if shapeDefault.Color == "" {
								shapeDefault.Color = hex
							}
						case "bg":
							if slide.Bg == "" {
								slide.Bg = hex
							}
						case "shape":
							if cur != nil && cur.Fill == "" {
								if alpha == 0 {
									// a:alpha=0 是"完全透明"（版式六边形装饰），不能当白色实填
									cur.FillNone = true
								} else {
									cur.Fill = hex
									if alpha < 100 {
										cur.FillAlpha = alpha
									}
								}
							}
						case "ln":
							if cur != nil && cur.LineColor == "" {
								cur.LineColor = hex
								if alpha < 100 {
									cur.LineAlpha = alpha
								}
							}
						}
						// 渐变停止色（形状渐变取前两个，hashless）
						if inGs && fillCtx == "shape" && cur != nil && len(gsColors) < 2 {
							gsColors = append(gsColors, strings.TrimPrefix(hex, "#"))
							gsAlphas = append(gsAlphas, alpha)
						}
						// 发光色
						if inGlow && cur != nil && cur.GlowColor == "" {
							cur.GlowColor = hex
						}
					}
				}
			case "t":
				if inMath {
					text := readCharData(dec)
					mathFrag.WriteString("<m:t>" + escapeXMLText(text) + "</m:t>")
				} else if (inRun || inFld) && curRun != nil {
					text := readCharData(dec)
					text = strings.ReplaceAll(text, "\uf02d", "-")
					curRun.Text += text
					if strings.TrimSpace(text) != "" {
						paraHasRun = true
					}
				}
			case "blipFill":
				if inPic {
					inBlipFill = true
				}
				if inBgPr || inBgElem {
					inBgBlipFill = true
				}
			case "blip":
				if curTbl != "" && inTblTC > 0 {
					for _, a := range t.Attr {
						if a.Name.Local == "embed" && len(tblHasBlip) > 0 {
							if target, ok := rels[a.Value]; ok {
								if img, ok2 := loadMedia(files, name, target); ok2 {
									tblHasBlip[len(tblHasBlip)-1] = true
									tblBlipImg[len(tblBlipImg)-1] = img
								}
							}
						}
					}
				} else if inBlipFill {
					for _, a := range t.Attr {
						if a.Name.Local == "embed" {
							curBlipRID = a.Value
						}
					}
				} else if inBgBlipFill && bgBlipRID == "" {
					bgBlipRID = attrVal(t, "embed")
				}
			case "bg":
				inBgElem = true
			case "bgPr":
				inBgPr = true
			case "spPr":
				if cur != nil || inPic {
					inSpPr = true
					// pic 的 spPr 紧跟 blipFill 关闭后才到；但 blipFill 的
					// EndElement 若被 extLst 等嵌套元素干扰会漏复位，
					// 这里在 spPr 开始时强制复位，避免 a:ext 被吞（第43页现象）
					if inPic {
						inBlipFill = false
					}
				}
			case "ln":
				inLn = true
				if cur != nil {
					if wv := atoi(attrVal(t, "w")); wv > 0 {
						cur.LineWpt = wv / 12700
					}
				}
			}
		case xml.EndElement:
			local := t.Name.Local
			switch local {
			case "path":
				if cpOnPath && cur != nil && cpD.Len() > 0 && cur.Path == "" {
					cur.Path = cpD.String()
					cur.PathW, cur.PathH = cpW, cpH
					if cur.Geom == "" {
						cur.Geom = "custom"
					}
				}
				cpOnPath = false
			case "sp", "cxnSp":
				if cur != nil && cur.Kind != "pic" {
					// 占位符无自有 xfrm 时从版式/母版继承几何。
					// round29：无 type 只有 idx 的占位符（<p:ph idx="1"/>，
					// 标题和内容版式的正文格）也是占位符 —— 旧条件
					// cur.Ph != "" 把它们排除 → 正文几何丢失（y=0 h=0）。
					if (cur.Ph != "" || curPhIdx != "") && !(sawOff && sawExt) {
						if xf, ok := lookupPhXfrm(layoutPh, masterPh, cur.Ph, curPhIdx); ok {
							cur.X, cur.Y, cur.Cx, cur.Cy = xf[0], xf[1], xf[2], xf[3]
						}
					}
					if cur.Vanchor == "" {
						cur.Vanchor = bodyVanchor
					}
					// round29：slide 自身 bodyPr 无 anchor 时从版式/母版
					// 占位符继承（ctrTitle 的 layout anchor="b" 等）
					if cur.Vanchor == "" && (cur.Ph != "" || curPhIdx != "") {
						if va, ok := lookupPhVanchor(layoutVanc, masterVanc, cur.Ph, curPhIdx); ok {
							cur.Vanchor = va
						}
					}
					// round58：OOXML bodyPr anchor 缺省 = t（顶部）。
					// 之前留空 → 前端垂直居中 → 正文整块下坠到页面中部（VLM 对比）
					if cur.Vanchor == "" {
						cur.Vanchor = "t"
					}
					finalizeShape()
					finishChild(cur)
					cur = nil
					inTxBody = false
					bodyVanchor = ""
				}
			case "graphicFrame":
				// 原生图表：优先渲染为 SVG 图片（否则整块丢失）
				if dgmFrame != nil && dgmFrame.chartRID != "" && dgmFrame.cx > 0 {
					if target, ok := rels[dgmFrame.chartRID]; ok {
						p := resolvePkgPath(name, target)
						if f, ok := files[p]; ok {
							if rc, err := f.Open(); err == nil {
								raw, _ := io.ReadAll(rc)
								rc.Close()
								accents := make([]string, 0, 6)
								for _, slot := range []string{"accent1", "accent2", "accent3", "accent4", "accent5", "accent6"} {
									if v, ok2 := theme[slot]; ok2 && v != "" {
										accents = append(accents, "#"+strings.TrimPrefix(v, "#"))
									}
								}
								if svg, ok := ooxmlchart.RenderSized(raw, accents, dgmFrame.cx, dgmFrame.cy); ok {
									shapes = append(shapes, shapeDef{
										Kind: "pic",
										Img:  "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte(svg)),
										X:    dgmFrame.x, Y: dgmFrame.y, Cx: dgmFrame.cx, Cy: dgmFrame.cy,
									})
								}
							}
						}
					}
				}
				// round32 SmartArt：帧关闭 → 解析 diagrams（优先微软预渲染
				// drawing*.xml 的最终几何），转为 slide 系形状追加。
				// slide5/6/7/15 的时间轴/流程图此前整块丢失（round29 已知差距）。
				if dgmFrame != nil && curTbl != "" && len(tblCells) > 0 {
					for _, c := range tblCells {
						c.X += dgmFrame.x
						c.Y += dgmFrame.y
						dup := false
						for _, o := range shapes {
							if o.Cx <= 0 || o.Cy <= 0 || c.Cx <= 0 || c.Cy <= 0 {
								continue
							}
							ix1 := max64(o.X, c.X)
							iy1 := max64(o.Y, c.Y)
							ix2 := min64(o.X+o.Cx, c.X+c.Cx)
							iy2 := min64(o.Y+o.Cy, c.Y+c.Cy)
							if ix2 <= ix1 || iy2 <= iy1 {
								continue
							}
							inter := (ix2 - ix1) * (iy2 - iy1)
							// 只对图片单元格去重（表格被 OLE/EMF 图片回退时防重复）。
							// 文字单元格即使整片压在正文占位符上也要保留（第 47 页整表丢失）
							if c.Kind == "pic" && float64(inter) > 0.6*float64(c.Cx*c.Cy) {
								dup = true
								break
							}
						}
						if !dup {
							shapes = append(shapes, c)
						}
					}
					curTbl = ""
					tblCells = nil
				}
				if dgmFrame != nil && dgmFrame.dmRID != "" && dgmFrame.cx > 0 {
					relIDs := map[string]string{"dm": dgmFrame.dmRID}
					if sa := parseSmartArt(relIDs, rels, files, theme, name, dgmFrame.x, dgmFrame.y, dgmFrame.cx, dgmFrame.cy); len(sa) > 0 {
						shapes = append(shapes, sa...)
					}
				}
				dgmFrame = nil
			case "grpSp":
				// 组结束：出栈（子形状已在追加时换算/打 ID）
				finalizeShape()
				if n := len(grpStack); n > 0 {
					grpStack = grpStack[:n-1]
				}
			case "blipFill":
				// blipFill 结束后（如 pic 的 spPr）出现的 a:ext 属于形状尺寸，
				// 不能再被 !inBlipFill 守卫误吞（否则图片宽高恒为 0 且污染组 xfrm）
				inBlipFill = false
			case "pic":
				if cur != nil {
					// oleObj/Fallback 里的 pic：几何只在外层 graphicFrame（dgmFrame），
					// 自身 spPr 无 off/ext 时回退到帧几何（第43页 MathType 公式图）
					if cur.Kind == "pic" && dgmFrame != nil && dgmFrame.cx > 0 {
						if cur.Cx == 0 {
							cur.X, cur.Y, cur.Cx, cur.Cy = dgmFrame.x, dgmFrame.y, dgmFrame.cx, dgmFrame.cy
						}
					}
					// 解析图片字节
					if curBlipRID != "" && rels != nil {
						if target, ok := rels[curBlipRID]; ok {
							if img, ok := loadMedia(files, name, target); ok {
								cur.Img = img
							}
						}
					}
					finalizeShape()
					finishChild(cur)
					cur = nil
					inPic = false
					inBlipFill = false
					curBlipRID = ""
				}
			case "oMathPara", "e", "num", "den", "deg", "beg", "end", "sub", "sup", "sub2", "sup2", "sSub", "sSup", "sSubSup", "sPre", "f", "rad", "nary", "acc", "bar", "d", "m", "func", "groupChr", "limLow", "limUpp", "eqArr", "box", "borderBox", "chr", "oMathParaPr", "mPr", "fName", "lim", "mr", "fPr", "radPr", "sSubPr", "sSupPr", "sSubSupPr", "sPrePr", "naryPr", "dPr", "accPr", "barPr", "groupChrPr", "borderBoxPr", "boxPr", "funcPr", "eqArrPr", "degHide", "sty", "scr", "grow", "subHide", "supHide", "ctrlPr", "argPr", "begChr", "endChr", "sepChr", "jc":
				if inMath {
					writeOMMLEnd(&mathFrag, t)
				}
			case "oMath":
				if inMath {
					writeOMMLEnd(&mathFrag, t)
					frag := mathFrag.String()
					// oMathPara 包裹：只取内层 oMath（外层未闭合会让成树失败）
					if i := strings.Index(frag, "<m:oMath>"); i > 0 {
						frag = frag[i:]
					}
					latex := ommlToLatex(frag)
					mathFrag.Reset()
					inMath = false
					if latex != "" && curPara != nil {
						// 公式对象内混入的中文说明切成普通 run（否则 KaTeX 报错吞字）
						for _, seg := range splitCJKText(latex) {
							if seg[1].(string) == "" {
								continue
							} else if seg[0].(bool) {
								curPara.Runs = append(curPara.Runs, runDef{Text: seg[1].(string)})
							} else {
								curPara.Runs = append(curPara.Runs, runDef{Math: seg[1].(string)})
							}
						}
						paraHasRun = true
					} else if frag != "" && curPara != nil {
						curPara.Runs = append(curPara.Runs, runDef{Text: "\u00a0"})
					}
				}
			case "p":
				if inMath {
					inMath = false
					mathFrag.Reset()
				}
				if inPara {
					finalizePara()
					inPara = false
				}
				buClrDepth = 0
			case "r":
				if inMath {
					writeOMMLEnd(&mathFrag, t)
				} else if inRun {
					if curPara != nil && curRun != nil {
						curPara.Runs = append(curPara.Runs, *curRun)
						if strings.TrimSpace(curRun.Text) != "" {
							paraHasRun = true
						}
					}
					curRun = nil
					inRun = false
				}
			case "fld":
				if inFld {
					if curPara != nil && curRun != nil {
						curPara.Runs = append(curPara.Runs, *curRun)
						paraHasRun = true
					}
					curRun = nil
					inFld = false
				}
			case "txBody":
				finalizePara()
				if curTbl != "" && inTblTC > 0 {
					tblCurParas = append(tblCurParas, paras...)
					paras = nil
				}
				inTxBody = false
				inLstLvl1 = false
				inShapeDefRPr = false
			case "tc":
				if curTbl != "" && inTblTC > 0 {
					inTblTC--
					col := len(tblHasBlip) - 1
					if col < 0 {
						col = 0
					}
					if len(tblColW) == 0 {
						tblColW = []int64{0}
					}
					// x from preceding cols in this row: recompute via stored per-cell index
					// (col index within row = cells so far - row*cols)
					ci := col % len(tblColW)
					var cx int64
					for k := 0; k < ci; k++ {
						cx += tblColW[k]
					}
					cw := tblColW[ci]
					var cy int64
					for k := 0; k < tblRow && k < len(tblRowH); k++ {
						cy += tblRowH[k]
					}
					ch := tblCurH
					if tblRow < len(tblRowH) {
						ch = tblRowH[tblRow]
					}
					var txt strings.Builder
					for pi, pa := range tblCurParas {
						if pi > 0 {
							txt.WriteString("\n")
						}
						for _, rn := range pa.Runs {
							txt.WriteString(rn.Text)
						}
					}
					cell := shapeDef{Kind: "text", X: cx, Y: cy, Cx: cw, Cy: ch, Text: txt.String(), Paras: tblCurParas, Vanchor: "t"}
					// 行距：单元格段落的 spcPct（第 44 页表每段 150%）
					if tblCellLH > 0 {
						cell.LineHeight = tblCellLH
					}
					// 填充：表格样式区域色优先，缺项回退旧硬编码。
					// 优先级：firstRow/firstCol（tblPr 开关）> lastRow/lastCol
					// > band1H/band1V（bandRow/bandCol 开关，奇偶行）> wholeTbl。
					// 全空样式（无 tableStyles.xml 或无此 styleId）走旧逻辑。
					// 填充规则（对照 LO 实测，第 44/47 页同一样式两格不同）：
					// - wholeTbl 只给边框样式参考色，不作整表填充；
					// - firstRow 填充 + 白字只盖 tblRow==0；
					// - firstCol 填充只盖 ci==0 且不与 firstRow 叠（表头已盖）；
					// - band1H 只盖偶数数据行（tblRow>=1 且 %2==1，即 LO 的第 2 行）；
					// - band1V 同理只盖 ci>=1 且 %2==1。
					// 无 tableStyleId / 无样式时回退旧硬编码。
					nc := len(tblColW)
					if nc == 0 {
						nc = 1
					}
					hasStyle := tblFills.firstRow != "" || tblFills.firstCol != "" || tblFills.lastRow != "" || tblFills.lastCol != "" || tblFills.band1H != "" || tblFills.band1V != "" || tblFills.whole != ""
					fill := ""
					isHdr := tblFirstRow && tblRow == 0
					isFirstCol := tblFirstCol && ci == 0 && !isHdr
					isLastRow := tblLastRow && len(tblRowH) > 0 && tblRow == len(tblRowH)-1
					isLastCol := tblLastCol && ci == nc-1
					isBandH := tblBandRow && tblRow >= 1 && tblRow%2 == 1 && !isHdr
					isBandV := tblBandCol && ci >= 1 && ci%2 == 1 && !isHdr && !isFirstCol
					switch {
					case isHdr && tblFills.firstRow != "":
						fill = tblFills.firstRow
					case isFirstCol && tblFills.firstCol != "":
						fill = tblFills.firstCol
					case isLastRow && tblFills.lastRow != "":
						fill = tblFills.lastRow
					case isLastCol && tblFills.lastCol != "":
						fill = tblFills.lastCol
					case isBandH && tblFills.band1H != "":
						fill = tblFills.band1H
					case isBandV && tblFills.band1V != "":
						fill = tblFills.band1V
					}
					if hasStyle {
						if fill != "" {
							cell.Fill = fill
						} else if tblFills.whole != "" {
							// wholeTbl 浅色打底（LO 第 47 页整表 #EEF4E7）
							cell.Fill = tblFills.whole
						} else {
							cell.Fill = "#FFFFFF"
						}
					} else if tblRow == 0 {
						cell.Fill = "#EEF4E7"
					} else {
						cell.Fill = "#FFFFFF"
					}
					// 表头/firstCol 白字：给 run 补 tcTxStyle 色（仅在有填充时）
					if fill != "" {
						tx := ""
						if isHdr && tblFills.firstRowTx != "" {
							tx = tblFills.firstRowTx
						} else if isFirstCol && tblFills.firstColTx != "" {
							tx = tblFills.firstColTx
						}
						if tx != "" {
							for pi := range cell.Paras {
								for ri := range cell.Paras[pi].Runs {
									if cell.Paras[pi].Runs[ri].Color == "" {
										cell.Paras[pi].Runs[ri].Color = tx
									}
								}
							}
							if cell.Color == "" {
								cell.Color = tx
							}
						}
					}
					cell.LineColor = "#B7C9A8"
					cell.LineWpt = 1
					if col < len(tblHasBlip) && tblHasBlip[col] && tblBlipImg[col] != "" {
						cell.Kind = "pic"
						cell.Img = tblBlipImg[col]
						cell.Text = ""
						cell.Paras = nil
					}
					if len(cell.Paras) > 0 {
						for _, pa := range cell.Paras {
							for _, rn := range pa.Runs {
								if strings.TrimSpace(rn.Text) != "" {
									if cell.Color == "" {
										cell.Color = rn.Color
									}
									if cell.SizePt == 0 {
										cell.SizePt = rn.SizePt
									}
									if !cell.Bold {
										cell.Bold = rn.Bold
									}
									break
								}
							}
							if pa.Align != "" {
								cell.Align = pa.Align
								break
							}
						}
					}
					tblCells = append(tblCells, cell)
				}
			case "tr":
				if curTbl != "" {
					tblRow++
				}
			case "tbl":
				// frame geometry applied at graphicFrame end
			case "lvl1pPr":
				inLstLvl1 = false
			case "defRPr":
				inShapeDefRPr = false
			case "endParaRPr":
				inEndPr = false
			case "solidFill":
				fillCtx = ""
			case "gradFill":
				// 渐变结束：前两个停止色 → Gradient（hashless "C1,C2"）
				if fillCtx == "shape" && cur != nil && cur.Gradient == "" && len(gsColors) == 2 {
					cur.Gradient = gsColors[0] + "," + gsColors[1]
					// 渐变下的首停 FillAlpha 不能再当纯色不透明度用
					cur.FillAlpha = 0
					if len(gsAlphas) == 2 && (gsAlphas[0] < 100 || gsAlphas[1] < 100) {
						cur.GradAlpha = fmt.Sprintf("%d,%d", gsAlphas[0], gsAlphas[1])
					}
				}
				gsColors = nil
				gsAlphas = nil
				fillCtx = ""
			case "bg":
				// 背景图：p:bg/bgPr/blipFill/blip@r:embed → 解析图片为 data URL
				if slide.Bg == "" && bgBlipRID != "" && rels != nil {
					if target, ok := rels[bgBlipRID]; ok {
						if img, ok := loadMedia(files, name, target); ok {
							slide.Bg = `url("` + img + `")`
						}
					}
				}
				inBgElem = false
				bgBlipRID = ""
				inBgBlipFill = false
			case "bgPr":
				inBgPr = false
			case "spPr":
				inSpPr = false
			case "ln":
				inLn = false
			case "fillRef":
				// 不重置就会把后面的 fontRef 颜色当成 fillRef（封面标题变绿）
				inFillRef = false
			case "lnRef":
				inLnRef = false
			case "fontRef":
				inFontRef = false
			case "style":
				inStyle = false
			case "transition":
				inTransition = false
			case "pPr":
				inPPr = false
				pPrMarL = 0
			case "lnSpc":
				inLnSpc = false
			case "spcBef":
				inSpcBef = false
			case "gs":
				inGs = false
			case "glow":
				inGlow = false
			}
		}
	}
	finalizeShape()

	// 推断标题与 bullets：取最大的文本形状作为标题，其余作为要点
	var texts []string
	for _, s := range shapes {
		if s.Kind == "text" && strings.TrimSpace(s.Text) != "" {
			texts = append(texts, s.Text)
		}
	}
	if len(texts) > 0 {
		slide.Title = texts[0]
		slide.Bullets = texts[1:]
	}

	slide.Shapes = shapes
	return slide
}

// loadMedia 根据 rels 的 Target 解析图片字节，返回 data URL
func loadMedia(files map[string]*zip.File, slideName, target string) (string, bool) {
	// target 形如 "../media/image1.png"，相对幻灯片所在目录解析。
	// 必须把基目录与 target 拼成完整包路径再逐层消化 ".."，
	// 否则 "ppt/slides" + "../media/image1.png" 只会得到 "media/image1.png"，
	// 而 zip 里的真实路径是 "ppt/media/image1.png"（图片永远加载不出的根因）。
	dir := "ppt/slides"
	if i := strings.LastIndex(slideName, "/"); i >= 0 {
		dir = slideName[:i]
	}
	if strings.HasPrefix(target, "/") {
		// 包内绝对路径
		mediaPath := strings.TrimPrefix(target, "/")
		f, ok := files[mediaPath]
		if !ok {
			return "", false
		}
		return readMediaData(files, f, mediaPath)
	}
	baseParts := strings.Split(dir, "/")
	parts := strings.Split(target, "/")
	stack := make([]string, 0, len(baseParts)+len(parts))
	for _, p := range append(append([]string{}, baseParts...), parts...) {
		switch p {
		case "", ".":
			// skip
		case "..":
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
		default:
			stack = append(stack, p)
		}
	}
	if len(stack) == 0 {
		return "", false
	}
	mediaPath := strings.Join(stack, "/")
	f, ok := files[mediaPath]
	if !ok {
		return "", false
	}
	return readMediaData(files, f, mediaPath)
}

// readMediaData 读取 zip 内媒体字节并编码为 data URL
func readMediaData(files map[string]*zip.File, f *zip.File, mediaPath string) (string, bool) {
	rc, err := f.Open()
	if err != nil {
		return "", false
	}
	defer rc.Close()
	raw, err := io.ReadAll(rc)
	if err != nil {
		return "", false
	}
	// EMF/WMF 浏览器不能显示：EMF 转占位 SVG（文字标签按原坐标），WMF 直接跳过由前端隐藏
	if strings.HasSuffix(strings.ToLower(mediaPath), ".emf") {
		if svg, ok := emfPlaceholderSVG(raw); ok {
			return "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte(svg)), true
		}
		return "", false
	}
	if strings.HasSuffix(strings.ToLower(mediaPath), ".wmf") {
		if svg, ok := wmfPlaceholderSVG(raw); ok {
			return "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte(svg)), true
		}
		return "", false
	}
	mime := mimeOf(mediaPath)
	enc := base64.StdEncoding.EncodeToString(raw)
	return "data:" + mime + ";base64," + enc, true
}

func mimeOf(path string) string {
	lower := strings.ToLower(path)
	switch {
	case strings.HasSuffix(lower, ".png"):
		return "image/png"
	case strings.HasSuffix(lower, ".jpg"), strings.HasSuffix(lower, ".jpeg"):
		return "image/jpeg"
	case strings.HasSuffix(lower, ".gif"):
		return "image/gif"
	case strings.HasSuffix(lower, ".bmp"):
		return "image/bmp"
	case strings.HasSuffix(lower, ".svg"):
		return "image/svg+xml"
	case strings.HasSuffix(lower, ".webp"):
		return "image/webp"
	case strings.HasSuffix(lower, ".emf"):
		return "image/x-emf"
	case strings.HasSuffix(lower, ".wmf"):
		return "image/x-wmf"
	default:
		return "application/octet-stream"
	}
}

func mapAlign(a string) string {
	switch a {
	case "ctr":
		return "c"
	case "r":
		return "r"
	case "just", "dist":
		return "l"
	default:
		return "l"
	}
}

func mapVanchor(a string) string {
	switch a {
	case "t":
		return "t"
	case "b":
		return "b"
	default:
		return "ctr"
	}
}

func atoi(s string) int {
	n := 0
	for _, r := range s {
		if r < '0' || r > '9' {
			break
		}
		n = n*10 + int(r-'0')
	}
	return n
}

func atoi64(s string) int64 {
	// 带符号版：indent 可为负（悬挂缩进），atoi64 只认数字会把 -274320 读成 0
	neg := false
	if strings.HasPrefix(s, "-") {
		neg = true
		s = s[1:]
	}
	n := int64(0)
	for _, r := range s {
		if r < '0' || r > '9' {
			break
		}
		n = n*10 + int64(r-'0')
	}
	if neg {
		return -n
	}
	return n
}

// atoi64signed 与 atoi64 相同（保留名义以便调用处自证带符号语义）
func atoi64signed(s string) int64 { return atoi64(s) }

func atoi64old(s string) int64 {
	n := int64(0)
	for _, r := range s {
		if r < '0' || r > '9' {
			break
		}
		n = n*10 + int64(r-'0')
	}
	return n
}

func readCharData(dec *xml.Decoder) string {
	var sb strings.Builder
	for {
		tok, err := dec.Token()
		if err != nil {
			return sb.String()
		}
		switch t := tok.(type) {
		case xml.CharData:
			sb.Write(t)
		case xml.EndElement:
			return sb.String()
		}
	}
}

// extractSlideNum 从 "ppt/slides/slide1.xml" 提取 1
func extractSlideNum(name string) int {
	s := name
	s = strings.TrimPrefix(s, "ppt/slides/slide")
	s = strings.TrimSuffix(s, ".xml")
	n := 0
	for _, r := range s {
		if r < '0' || r > '9' {
			break
		}
		n = n*10 + int(r-'0')
	}
	return n
}

// parseCoreProps 解析 docProps/core.xml 提取元数据（与 docx 共用逻辑）
func parseCoreProps(r io.Reader, meta *core.Meta) {
	dec := xml.NewDecoder(r)
	dec.Strict = false
	depth := 0
	for {
		tok, err := dec.Token()
		if err != nil {
			return
		}
		switch t := tok.(type) {
		case xml.StartElement:
			depth++
			if depth == 2 {
				text := readCharData(dec)
				depth--
				switch t.Name.Local {
				case "title":
					meta.Title = strings.TrimSpace(text)
				case "creator":
					meta.Author = strings.TrimSpace(text)
				case "subject":
					meta.Subject = strings.TrimSpace(text)
				case "description":
					meta.Description = strings.TrimSpace(text)
				case "language":
					meta.Language = strings.TrimSpace(text)
				}
			}
		case xml.EndElement:
			depth--
		}
	}
}

// resolveBulletChar 把 Wingdings 等符号字体中的 buChar 映射为真实字符
// （浏览器无 Wingdings 字体映射，否则段首出现 "p" 之类原码）。
func resolveBulletChar(ch, font string) string {
	if ch == "" {
		return "•"
	}
	f := strings.ToLower(font)
	wing := strings.Contains(f, "wingdings")
	switch ch {
	case "\uf0b7", "\uf09b", "\ue00a":
		return "•"
	}
	if wing {
		switch ch {
		case "p":
			return "■"
		case "Ø", "\uf0d8":
			return "•"
		case "q":
			return "□"
		case "ü", "\uf0fc":
			return "✔"
		case "û", "\uf0fb":
			return "✘"
		}
	}
	return ch
}

// OMML→LaTeX 引擎：与 Word 解析器共用同一实现（复制自 parser/docx，
// 同包 pptx 内独立一份，避免 docx↔pptx 循环依赖）。
// nsPrefixOf 将命名空间 URI 映射为 OOXML 惯用前缀。OMML 原文回写需要
// m:/w: 前缀（document.xml 根节点已声明 xmlns:m / xmlns:w）。
func nsPrefixOf(space string) string {
	switch space {
	case "http://schemas.openxmlformats.org/officeDocument/2006/math":
		return "m"
	case "http://schemas.openxmlformats.org/wordprocessingml/2006/main":
		return "w"
	case "http://www.w3.org/XML/1998/namespace":
		return "xml"
	}
	return ""
}

// writeOMMLStart 输出带前缀的起始标签（属性同样按命名空间重建前缀，
// 如 m:val / w:ascii —— serializeStart 只保留局部名，会丢命名空间）。
func writeOMMLStart(sb *strings.Builder, t xml.StartElement) {
	sb.WriteString("<")
	if p := nsPrefixOf(t.Name.Space); p != "" {
		sb.WriteString(p + ":")
	}
	sb.WriteString(t.Name.Local)
	for _, a := range t.Attr {
		// pptx 里 <m:oMath xmlns:m=...> 的命名空间声明被解码器当普通属性
		// （Local=m、值=URI），写回会形成伪属性 m="http://..." 污染片段：跳过。
		if a.Name.Space == "xmlns" && a.Name.Local == "m" && strings.HasPrefix(a.Value, "http") {
			continue
		}
		sb.WriteString(" ")
		if p := nsPrefixOf(a.Name.Space); p != "" {
			sb.WriteString(p + ":")
		}
		sb.WriteString(a.Name.Local + `="` + escapeXMLAttr(a.Value) + `"`)
	}
	sb.WriteString(">")
}

// writeOMMLEnd 输出带前缀的结束标签。
func writeOMMLEnd(sb *strings.Builder, t xml.EndElement) {
	sb.WriteString("</")
	if p := nsPrefixOf(t.Name.Space); p != "" {
		sb.WriteString(p + ":")
	}
	sb.WriteString(t.Name.Local + ">")
}

// escapeXMLText 转义文本节点内容（decoder 已把实体还原，回写前重新转义）。
func escapeXMLText(s string) string {
	s = strings.ReplaceAll(s, "&", "&amp;")
	s = strings.ReplaceAll(s, "<", "&lt;")
	s = strings.ReplaceAll(s, ">", "&gt;")
	return s
}

// escapeXMLAttr 转义属性值（含引号）。
func escapeXMLAttr(s string) string {
	s = escapeXMLText(s)
	s = strings.ReplaceAll(s, `"`, "&quot;")
	return s
}

// ommlToLatex 将 OMML 片段转为 LaTeX。失败返回空字符串。
//
// 实现说明：先用 xml.Decoder 把片段解析成内存树（节点名 + 文本 + 子节点），
// 再递归下降生成 LaTeX。旧实现边流式读边转换，深度计数与子树消费不一致，
// 嵌套结构（分数套下标套上标）会产生错位的乱码，故整体重写。
func ommlToLatex(omml string) string {
	dec := xml.NewDecoder(strings.NewReader(omml))
	dec.Strict = false
	var roots []*ommlNode
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		if start, ok := tok.(xml.StartElement); ok {
			if start.Name.Local == "oMath" || start.Name.Local == "oMathPara" {
				n, ok2 := parseOMMLNode(dec, start.Name.Local)
				if ok2 {
					roots = append(roots, n)
				}
			}
		}
	}
	if len(roots) == 0 {
		return ""
	}
	var sb strings.Builder
	for _, r := range roots {
		writeNodeLatex(&sb, r)
	}
	return strings.TrimSpace(sb.String())
}

// ommlNode 是 OMML 片段的轻量内存树节点。
type ommlNode struct {
	name     string
	text     string
	children []*ommlNode
}

// parseOMMLNode 消费 start 元素及其子树，构建内存节点。失败返回 ok=false（此时子树已被消费或出错）。
func parseOMMLNode(dec *xml.Decoder, name string) (*ommlNode, bool) {
	n := &ommlNode{name: name}
	for {
		tok, err := dec.Token()
		if err != nil {
			return nil, false
		}
		switch t := tok.(type) {
		case xml.StartElement:
			child, ok := parseOMMLNode(dec, t.Name.Local)
			if !ok {
				return nil, false
			}
			n.children = append(n.children, child)
		case xml.CharData:
			n.text += string(t)
		case xml.EndElement:
			return n, true
		}
	}
}

// child 返回第一个名为 name 的子节点；没有则返回 nil。
func (n *ommlNode) child(name string) *ommlNode {
	for _, c := range n.children {
		if c.name == name {
			return c
		}
	}
	return nil
}

// childrenOf 返回全部名为 name 的子节点。
func (n *ommlNode) childrenOf(name string) []*ommlNode {
	var out []*ommlNode
	for _, c := range n.children {
		if c.name == name {
			out = append(out, c)
		}
	}
	return out
}

// writeNodeLatex 递归输出一个 OMML 节点的 LaTeX 表示。
func writeNodeLatex(sb *strings.Builder, n *ommlNode) {
	switch n.name {
	case "oMath", "oMathPara", "r", "e", "num", "den", "deg", "sub", "sup",
		"fPr", "sSubPr", "sSupPr", "sSubSupPr", "naryPr", "dPr", "radPr",
		"ctrlPr", "argPr", "mPr", "lim", "boxPr", "barPr", "accPr",
		"groupChrPr", "borderBoxPr", "funcPr", "eqArrPr", "mr":
		// 容器/属性节点：属性（ctrlPr 等）不输出内容；其余递归子节点
		switch n.name {
		case "ctrlPr", "fPr", "sSubPr", "sSupPr", "sSubSupPr", "naryPr", "dPr",
			"radPr", "argPr", "mPr", "boxPr", "barPr", "accPr", "groupChrPr",
			"borderBoxPr", "funcPr", "eqArrPr":
			return
		}
		for _, c := range n.children {
			writeNodeLatex(sb, c)
		}
	case "t", "i", "lit": // 公式文本 run
		sb.WriteString(ommlText(n.text))
	case "f": // 分数 \frac{num}{den}
		num, den := n.child("num"), n.child("den")
		sb.WriteString("\\frac{")
		if num != nil {
			writeChildrenLatex(sb, num)
		}
		sb.WriteString("}{")
		if den != nil {
			writeChildrenLatex(sb, den)
		}
		sb.WriteString("}")
	case "rad": // 根式 \sqrt{e} 或 \sqrt[deg]{e}
		deg, e := n.child("deg"), n.child("e")
		sb.WriteString("\\sqrt")
		if deg != nil && strings.TrimSpace(latexOf(deg)) != "" {
			sb.WriteString("[")
			writeChildrenLatex(sb, deg)
			sb.WriteString("]")
		}
		sb.WriteString("{")
		if e != nil {
			writeChildrenLatex(sb, e)
		}
		sb.WriteString("}")
	case "sSup": // 上标 base^{sup}
		e, sup := n.child("e"), n.child("sup")
		writeOptLatex(sb, e)
		sb.WriteString("^{")
		writeOptLatex(sb, sup)
		sb.WriteString("}")
	case "sSub": // 下标 base_{sub}
		e, sub := n.child("e"), n.child("sub")
		writeOptLatex(sb, e)
		sb.WriteString("_{")
		writeOptLatex(sb, sub)
		sb.WriteString("}")
	case "sSubSup": // 上下标 base_{sub}^{sup}
		e, sub, sup := n.child("e"), n.child("sub"), n.child("sup")
		writeOptLatex(sb, e)
		sb.WriteString("_{")
		writeOptLatex(sb, sub)
		sb.WriteString("}^{")
		writeOptLatex(sb, sup)
		sb.WriteString("}")
	case "sPre": // 前置上下标 _{sub}^{sup}base
		sub, sup, e := n.child("sub"), n.child("sup"), n.child("e")
		sb.WriteString("_{")
		writeOptLatex(sb, sub)
		sb.WriteString("}^{")
		writeOptLatex(sb, sup)
		sb.WriteString("}")
		writeOptLatex(sb, e)
	case "d": // 定界符 \left( e \right)
		open, close, sep := "(", ")", ", "
		if dPr := n.child("dPr"); dPr != nil {
			if b := dPr.child("begChr"); b != nil {
				open = strings.Trim(b.text, "\"")
			}
			if b := dPr.child("endChr"); b != nil {
				close = strings.Trim(b.text, "\"")
			}
		}
		// 空 begChr/endChr 表示"无定界符"（Word 里常见）：\left 必须带一个定界符，
		// 否则 KaTeX 报错；且 \left 与后续内容之间必须有空格，防止黏成 \leftPM。
		// 无边框时用 "." （\left. 是合法的"空定界符"）。
		if open == "" {
			open = "."
		}
		if close == "" {
			close = "."
		}
		// 多个 e 之间用分隔符连接
		es := n.childrenOf("e")
		sb.WriteString("\\left " + open)
		for i, e := range es {
			if i > 0 {
				sb.WriteString(sep)
			}
			writeChildrenLatex(sb, e)
		}
		sb.WriteString("\\right " + close)
	case "nary": // 求和/积分等大型运算符
		chr := naryChrOf(n)
		// 命令后补空格，避免无上下标时与后续字母黏连（\sum + x → \sumx）
		sb.WriteString(chr + " ")
		if sub := n.child("sub"); sub != nil {
			sb.WriteString("_{")
			writeChildrenLatex(sb, sub)
			sb.WriteString("}")
		}
		if sup := n.child("sup"); sup != nil {
			sb.WriteString("^{")
			writeChildrenLatex(sb, sup)
			sb.WriteString("}")
		}
		if e := n.child("e"); e != nil {
			writeChildrenLatex(sb, e)
		}
	case "func": // 函数名 + 参数
		if fName := n.child("fName"); fName != nil {
			writeChildrenLatex(sb, fName)
		}
		if e := n.child("e"); e != nil {
			sb.WriteString("(")
			writeChildrenLatex(sb, e)
			sb.WriteString(")")
		}
	case "limLow": // 下极限 \lim_{below}
		if e := n.child("e"); e != nil {
			writeChildrenLatex(sb, e)
		}
		if lim := n.child("lim"); lim != nil {
			sb.WriteString("_{")
			writeChildrenLatex(sb, lim)
			sb.WriteString("}")
		}
	case "limUpp": // 上极限
		if e := n.child("e"); e != nil {
			writeChildrenLatex(sb, e)
		}
		if lim := n.child("lim"); lim != nil {
			sb.WriteString("^{")
			writeChildrenLatex(sb, lim)
			sb.WriteString("}")
		}
	case "bar": // 上划线 \overline{e}
		sb.WriteString("\\overline{")
		writeOptLatex(sb, n.child("e"))
		sb.WriteString("}")
	case "acc": // 重音符号 \hat{e} 等
		acc := "\\hat"
		if accPr := n.child("accPr"); accPr != nil {
			if chr := accPr.child("chr"); chr != nil {
				switch strings.Trim(chr.text, "\"") {
				case "\u0303", "~":
					acc = "\\tilde"
				case "\u0307", ".":
					acc = "\\dot"
				case "\u0308", "\u00A8":
					acc = "\\ddot"
				case "\u20D7", "â":
					acc = "\\vec"
				}
			}
		}
		sb.WriteString(acc + "{")
		writeOptLatex(sb, n.child("e"))
		sb.WriteString("}")
	case "m": // 矩阵
		sb.WriteString("\\begin{matrix}")
		for _, row := range n.childrenOf("mr") {
			cells := row.childrenOf("e")
			for i, cell := range cells {
				if i > 0 {
					sb.WriteString(" & ")
				}
				writeChildrenLatex(sb, cell)
			}
			sb.WriteString(" \\\\ ")
		}
		sb.WriteString("\\end{matrix}")
	case "eqArr": // 方程组
		sb.WriteString("\\begin{array}{l}")
		for _, e := range n.childrenOf("e") {
			writeChildrenLatex(sb, e)
			sb.WriteString(" \\\\ ")
		}
		sb.WriteString("\\end{array}")
	case "box": // 包围框
		sb.WriteString("\\boxed{")
		writeOptLatex(sb, n.child("e"))
		sb.WriteString("}")
	case "borderBox":
		sb.WriteString("\\boxed{")
		writeOptLatex(sb, n.child("e"))
		sb.WriteString("}")
	case "groupChr": // 组字符（如 underbrace），直接输出内容
		writeOptLatex(sb, n.child("e"))
	default:
		for _, c := range n.children {
			writeNodeLatex(sb, c)
		}
	}
}

// writeChildrenLatex 输出节点全部子节点的 LaTeX。
func writeChildrenLatex(sb *strings.Builder, n *ommlNode) {
	for _, c := range n.children {
		writeNodeLatex(sb, c)
	}
}

// writeOptLatex 输出可空子节点的 LaTeX（节点为 nil 时输出空）。
func writeOptLatex(sb *strings.Builder, n *ommlNode) {
	if n == nil {
		return
	}
	writeChildrenLatex(sb, n)
}

// latexOf 计算节点子树的 LaTeX（用于非空判断）。
func latexOf(n *ommlNode) string {
	var sb strings.Builder
	writeChildrenLatex(&sb, n)
	return sb.String()
}

// naryChrOf 读取 nary 的运算符字符，映射为 LaTeX 命令。
func naryChrOf(n *ommlNode) string {
	chr := "\u2211" // 默认 ∑
	if pr := n.child("naryPr"); pr != nil {
		if c := pr.child("chr"); c != nil {
			chr = strings.Trim(c.text, "\"")
		}
	}
	switch chr {
	case "\u2211":
		return "\\sum"
	case "\u220F":
		return "\\prod"
	case "\u222B":
		return "\\int"
	case "\u222E":
		return "\\oint"
	case "\u22C2":
		return "\\bigcap"
	case "\u22C3":
		return "\\bigcup"
	case "\u22C0":
		return "\\bigwedge"
	case "\u22C1":
		return "\\bigvee"
	}
	return "\\sum"
}

// ommlText 将 OMML 文本中的特殊字符映射为 LaTeX。
// splitCJKText 把 OMML 文本里的连续 CJK 段切出来单独成 run（PPT 里公式对象
// 常混入中文说明，它们不是公式 —— 留在 LaTeX 里 KaTeX 会报错/吞字）。
// 返回交替的 (isCJK, text) 段；纯公式文本返回单段 false。
func splitCJKText(s string) [][2]any {
	var out [][2]any
	buf := ""
	bufCJK := false
	flush := func() {
		if buf != "" {
			out = append(out, [2]any{bufCJK, buf})
			buf = ""
		}
	}
	for _, r := range s {
		cjk := r >= 0x4E00 && r <= 0x9FFF || r >= 0x3000 && r <= 0x303F || r >= 0xFF00 && r <= 0xFF60
		if cjk != bufCJK && buf != "" {
			flush()
		}
		bufCJK = cjk
		buf += string(r)
	}
	flush()
	if len(out) == 0 {
		out = append(out, [2]any{false, s})
	}
	return out
}

// ommlSymbolCmds 把 OMML 文本里的希腊字母/数学符号映射为 LaTeX 命令。
// 命令后统一补空格：空格在公式模式下被忽略，但能阻止相邻 run 的普通字母
// 黏到命令名上（β 后接 e_i 曾拼出 \betae、≤ 后接 q 拼出 \leq、∈ 后接 t
// 拼出 \int 等 —— KaTeX 整段标红）。
var ommlSymbolCmds = map[rune]string{
	'∑': `\sum`, '∫': `\int`, '∬': `\iint`, '∭': `\iiint`, '∮': `\oint`,
	'∏': `\prod`, '∐': `\coprod`, '√': `\sqrt`,
	'α': `\alpha`, 'β': `\beta`, 'γ': `\gamma`, 'δ': `\delta`, 'ε': `\varepsilon`,
	'ϵ': `\epsilon`, 'ζ': `\zeta`, 'η': `\eta`, 'θ': `\theta`, 'ϑ': `\vartheta`,
	'ι': `\iota`, 'κ': `\kappa`, 'λ': `\lambda`, 'μ': `\mu`, 'ν': `\nu`,
	'ξ': `\xi`, 'π': `\pi`, 'ρ': `\rho`, 'σ': `\sigma`, 'ς': `\varsigma`,
	'τ': `\tau`, 'υ': `\upsilon`, 'φ': `\varphi`, 'ϕ': `\phi`, 'χ': `\chi`,
	'ψ': `\psi`, 'ω': `\omega`,
	'Γ': `\Gamma`, 'Δ': `\Delta`, '∆': `\Delta`, 'Θ': `\Theta`, 'Λ': `\Lambda`,
	'Ξ': `\Xi`, 'Π': `\Pi`, 'Σ': `\Sigma`, 'Υ': `\Upsilon`, 'Φ': `\Phi`,
	'Ψ': `\Psi`, 'Ω': `\Omega`,
	'∞': `\infty`, '∂': `\partial`, '∇': `\nabla`,
	'≤': `\le`, '≥': `\ge`, '≠': `\ne`, '≈': `\approx`, '≡': `\equiv`,
	'∼': `\sim`, '≅': `\cong`, '∝': `\propto`, '≪': `\ll`, '≫': `\gg`,
	'×': `\times`, '÷': `\div`, '±': `\pm`, '∓': `\mp`, '·': `\cdot`,
	'⋅': `\cdot`, '∗': `\ast`, '∘': `\circ`, '∙': `\bullet`,
	'→': `\to`, '←': `\leftarrow`, '↔': `\leftrightarrow`,
	'⇒': `\Rightarrow`, '⇐': `\Leftarrow`, '⇔': `\Leftrightarrow`,
	'∈': `\in`, '∉': `\notin`, '∋': `\ni`, '∀': `\forall`, '∃': `\exists`,
	'¬': `\neg`, '∧': `\wedge`, '∨': `\vee`, '∩': `\cap`, '∪': `\cup`,
	'⊂': `\subset`, '⊃': `\supset`, '⊆': `\subseteq`, '⊇': `\supseteq`,
	'∅': `\emptyset`, '∠': `\angle`, '⊥': `\perp`, '∥': `\parallel`,
	'…': `\cdots`, '⋯': `\cdots`,
}

// ommlText 将 OMML 文本中的特殊字符映射为 LaTeX。
// 单遍按 rune 扫描（旧实现对 map 逐个 ReplaceAll，顺序随机且不加分隔符），
// 每个命令后带尾随空格，保证命令边界安全。
func ommlText(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r == '\u2061' {
			// 函数应用符（exp⁡(x) 中的隐形 U+2061）在 LaTeX 中无对应字符，直接丢弃
			continue
		}
		if cmd, ok := ommlSymbolCmds[r]; ok {
			b.WriteString(cmd)
			b.WriteByte(' ')
			continue
		}
		if r == '\u00a0' || r == '\u2009' || r == '\u202f' {
			b.WriteByte(' ')
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}
