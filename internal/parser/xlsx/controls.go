package xlsx

// controls.go —— round69：工作表窗体控件（按钮/复选框/选项按钮/组合框/列表框/
// 微调项/标签/切换按钮）的持久化。控件模型由前端 controls.ts 定义，保存在
// 自定义部件 customXml/samoffice-controls.json（map: 工作表名 → 控件列表），
// 保存时原样写回，保证 SamOffice 打开-保存往返不丢失。

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"strings"
)

// controlJSON 描述一个窗体控件（与前端 controls.ts 的 ControlJSON 一一对应）。
// From 为锚点单元格 + 偏移(px)；W/H 为显示尺寸(px, 96dpi)。
type controlJSON struct {
	ID            string       `json:"id"`
	Name          string       `json:"name"`
	Type          string       `json:"type"`
	From          picPointJSON `json:"from"`
	W             float64      `json:"w"`
	H             float64      `json:"h"`
	Caption       string       `json:"caption,omitempty"`
	OnAction      string       `json:"onAction,omitempty"`
	LinkedCell    string       `json:"linkedCell,omitempty"`
	ListItems     []string     `json:"listItems,omitempty"`
	ListFillRange string       `json:"listFillRange,omitempty"`
	Value         any          `json:"value,omitempty"`
	GroupName     string       `json:"groupName,omitempty"`
	Min           *float64     `json:"min,omitempty"`
	Max           *float64     `json:"max,omitempty"`
	Step          *float64     `json:"step,omitempty"`
	Visible       *bool        `json:"visible,omitempty"`
	PrintObj      *bool        `json:"print,omitempty"`
	FontSize      float64      `json:"fontSize,omitempty"`
	Bold          bool         `json:"bold,omitempty"`
	Color         string       `json:"color,omitempty"`
	Bg            string       `json:"bg,omitempty"`
}

const controlsPartName = "customXml/samoffice-controls.json"

// readControlsFromZip 读取控件部件，返回「工作表名 → 控件列表」。
func readControlsFromZip(data []byte) map[string][]controlJSON {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil
	}
	for _, f := range zr.File {
		if !strings.EqualFold(f.Name, controlsPartName) {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return nil
		}
		raw, _ := io.ReadAll(rc)
		rc.Close()
		var out map[string][]controlJSON
		if json.Unmarshal(raw, &out) == nil {
			return out
		}
		return nil
	}
	return nil
}

// injectControlsToZip 把控件部件写入 excelize 生成的 zip，并在 Content_Types 登记。
func injectControlsToZip(out []byte, bySheet map[string][]controlJSON) ([]byte, error) {
	if len(bySheet) == 0 {
		return out, nil
	}
	js, err := json.Marshal(bySheet)
	if err != nil {
		return nil, err
	}
	zr, err := zip.NewReader(bytes.NewReader(out), int64(len(out)))
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, f := range zr.File {
		name := f.Name
		if strings.EqualFold(name, controlsPartName) {
			continue // 旧部件丢弃，最后统一写入最新内容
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
		if strings.EqualFold(name, "[Content_Types].xml") {
			s := string(raw)
			if !strings.Contains(s, "samoffice-controls.json") {
				override := `<Override PartName="/customXml/samoffice-controls.json" ContentType="application/json"/>`
				s = strings.Replace(s, "</Types>", override+"</Types>", 1)
			}
			raw = []byte(s)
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
	w, err := zw.Create(controlsPartName)
	if err != nil {
		zw.Close()
		return nil, err
	}
	if _, err := w.Write(js); err != nil {
		zw.Close()
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
