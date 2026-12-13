package main

import (
	_ "embed"
	"fmt"
	"html/template"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
)

// API 根页面与「单个文件」文档：把 frontend/public/SamOffice-API.md 编译进二进制，
// 公网/本机都能直接取到，智能体打开基地址即可拿到带鉴权的用法。
//
//go:embed frontend/public/SamOffice-API.md
var apiDocMarkdown string

type apiEndpoint struct {
	Method string
	Path   string
	Desc   string
}

type apiIndexData struct {
	Base      string
	Token     string
	Public    bool
	LocalBase string
	DocURL    string
	Endpoints []apiEndpoint
}

var apiIndexTmpl = template.Must(template.New("api-index").Parse(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>SamOffice API</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 28px 20px 60px; font: 15px/1.7 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
         max-width: 900px; margin-inline: auto; color: #1f2328; background: #fff; }
  @media (prefers-color-scheme: dark) { body { color: #e6edf3; background: #0d1117; } code, pre { background: #161b22 !important; } th { background: #161b22 !important; } }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 28px 0 8px; }
  p { margin: 6px 0; }
  .muted { color: #6b7280; font-size: 13px; }
  code { background: #f3f4f6; padding: 1px 5px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
  pre { background: #f6f8fa; padding: 12px 14px; border-radius: 8px; overflow-x: auto; }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #e5e7eb; vertical-align: top; }
  th { background: #f6f8fa; font-weight: 600; }
  .badge { display: inline-block; padding: 0 6px; border-radius: 4px; font-size: 12px; font-weight: 600; }
  .get { background: #e0f2fe; color: #075985; }
  .post { background: #dcfce7; color: #166534; }
  .warn { border-left: 3px solid #f59e0b; padding: 2px 0 2px 12px; margin: 12px 0; }
</style>
</head>
<body>
<h1>SamOffice API</h1>
<p class="muted">桌面版内置 HTTP API：创建 docx / xlsx / pptx / pdf，打开本机文件，导出 PDF 等。</p>

<h2>基地址</h2>
<p><code>{{.Base}}</code>{{if .Public}}<span class="muted">（公网，经 aitun 隧道）</span>{{else}}<span class="muted">（本机直连）</span>{{end}}</p>
{{if .Public}}<p class="muted">本机直连地址：<code>{{.LocalBase}}</code></p>{{end}}

<h2>鉴权</h2>
{{if .Token}}<p>公网请求必须带 token，下面三种任选一种：</p>
<pre><code># 1) 查询参数（最简单）
{{.Base}}/api/health?token={{.Token}}

# 2) 请求头
curl -H "X-Samoffice-Token: {{.Token}}" {{.Base}}/api/health

# 3) Bearer
curl -H "Authorization: Bearer {{.Token}}" {{.Base}}/api/health</code></pre>
<p class="muted">token 只对 API 生效；文档分享页 <code>/s/…</code> 用路径里各自的 token，不需要这个。换 token 后旧地址立即失效。</p>
{{else}}<p>本机直连（127.0.0.1）不需要鉴权。经公网隧道访问时，在地址后加 <code>?token=&lt;token&gt;</code> 或带 <code>X-Samoffice-Token</code> 头；token 在桌面端右上角「网络访问」弹窗里。</p>{{end}}

<h2>快速验证</h2>
<pre><code>curl "{{.Base}}/api/health{{if .Token}}?token={{.Token}}{{end}}"</code></pre>

<h2>生成文档（响应即文件字节流，直接存盘）</h2>
<pre><code>curl -X POST "{{.Base}}/api/lib/doc/create{{if .Token}}?token={{.Token}}{{end}}" \
  -H "Content-Type: application/json" \
  -d '{"title":"示例报告","elements":[{"type":"heading","text":"第一章","level":1},{"type":"paragraph","runs":[{"text":"这是 "},{"text":"加粗","bold":true}]},{"type":"table","rows":[["A","B"],["1","2"]]}]}' \
  -o 示例报告.docx

# 其余同理：/api/lib/xls/create  /api/lib/ppt/create  /api/lib/pdf/create
# 打印就绪 PDF：/api/lib/doc/print  /api/lib/ppt/print  /api/lib/xls/print
# 各接口的官方 JSON 示例：curl "{{.Base}}/api/lib/examples{{if .Token}}?token={{.Token}}{{end}}"</code></pre>

<h2>接口一览</h2>
<table>
<thead><tr><th>方法</th><th>路径</th><th>说明</th></tr></thead>
<tbody>
{{range .Endpoints}}<tr><td><span class="badge {{if eq .Method "GET"}}get{{else}}post{{end}}">{{.Method}}</span></td><td><code>{{.Path}}</code></td><td>{{.Desc}}</td></tr>
{{end}}</tbody>
</table>

<h2>完整接口文档（单个文件）</h2>
<p>全部字段与 JSON Schema 都在这一份 Markdown 里，智能体可直接拉取：</p>
<p><code>{{.DocURL}}</code></p>
<pre><code>curl "{{.DocURL}}" -o SamOffice-API.md</code></pre>

<div class="warn">
<p class="muted">此地址只在 SamOffice 桌面版运行、且「网络访问」开启期间有效；关掉应用后公网地址即下线。</p>
</div>
</body>
</html>
`))

// registerAPIDocs 注册桌面版的 API 指南页和文档页。
// /docs 是给人看的网页（真人打开看端点表）；智能体走的是
// /api/health 和 /api/SamOffice-API.md，那两条已在 api.Register 里注册，
// 但桌面版需要带隧道的真实 token，所以这里在 Register 之前先注册一次，
// Register 里的默认版会被 gin 的同名路由保护跳过（见 api.Register 的说明）。
// 实际上为避免 gin panic，桌面版在 startHTTPServer 里改走单独注册路径：
// 先 h.RegisterWithToken，再这里的 /docs。本函数只管 /docs。
func (a *App) registerAPIDocs(r *gin.Engine) {
	// API 文档页移到 /docs；根路径 / 由下方 SPA 静态服务接管（打开公网地址即进入完整编辑器）。
	r.GET("/docs", a.apiIndex)
	_ = apiDocMarkdown // 保留 embed 变量不再直接用，内容由 api.APIDocMarkdown() 提供（含指南头）
}

// agentToken 返回当前隧道 token（没有隧道时返回空字符串）。
// 供桌面版给 /api/health 和 /api/SamOffice-API.md 的指南头拼真实 URL。
func (a *App) agentToken() string {
	if a.tunnel == nil {
		return ""
	}
	return a.tunnel.Status().Token
}

func (a *App) apiIndex(c *gin.Context) {
	data := apiIndexData{
		Public:    c.GetHeader("X-Forwarded-For") != "" || c.GetHeader("X-Real-Ip") != "",
		LocalBase: fmt.Sprintf("http://127.0.0.1:%d", a.httpPort),
		Endpoints: apiEndpoints,
	}
	data.Base = data.LocalBase
	if a.tunnel != nil {
		st := a.tunnel.Status()
		if data.Public && st.URL != "" {
			data.Base = st.URL
		}
		if data.Public {
			data.Token = st.Token
		}
	}
	if !data.Public {
		// 本机直连时也给出公网地址，方便从本机复制出去
		if a.tunnel != nil {
			if st := a.tunnel.Status(); st.URL != "" && st.Running {
				data.Base = st.URL
				data.Token = st.Token
			}
		}
	}
	data.Base = strings.TrimRight(data.Base, "/")
	if data.Token != "" {
		data.DocURL = data.Base + "/api/SamOffice-API.md?token=" + data.Token
	} else {
		data.DocURL = data.Base + "/api/SamOffice-API.md"
	}

	c.Header("Cache-Control", "no-store")
	c.Header("Content-Type", "text/html; charset=utf-8")
	if err := apiIndexTmpl.Execute(c.Writer, data); err != nil {
		c.String(http.StatusInternalServerError, "render error: %v", err)
	}
}

var apiEndpoints = []apiEndpoint{
	{"GET", "/api/health", "健康检查，返回 {\"status\":\"ok\"}"},
	{"GET", "/api/lib/examples", "各创建接口的官方 JSON 示例"},
	{"POST", "/api/lib/doc/create", "JSON 描述 → docx 文件字节流"},
	{"POST", "/api/lib/xls/create", "JSON 描述 → xlsx 文件字节流"},
	{"POST", "/api/lib/ppt/create", "JSON 描述 → pptx 文件字节流"},
	{"POST", "/api/lib/pdf/create", "JSON 描述 → pdf 文件字节流"},
	{"POST", "/api/lib/doc/print", "Word 内容 → 打印就绪 PDF"},
	{"POST", "/api/lib/ppt/print", "幻灯片 → 打印就绪 PDF"},
	{"POST", "/api/lib/xls/print", "表格 → 打印就绪 PDF"},
	{"POST", "/api/doc/open", "打开本机文档 → UDM JSON"},
	{"POST", "/api/doc/save", "UDM JSON → 写回文件"},
	{"POST", "/api/doc/export-pdf", "文档导出 PDF"},
	{"POST", "/api/pptx/save", "幻灯片 JSON → .pptx"},
	{"GET", "/api/xlsx/read", "读取 .xlsx → JSON"},
	{"POST", "/api/fs/save", "保存到本机磁盘：{path, format?, content|document|data(base64)}"},
	{"GET", "/api/fs/read", "读本机任意文件 → base64"},
	{"GET", "/api/fs/list", "列目录内容"},
	{"DELETE", "/api/fs/delete", "删除本机文件/目录（?path=…&recursive=true）"},
	{"POST", "/api/fs/mkdir", "创建目录（含父目录）"},
	{"GET", "/api/dict/check", "拼写检查"},
	{"GET", "/api/dict/suggest", "拼写建议"},
	{"POST", "/api/dict/learn", "学习新词"},
	{"GET", "/api/SamOffice-API.md", "完整接口文档（Markdown，单文件）"},
}
