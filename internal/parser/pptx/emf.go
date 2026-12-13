package pptx

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"strings"
)

// emfPlaceholderSVG 为浏览器不能直接显示的 EMF 生成 SVG 占位：
// 线条/矩形多在 EMF+ 评论记录内（完整 EMF+ 渲染超出范围），这里至少
// 按 ExtTextOutW 的参考点坐标把文字标签放回原位，几何与原图一致。
func emfPlaceholderSVG(raw []byte) (string, bool) {
	if len(raw) < 108 {
		return "", false
	}
	le := binary.LittleEndian
	if sig := string(raw[40:44]); sig != " EMF" {
		return "", false
	}
	bx := int32(le.Uint32(raw[8:12]))
	by := int32(le.Uint32(raw[12:16]))
	br := int32(le.Uint32(raw[16:20]))
	bb := int32(le.Uint32(raw[20:24]))
	w, h := br-bx, bb-by
	if w <= 0 || h <= 0 {
		return "", false
	}
	type lab struct {
		x, y int32
		s    string
	}
	var labels []lab
	for off := 108; off+8 <= len(raw); {
		typ := le.Uint32(raw[off:])
		size := le.Uint32(raw[off+4:])
		if size < 8 || off+int(size) > len(raw) {
			break
		}
		if typ == 84 && size >= 56 {
			rec := raw[off : off+int(size)]
			rx := int32(le.Uint32(rec[36:40]))
			ry := int32(le.Uint32(rec[40:44]))
			n := int(le.Uint32(rec[44:48]))
			soff := int(le.Uint32(rec[48:52]))
			if n > 0 && n < 500 && soff >= 0 && soff+2*n <= len(rec) {
				var sb strings.Builder
				for i := 0; i < n; i++ {
					sb.WriteRune(rune(le.Uint16(rec[soff+2*i:])))
				}
				if t := strings.TrimSpace(sb.String()); t != "" {
					labels = append(labels, lab{rx, ry, t})
				}
			}
		}
		off += int(size)
	}
	if len(labels) == 0 {
		return "", false
	}
	fs := float64(h) / 28
	if fs < 1 {
		fs = 1
	}
	var b bytes.Buffer
	fmt.Fprintf(&b, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="%d %d %d %d" width="%d" height="%d">`, bx, by, w, h, w, h)
	fmt.Fprintf(&b, `<rect x="%d" y="%d" width="%d" height="%d" fill="#ffffff"/>`, bx, by, w, h)
	for _, l := range labels {
		fmt.Fprintf(&b, `<text x="%d" y="%d" font-size="%.1f" fill="#000000" font-family="SimSun,serif">%s</text>`, l.x, l.y, fs, escapeXMLText(l.s))
	}
	b.WriteString("</svg>")
	return b.String(), true
}

// wmfPlaceholderSVG 为浏览器不能显示的 WMF 生成空白占位（保持框位，
// 不丢整页公式区）。WMF 多为 MathType 公式图，文字提取超出范围。
func wmfPlaceholderSVG(raw []byte) (string, bool) {
	if len(raw) < 22 {
		return "", false
	}
	if le32 := binary.LittleEndian.Uint32(raw[0:4]); le32 != 0x9AC6CDD7 {
		// PlaceableMetafileHeader 之外无 bbox，直接用固定框
	}
	le := binary.LittleEndian
	// PlaceableMetafileHeader(22B): key(4) hwnd(2) left/top/right/bottom(各2B,short) inch(2)
	// 实测 image12: bbox=[0,0,13216,1344] inch=2304；image13: [0,0,12288,2624]
	l := int32(int16(le.Uint16(raw[6:8])))
	t := int32(int16(le.Uint16(raw[8:10])))
	r := int32(int16(le.Uint16(raw[10:12])))
	b := int32(int16(le.Uint16(raw[12:14])))
	w, h := r-l, b-t
	if w <= 0 {
		w = 2304
	}
	if h <= 0 {
		h = 600
	}
	if w <= 0 || h <= 0 {
		return "", false
	}
	svg := fmt.Sprintf(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" width="100%%" height="100%%"><rect x="0" y="0" width="%d" height="%d" fill="none" stroke="#dddddd"/></svg>`, w, h, w, h)
	return svg, true
}
