package docx

import (
	"strings"
	"testing"
)

// 公式引擎回归：run 内的希腊字母/数学符号转成命令后必须留出命令边界。
// 旧实现用不带分隔符的 ReplaceAll，β 后接 e 会拼出 \betae、∈ 后接 t 会拼出
// \int、≤ 后接 q 会拼出 \leq 之外的东西，导致 KaTeX 整段报错。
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
		{"αx", `\alpha x`},
		{"δC", `\delta C`},
		{"∑x", `\sum x`},
		// 函数应用符 U+2061 在 LaTeX 无对应字符，应丢弃
		{"exp\u2061(x)", "exp(x)"},
		// NBSP / 窄空格应归一为普通空格
		{"a\u00a0b", "a b"},
		{"a\u2009b", "a b"},
	}
	for _, c := range cases {
		if got := ommlText(c.in); got != c.want {
			t.Errorf("ommlText(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// ommlText 的输出直接拼进 LaTeX，命令后必须带空白，否则相邻字符会黏到命令上。
func TestOMMLTextNoGluedCommand(t *testing.T) {
	samples := []string{"βe", "≤q", "∈t", "∀i", "αz", "Δx", "∑n"}
	for _, s := range samples {
		got := ommlText(s)
		// 形如 \cmdX（命令尾部紧跟字母）即为黏连
		for i := 0; i < len(got); i++ {
			if got[i] != '\\' {
				continue
			}
			j := i + 1
			for j < len(got) && ((got[j] >= 'a' && got[j] <= 'z') || (got[j] >= 'A' && got[j] <= 'Z')) {
				j++
			}
			if j == i+1 {
				continue // 不是命令名，可能是 \left 等由其它分支写出的内容
			}
			if j < len(got) && got[j] != ' ' {
				t.Errorf("ommlText(%q) = %q: command ends without separator at %q", s, got, got[i:])
			}
		}
	}
}

// 端到端：希腊字母作下标底数与大型运算符后面跟普通字母，不应产生 \betai / \sumx。
func TestOMMLToLatexSubscriptAndNary(t *testing.T) {
	const ns = `xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"`
	omml := `<m:oMath ` + ns + `>` +
		`<m:sSub><m:e><m:r><m:t>β</m:t></m:r></m:e>` +
		`<m:sub><m:r><m:t>i</m:t></m:r></m:sub></m:sSub>` +
		`<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr>` +
		`<m:e><m:r><m:t>x</m:t></m:r></m:e></m:nary>` +
		`</m:oMath>`
	got := ommlToLatex(omml)
	for _, bad := range []string{`\betai`, `\sumx`, `\int`} {
		if strings.Contains(got, bad) {
			t.Errorf("ommlToLatex produced glued command %q in %q", bad, got)
		}
	}
	for _, want := range []string{`\beta _{i}`, `\sum x`} {
		if !strings.Contains(got, want) {
			t.Errorf("ommlToLatex = %q, want substring %q", got, want)
		}
	}
}
