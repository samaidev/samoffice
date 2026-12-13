package api

import (
        "encoding/base64"
        "fmt"
        "io"
        "net/http"
        "os"
        "path/filepath"
        "strings"
        "time"

        "github.com/gin-gonic/gin"
        "github.com/zai/samoffice/internal/core"
        "github.com/zai/samoffice/internal/dict"
        "github.com/zai/samoffice/internal/parser"
        "github.com/zai/samoffice/internal/parser/pptx"
        "github.com/zai/samoffice/internal/parser/xlsx"
        "github.com/zai/samoffice/internal/renderer/docx"
        "github.com/zai/samoffice/internal/renderer/pdf"
)

// alias for clarity
var _ = docx.New
var _ = pdf.New

// Handler 持有所有依赖的 API handler
type Handler struct {
        Parsers *parser.Registry
        Dict    *dict.Manager
}

func New(parsers *parser.Registry, dictMgr *dict.Manager) *Handler {
        return &Handler{Parsers: parsers, Dict: dictMgr}
}

// Register 注册所有路由（无 token 版，供独立服务模式用）。
func (h *Handler) Register(r *gin.Engine) {
	h.RegisterWithToken(r, nil)
}

// RegisterWithToken 注册所有路由，并用 tokenFunc 给智能体指南拼真实 URL。
// 桌面版传隧道 token 的函数；独立服务版传 nil（指南里 token 为空）。
// 同名路由 /api/health 和 /api/SamOffice-API.md 只在这里注册一次。
func (h *Handler) RegisterWithToken(r *gin.Engine, tokenFunc func() string) {
	if tokenFunc == nil {
		tokenFunc = func() string { return "" }
	}
	r.GET("/api/health", HealthWithGuide(tokenFunc))
	RegisterAPIDocWithBase(r, tokenFunc)
	r.POST("/api/doc/open", h.openDocument)
	r.GET("/api/xlsx/read", h.readXLSXFile)
	r.POST("/api/doc/save", h.saveDocument)
	r.POST("/api/doc/export-pdf", h.exportPDF)
	// pptx 导出：接收幻灯片 JSON（与桌面版 WritePPTX binding 同一契约），
	// 内存生成 .pptx 字节返回（远程/浏览器模式下载）
	r.POST("/api/pptx/save", h.savePPTX)
	r.GET("/api/dict/check", h.spellCheck)
	r.POST("/api/dict/learn", h.learnWord)
	r.GET("/api/dict/suggest", h.suggest)
	// 本机文件保存/读取/删除（远程智能体经隧道写盘用，与桌面 Wails 绑定同一写入器）
	h.RegisterFS(r)
}

// readXLSXFile 用原生 xlsx 读取器返回 JSON（与桌面版 ReadXLSX binding 完全一致，
// 保留合并/边框/填充等全部格式），供远端/浏览器模式使用。
func (h *Handler) readXLSXFile(c *gin.Context) {
        path := c.Query("path")
        if path == "" {
                c.JSON(http.StatusBadRequest, gin.H{"error": "missing path"})
                return
        }
        abs, err := filepath.Abs(path)
        if err != nil {
                c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
                return
        }
        if _, err := os.Stat(abs); err != nil {
                c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
                return
        }
        jsonStr, err := xlsx.ReadXLSX(abs)
        if err != nil {
                c.JSON(http.StatusUnprocessableEntity, gin.H{"error": err.Error()})
                return
        }
        // 前端 readXLSX 契约：返回原始 JSON 字符串（桌面 binding 同样返回 string）
        c.String(http.StatusOK, jsonStr)
}

// openDocument 接收文件上传，返回 UDM JSON。
// 上传内容同时落盘到临时目录并回传 path：前端对 xlsx 会再调 /api/xlsx/read
// 走原生读取（与桌面版 ReadXLSX binding 同源，完整保留合并/边框/填充）。
func (h *Handler) openDocument(c *gin.Context) {
        file, err := c.FormFile("file")
        if err != nil {
                c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
                return
        }
        src, err := file.Open()
        if err != nil {
                c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
                return
        }
        defer src.Close()

        doc, warns, err := h.Parsers.ParseReader(file.Filename, src)
        if err != nil {
                c.JSON(http.StatusUnprocessableEntity, gin.H{"error": err.Error()})
                return
        }
        // 保存原始上传内容到临时目录，供 /api/xlsx/read 等按路径原生读取
        savedPath := ""
        if f2, err2 := file.Open(); err2 == nil {
                defer f2.Close()
                dir := filepath.Join(os.TempDir(), "samoffice-uploads")
                if mkErr := os.MkdirAll(dir, 0o755); mkErr == nil {
                        base := filepath.Base(file.Filename)
                        if base == "" || base == "." || base == "/" {
                                base = "upload.bin"
                        }
                        cand := filepath.Join(dir, fmt.Sprintf("%d_%s", time.Now().UnixNano(), base))
                        if out, crErr := os.Create(cand); crErr == nil {
                                if _, cpErr := io.Copy(out, f2); cpErr == nil {
                                        savedPath = cand
                                }
                                out.Close()
                        }
                }
        }
        c.JSON(http.StatusOK, gin.H{
                "document": doc,
                "warnings": warns,
                "path":     savedPath,
        })
}

// RenderToBytes 把 UDM 文档渲染为指定格式，返回字节与规范扩展名。
// format 支持: docx / doc / wps / pdf。供 HTTP 端点与本地写盘（Wails 绑定）共用。
func RenderToBytes(doc *core.Document, format string) ([]byte, string, error) {
        switch strings.ToLower(format) {
        case "docx", "wps":
                r := docx.New()
                data, err := r.Render(doc)
                if err != nil {
                        return nil, "", err
                }
                return data, "." + strings.ToLower(format), nil
        case "doc":
                // .doc 以 OOXML (docx) 内容写出：项目已有完整的 docx 双向解析/渲染
                // 能力，可保留图片、公式、脚注、表格与段落样式，避免老 RTF 导出把
                // 整篇文档格式丢弃的问题。docx 是 ZIP(PK) 容器，registry 打开端会按
                // 内容嗅探（PK 头）走 docx 解析，因此 ".doc 扩展名 + docx 内容" 在
                // SamOffice 内可正常打开且格式完整。
                r := docx.New()
                data, err := r.Render(doc)
                if err != nil {
                        return nil, "", err
                }
                return data, ".doc", nil
        case "pdf":
                r := pdf.New()
                data, err := r.Render(doc)
                if err != nil {
                        return nil, "", err
                }
                return data, ".pdf", nil
        default:
                return nil, "", fmt.Errorf("unsupported format: %s", format)
        }
}

// saveDocument 接收 UDM JSON 保存为 docx 文件并返回
func (h *Handler) saveDocument(c *gin.Context) {
        var doc core.Document
        if err := c.ShouldBindJSON(&doc); err != nil {
                c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
                return
        }

        data, _, err := RenderToBytes(&doc, "docx")
        if err != nil {
                c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
                return
        }

        filename := doc.Meta.Title
        if filename == "" {
                filename = "untitled"
        }
        c.Header("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.docx"`, filename))
        c.Data(http.StatusOK, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data)
}

// generateRTF converts UDM to a minimal RTF string that Word/WPS can open
func generateRTF(doc *core.Document) string {
        var sb strings.Builder
        sb.WriteString("{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Times New Roman;}}")
        if doc.Meta.Title != "" {
                sb.WriteString("{\\info {\\title " + doc.Meta.Title + "}}")
        }
        for _, block := range doc.Blocks {
                if block == nil {
                        continue
                }
                // Block 是 interface，需类型断言取 Inline (Paragraph/Heading)
                var inlines []core.Inline
                switch b := block.(type) {
                case *core.Paragraph:
                        inlines = b.Inline
                case core.Paragraph:
                        inlines = b.Inline
                case *core.Heading:
                        inlines = b.Inline
                case core.Heading:
                        inlines = b.Inline
                default:
                        // 其他块类型 (BulletList/Table/CodeBlock/Image) 跳过
                        sb.WriteString("\\par\n")
                        continue
                }
                for _, inline := range inlines {
                        if inline == nil {
                                continue
                        }
                        // Inline 是 interface，需类型断言取文本属性 (Text.Under 非 Underline)
                        text, bold, italic, under := "", false, false, false
                        switch in := inline.(type) {
                        case *core.Text:
                                text, bold, italic, under = in.Content, in.Bold, in.Italic, in.Under
                        case core.Text:
                                text, bold, italic, under = in.Content, in.Bold, in.Italic, in.Under
                        case *core.Hyperlink:
                                for _, ti := range in.Text {
                                        if t, ok := ti.(*core.Text); ok {
                                                text += t.Content
                                        } else if t, ok := ti.(core.Text); ok {
                                                text += t.Content
                                        }
                                }
                        case core.Hyperlink:
                                for _, ti := range in.Text {
                                        if t, ok := ti.(*core.Text); ok {
                                                text += t.Content
                                        } else if t, ok := ti.(core.Text); ok {
                                                text += t.Content
                                        }
                                }
                        default:
                                continue
                        }
                        if text == "" {
                                continue
                        }
                        if bold {
                                sb.WriteString("{\\b ")
                        }
                        if italic {
                                sb.WriteString("{\\i ")
                        }
                        if under {
                                sb.WriteString("{\\ul ")
                        }
                        // Escape RTF special chars
                        esc := strings.ReplaceAll(text, "\\", "\\\\")
                        esc = strings.ReplaceAll(esc, "{", "\\{")
                        esc = strings.ReplaceAll(esc, "}", "\\}")
                        sb.WriteString(esc)
                        if under {
                                sb.WriteString("}")
                        }
                        if italic {
                                sb.WriteString("}")
                        }
                        if bold {
                                sb.WriteString("}")
                        }
                }
                sb.WriteString("\\par\n")
        }
        sb.WriteString("}")
        return sb.String()
}

// exportPDF 接收 UDM JSON 导出为 PDF 文件
func (h *Handler) exportPDF(c *gin.Context) {        var doc core.Document
        if err := c.ShouldBindJSON(&doc); err != nil {
                c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
                return
        }

        data, _, err := RenderToBytes(&doc, "pdf")
        if err != nil {
                c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
                return
        }

        filename := doc.Meta.Title
        if filename == "" {
                filename = "untitled"
        }
        c.Header("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.pdf"`, filename))
        c.Data(http.StatusOK, "application/pdf", data)
}

// savePPTX 接收幻灯片 JSON（pageW/pageH/slides/masterShapes，与桌面版
// WritePPTX binding 同一契约），内存生成 .pptx 并返回（远程/浏览器模式导出）。
func (h *Handler) savePPTX(c *gin.Context) {
        body, err := io.ReadAll(c.Request.Body)
        if err != nil {
                c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
                return
        }
        data, err := pptx.WritePPTXBytes(string(body))
        if err != nil {
                c.JSON(http.StatusUnprocessableEntity, gin.H{"error": err.Error()})
                return
        }
        filename := c.Query("name")
        if filename == "" {
                filename = "untitled"
        }
        c.Header("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.pptx"`, filename))
        c.Data(http.StatusOK, "application/vnd.openxmlformats-officedocument.presentationml.presentation", data)
}

// spellCheck GET /api/dict/check?text=xxx&lang=en
func (h *Handler) spellCheck(c *gin.Context) {
        text := c.Query("text")
        lang := c.DefaultQuery("lang", "en")
        if h.Dict == nil {
                c.JSON(http.StatusOK, gin.H{"errors": []any{}})
                return
        }
        errs := h.Dict.SpellCheck(text, lang)
        c.JSON(http.StatusOK, gin.H{"errors": errs})
}

// learnWord POST /api/dict/learn {word, lang, source}
func (h *Handler) learnWord(c *gin.Context) {
        var req struct {
                Word   string `json:"word"`
                Lang   string `json:"lang"`
                Source string `json:"source"`
        }
        if err := c.ShouldBindJSON(&req); err != nil {
                c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
                return
        }
        if req.Source == "" {
                req.Source = "manual"
        }
        if err := h.Dict.LearnUserWord(req.Word, req.Lang, req.Source); err != nil {
                c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
                return
        }
        c.JSON(http.StatusOK, gin.H{"status": "ok"})
}

// suggest GET /api/dict/suggest?word=xxx&lang=en&n=5
func (h *Handler) suggest(c *gin.Context) {
        word := c.Query("word")
        lang := c.DefaultQuery("lang", "en")
        n := 5
        if v := c.Query("n"); v != "" {
                if i, err := parseInt(v); err == nil {
                        n = i
                }
        }
        if h.Dict == nil {
                c.JSON(http.StatusOK, gin.H{"candidates": []any{}})
                return
        }
        cands := h.Dict.Suggest(word, lang, n)
        c.JSON(http.StatusOK, gin.H{"candidates": cands})
}

// LocalFileOpen 从本地路径打开文档（仅本地模式可用）
func (h *Handler) LocalFileOpen(c *gin.Context) {
        path := c.Query("path")
        if path == "" {
                c.JSON(http.StatusBadRequest, gin.H{"error": "missing path"})
                return
        }
        abs, err := filepath.Abs(path)
        if err != nil {
                c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
                return
        }
        data, err := os.ReadFile(abs)
        if err != nil {
                c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
                return
        }
        doc, warns, err := h.Parsers.ParseBytes(abs, data)
        if err != nil {
                c.JSON(http.StatusUnprocessableEntity, gin.H{"error": err.Error()})
                return
        }
        // 文本类文件（Markdown/HTML）把原文以 base64 一并返回，
        // 前端无需再调用 readFile（网页模式下不可用），直接展示原文。
        lower := strings.ToLower(abs)
        out := gin.H{
                "document": doc,
                "warnings": warns,
                "path":     abs,
        }
        if strings.HasSuffix(lower, ".md") || strings.HasSuffix(lower, ".markdown") ||
                strings.HasSuffix(lower, ".mdx") || strings.HasSuffix(lower, ".html") ||
                strings.HasSuffix(lower, ".htm") {
                out["rawContent"] = base64.StdEncoding.EncodeToString(data)
        }
        c.JSON(http.StatusOK, out)
}

func parseInt(s string) (int, error) {
        n := 0
        for _, r := range s {
                if r < '0' || r > '9' {
                        return 0, fmt.Errorf("invalid int")
                }
                n = n*10 + int(r-'0')
        }
        return n, nil
}
