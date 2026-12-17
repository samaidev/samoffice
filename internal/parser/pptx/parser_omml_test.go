package pptx

import "testing"

// 公式引擎回归：与 docx 解析器共用同一套符号映射，命令后必须补分隔符，
// 否则 β 后接 e 会拼出 \betae、∈ 后接 t 会拼出 \int，KaTeX 整段报错。
func TestOMMLTextSymbolBoundary(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"β", `\beta `},
		{"βe", `\beta e`},
		{"≤q", `\le q`},
		{"≥J", `\ge J`},
		{"∈t", `\in t`},
		{"∀i", `\forall i`},
		{"δC", `\delta C`},
		{"∑x", `\sum x`},
		{"exp\u2061(x)", "exp(x)"},
		{"a\u00a0b", "a b"},
	}
	for _, c := range cases {
		if got := ommlText(c.in); got != c.want {
			t.Errorf("ommlText(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}
