package xlsx

import (
	"encoding/json"
	"testing"

	"github.com/zai/samoffice/internal/excelizelite"
)

// TestControlsRoundTrip 验证窗体控件随 xlsx 保存/读取不丢失。
func TestControlsRoundTrip(t *testing.T) {
	src := map[string]any{
		"sheets": []any{
			map[string]any{
				"name": "Sheet1",
				"cells": map[string]any{
					"0-0": map[string]any{"value": "TRUE"},
					"1-0": map[string]any{"valid": "是,否"},
				},
				"controls": []any{
					map[string]any{
						"id": "k1", "name": "Button 1", "type": "button",
						"from": map[string]any{"col": 0, "row": 2, "dx": 2, "dy": 2},
						"w":    96, "h": 28, "caption": "提交", "onAction": "Submit",
					},
					map[string]any{
						"id": "k2", "name": "Check Box 1", "type": "checkbox",
						"from": map[string]any{"col": 1, "row": 2, "dx": 0, "dy": 0},
						"w":    110, "h": 20, "caption": "同意", "linkedCell": "A1",
						"visible": true,
					},
				},
			},
		},
	}
	raw, _ := json.Marshal(src)
	data, err := WriteXLSXBytes(string(raw))
	if err != nil {
		t.Fatalf("WriteXLSXBytes: %v", err)
	}
	out, err := ReadXLSXBytes(data)
	if err != nil {
		t.Fatalf("ReadXLSXBytes: %v", err)
	}
	var wb workbookJSON
	if err := json.Unmarshal([]byte(out), &wb); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(wb.Sheets) != 1 {
		t.Fatalf("got %d sheets", len(wb.Sheets))
	}
	dvs := wb.Sheets[0].Controls
	if len(dvs) != 2 {
		t.Fatalf("got %d controls, want 2", len(dvs))
	}
	if dvs[0].Name != "Button 1" || dvs[0].Type != "button" || dvs[0].Caption != "提交" || dvs[0].OnAction != "Submit" {
		t.Errorf("button control mismatch: %+v", dvs[0])
	}
	if dvs[0].W != 96 || dvs[0].From.Col != 0 || dvs[0].From.Row != 2 || dvs[0].From.Dy != 2 {
		t.Errorf("button geometry mismatch: %+v", dvs[0])
	}
	if dvs[1].Name != "Check Box 1" || dvs[1].LinkedCell != "A1" || dvs[1].Visible == nil || !*dvs[1].Visible {
		t.Errorf("checkbox control mismatch: %+v", dvs[1])
	}
	if got := wb.Sheets[0].Cells["1-0"].Valid; got != "是,否" {
		t.Errorf("valid = %q, want 是,否", got)
	}
}

// TestValidRangeListResolved 验证引用区域的数据验证读取时解析为字面列表。
func TestValidRangeListResolved(t *testing.T) {
	f := excelize.NewFile()
	sheet := "Sheet1"
	for i, v := range []string{"红", "绿", "蓝"} {
		_ = f.SetCellValue(sheet, "E"+string(rune('1'+i)), v)
	}
	_ = f.SetCellValue(sheet, "A2", "x")
	dv := excelize.NewDataValidation(true)
	dv.SetSqref("A2:A4")
	dv.SetDropList([]string{"红", "绿", "蓝"})
	// 用区域引用替代字面列表（模拟 Excel 中「来源 =$E$1:$E$3」）
	dv.Formula1 = "$E$1:$E$3"
	dv.Type = "list"
	if err := f.AddDataValidation(sheet, dv); err != nil {
		t.Fatalf("AddDataValidation: %v", err)
	}
	buf, err := f.WriteToBuffer()
	if err != nil {
		t.Fatalf("WriteToBuffer: %v", err)
	}
	out, err := ReadXLSXBytes(buf.Bytes())
	if err != nil {
		t.Fatalf("ReadXLSXBytes: %v", err)
	}
	var wb workbookJSON
	if err := json.Unmarshal([]byte(out), &wb); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if got := wb.Sheets[0].Cells["1-0"].Valid; got != "红,绿,蓝" {
		t.Errorf("A2 valid = %q, want 红,绿,蓝", got)
	}
	if got := wb.Sheets[0].Cells["3-0"].Valid; got != "红,绿,蓝" {
		t.Errorf("A4 valid = %q, want 红,绿,蓝", got)
	}
}
