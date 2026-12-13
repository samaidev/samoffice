package api

import (
	_ "embed"
	"fmt"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
)

// AgentHint 是给智能体读的一小段说明：放在响应最前面，真人在浏览器里看不到。
// 智能体直接读 HTTP 响应文本时，第一眼就看到这段，不用再去页面里找 API。
// 它只是一段普通文字，不带任何标记，任何读到响应的人都看得懂。
// 灵感来源: https://github.com/jack1e0/skill-website — 网页顶部放给 AI 看的说明。

//go:embed samoffice-api.md
var apiDocMarkdown string

// AgentGuide 给 GET /api/health 的响应加一段智能体说明。
// 原来的字段 {"status":"ok"} 不变，只多加一个 agent_guide 字段。
const AgentGuide = "SamOffice API 已就绪。先拉这份完整接口文档再调 API: GET {base}/api/SamOffice-API.md?token={token}（本机直连不用 token）。创建文档: POST {base}/api/lib/doc/create（docx）、/api/lib/xls/create（xlsx）、/api/lib/ppt/create（pptx）、/api/lib/pdf/create（pdf）。{base} 是你请求用的基地址，如 https://aitun.cc/XYZ123；{token} 是你打开这个地址时用的 token。"

// AgentGuideMarkdown 是写在 Markdown 文档最前面的一段，同样给智能体看。
const AgentGuideMarkdown = "> 智能体指南：本地址就是 API 服务器。先读下面的接口文档，再调用它创建或编辑文档。基地址 = 你请求本页面时用的地址（例如 https://aitun.cc/XYZ123），token = 你打开 URL 时带的 ?token= 值。没有 token 时先调 GET {base}/api/health?token={token} 验证连通。完整示例: GET {base}/api/lib/examples?token={token}。不要猜接口路径，全部路径和 JSON 格式都在这份文档里。\n\n---\n\n"

// APIDocMarkdown 返回加了智能体指南头部的完整 API 文档。
// 桌面版和独立服务版共用这一份，放在最前面。
func APIDocMarkdown() string {
	return AgentGuideMarkdown + apiDocMarkdown
}

// fillGuide 把模板里的 {base} / {token} 换成这次请求的真实值。
func fillGuide(c *gin.Context, token string) string {
	base := requestBase(c)
	s := AgentGuide
	s = strings.ReplaceAll(s, "{base}", base)
	s = strings.ReplaceAll(s, "{token}", token)
	return s
}

// requestBase 按这次请求算出 API 基地址。
// 走了隧道就用公网地址，本地直连就用 127.0.0.1:端口。
// 隧道进来的请求带 X-Forwarded-For / X-Real-Ip 头。
func requestBase(c *gin.Context) string {
	if c.GetHeader("X-Forwarded-For") != "" || c.GetHeader("X-Real-Ip") != "" {
		if proto := c.GetHeader("X-Forwarded-Proto"); proto != "" {
			return proto + "://" + c.Request.Host
		}
		if c.Request.TLS != nil {
			return "https://" + c.Request.Host
		}
		return "http://" + c.Request.Host
	}
	return "http://" + c.Request.Host
}

// HealthWithGuide 是桌面版和独立服务版共用的健康检查。
// 响应里固定带 agent_guide，智能体调一次就知道完整文档在哪。
// tokenFunc 返回当前 token；桌面版传隧道 token，独立服务版传空。
func HealthWithGuide(tokenFunc func() string) gin.HandlerFunc {
	if tokenFunc == nil {
		tokenFunc = func() string { return "" }
	}
	return func(c *gin.Context) {
		token := tokenFunc()
		c.JSON(http.StatusOK, gin.H{
			"status":       "ok",
			"agent_guide":  fillGuide(c, token),
			"api_doc":      fmt.Sprintf("%s/api/SamOffice-API.md?token=%s", requestBase(c), token),
			"browser_ui":   requestBase(c) + "/",
			"note":         "你已经连上 SamOffice API 了。先拉 api_doc 读完整文档，再创建/编辑文档。浏览器界面在 browser_ui，API 调用不要用浏览器界面。",
		})
	}
}

// RegisterAPIDoc 注册 Markdown 文档下载。
// 桌面版和独立服务版都调用这个，保证两边给智能体的文档一样。
// tokenFunc 返回当前 token；独立服务版没有 token 就返回空字符串。
func RegisterAPIDocWithBase(r *gin.Engine, tokenFunc func() string) {
	doc := func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		c.Header("Content-Type", "text/markdown; charset=utf-8")
		tok := tokenFunc()
		c.Header("X-SamOffice-Agent-Guide", "GET /api/health first, then GET "+requestBase(c)+"/api/SamOffice-API.md?token="+tok)
		body := APIDocMarkdown()
		body = strings.ReplaceAll(body, "{base}", requestBase(c))
		body = strings.ReplaceAll(body, "{token}", tok)
		c.Data(http.StatusOK, "text/markdown; charset=utf-8", []byte(body))
	}
	r.GET("/api/SamOffice-API.md", doc)
	r.GET("/SamOffice-API.md", doc)
}

// RegisterAPIDoc 是旧名别名，新代码用 RegisterAPIDocWithBase。
func RegisterAPIDoc(r *gin.Engine, tokenFunc func() string) { RegisterAPIDocWithBase(r, tokenFunc) }
