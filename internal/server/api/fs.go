package api

// fs.go — 本机文件读写/删除 HTTP API（/api/fs/*）。
//
// 背景：桌面版的写盘能力原本只有 Wails 绑定（WriteDocument/WriteXLSX/WritePPTX/
// WriteTextFile），经 aitun 隧道访问的远程智能体只能拿到 /api/doc/save 等接口
// 返回的字节流，无法把文档真正保存/删除到这台电脑的磁盘上。本文件补齐这组端点，
// 与桌面绑定同一套渲染/写入器，行为一致：
//
//	POST   /api/fs/save    统一保存：{path, format?, content|document|data(base64)}
//	GET    /api/fs/read    读任意文件 → base64（与 ReadFile 绑定同契约）
//	GET    /api/fs/list    列目录（path 缺省为用户主目录）
//	DELETE /api/fs/delete  删除文件/目录（目录默认只删空的，recursive=true 递归）
//	POST   /api/fs/mkdir   创建目录（含父目录）
//
// 鉴权与其余 API 一致：本机直连放行；经隧道必须带 token（tunnel.Guard 中间件）。

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/zai/samoffice/internal/core"
	"github.com/zai/samoffice/internal/parser/pptx"
	"github.com/zai/samoffice/internal/parser/xlsx"
)

// RegisterFS 注册 /api/fs/* 路由。桌面版与独立服务版共用。
func (h *Handler) RegisterFS(r *gin.Engine) {
	r.POST("/api/fs/save", h.fsSave)
	r.GET("/api/fs/read", h.fsRead)
	r.GET("/api/fs/list", h.fsList)
	r.DELETE("/api/fs/delete", h.fsDelete)
	r.POST("/api/fs/delete", h.fsDelete) // 有些客户端不便发 DELETE，POST 等价
	r.POST("/api/fs/mkdir", h.fsMkdir)
}

// fsSaveRequest 是 /api/fs/save 的请求体。三种内容来源按优先级取一：
//   - data:     base64 字节（任意二进制文件，pdf/图片/已导出的 docx 等）
//   - content:  字符串（md/html/txt 原文）或 JSON 对象（见 format）
//   - document: UDM JSON（等价 content 传 UDM，方便与 /api/doc/save 同构）
//
// format 缺省按 path 扩展名推断：
//
//	.docx/.doc/.wps → UDM 渲染；.pdf → UDM 渲染 PDF（content 为 UDM 时）
//	.xlsx           → Excel 原生 JSON 写入器（保留格式/合并）
//	.pptx           → 幻灯片 JSON 写入器
//	.md/.html/.txt  → 原文写盘
//	其它 + data     → 原样字节写盘
type fsSaveRequest struct {
	Path     string          `json:"path"`
	Format   string          `json:"format"`
	Content  json.RawMessage `json:"content"`
	Document json.RawMessage `json:"document"`
	Data     string          `json:"data"`
	MkdirAll bool            `json:"mkdirAll"`
}

func (h *Handler) fsSave(c *gin.Context) {
	var req fsSaveRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if req.Path == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "missing path"})
		return
	}
	abs, err := filepath.Abs(expandHome(req.Path))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	format := strings.ToLower(strings.TrimPrefix(req.Format, "."))
	if format == "" {
		format = strings.ToLower(strings.TrimPrefix(filepath.Ext(abs), "."))
	}

	var out []byte
	switch {
	case req.Data != "":
		// base64 字节直写（允许 data:...;base64, 前缀）
		b64 := req.Data
		if i := strings.Index(b64, ";base64,"); i >= 0 && strings.HasPrefix(b64, "data:") {
			b64 = b64[i+len(";base64,"):]
		}
		out, err = base64.StdEncoding.DecodeString(b64)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid base64 data: " + err.Error()})
			return
		}
	default:
		raw := req.Content
		if len(raw) == 0 {
			raw = req.Document
		}
		if len(raw) == 0 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "missing content/document/data"})
			return
		}
		out, err = renderFSContent(format, raw)
		if err != nil {
			c.JSON(http.StatusUnprocessableEntity, gin.H{"error": err.Error()})
			return
		}
	}

	if req.MkdirAll {
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
	}
	if err := os.WriteFile(abs, out, 0o644); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "ok", "path": abs, "bytes": len(out)})
}

// renderFSContent 按 format 把 JSON/文本内容渲染成文件字节。
func renderFSContent(format string, raw json.RawMessage) ([]byte, error) {
	switch format {
	case "docx", "doc", "wps", "pdf":
		var doc core.Document
		if err := json.Unmarshal(raw, &doc); err != nil {
			return nil, fmt.Errorf("invalid UDM document: %w", err)
		}
		f := format
		if f == "" {
			f = "docx"
		}
		data, _, err := RenderToBytes(&doc, f)
		return data, err
	case "xlsx":
		return xlsx.WriteXLSXBytes(string(raw))
	case "pptx":
		return pptx.WritePPTXBytes(string(raw))
	case "md", "markdown", "html", "htm", "txt", "csv", "json", "":
		// 字符串原样写盘；JSON 对象美化序列化写盘
		var s string
		if err := json.Unmarshal(raw, &s); err == nil {
			return []byte(strings.ReplaceAll(s, "\r\n", "\n")), nil
		}
		var v any
		if err := json.Unmarshal(raw, &v); err != nil {
			return nil, fmt.Errorf("invalid content: %w", err)
		}
		return json.MarshalIndent(v, "", "  ")
	default:
		return nil, fmt.Errorf("unsupported format %q (use docx/doc/wps/pdf/xlsx/pptx/md/html/txt, or data=base64 for raw bytes)", format)
	}
}

// fsRead GET /api/fs/read?path=... → {path, size, data(base64)}
func (h *Handler) fsRead(c *gin.Context) {
	path := c.Query("path")
	if path == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "missing path"})
		return
	}
	abs, err := filepath.Abs(expandHome(path))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	fi, err := os.Stat(abs)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	if fi.IsDir() {
		c.JSON(http.StatusBadRequest, gin.H{"error": "path is a directory, use /api/fs/list"})
		return
	}
	data, err := os.ReadFile(abs)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"path": abs,
		"size": len(data),
		"data": base64.StdEncoding.EncodeToString(data),
	})
}

// fsList GET /api/fs/list?path=... → {path, entries:[{name,isDir,size,modTime}]}
func (h *Handler) fsList(c *gin.Context) {
	path := c.Query("path")
	if path == "" {
		home, _ := os.UserHomeDir()
		path = home
	}
	abs, err := filepath.Abs(expandHome(path))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	des, err := os.ReadDir(abs)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	type entry struct {
		Name    string `json:"name"`
		IsDir   bool   `json:"isDir"`
		Size    int64  `json:"size"`
		ModTime string `json:"modTime"`
	}
	entries := make([]entry, 0, len(des))
	for _, de := range des {
		e := entry{Name: de.Name(), IsDir: de.IsDir()}
		if fi, err := de.Info(); err == nil {
			e.Size = fi.Size()
			e.ModTime = fi.ModTime().Format("2006-01-02T15:04:05Z07:00")
		}
		entries = append(entries, e)
	}
	c.JSON(http.StatusOK, gin.H{"path": abs, "entries": entries})
}

// fsDelete DELETE /api/fs/delete?path=...&recursive=true
// 或 POST /api/fs/delete {path, recursive}。
// 目录默认只删空目录；recursive=true 才递归删除。禁止删除根目录/主目录本身。
func (h *Handler) fsDelete(c *gin.Context) {
	path := c.Query("path")
	recursive := c.Query("recursive") == "true"
	if path == "" {
		var req struct {
			Path      string `json:"path"`
			Recursive bool   `json:"recursive"`
		}
		if err := c.ShouldBindJSON(&req); err == nil {
			path = req.Path
			recursive = recursive || req.Recursive
		}
	}
	if path == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "missing path"})
		return
	}
	abs, err := filepath.Abs(expandHome(path))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	// 安全护栏：根目录、用户主目录、以及它们的直接父级链不允许删
	home, _ := os.UserHomeDir()
	clean := filepath.Clean(abs)
	if clean == "/" || clean == filepath.Clean(home) || clean == filepath.Dir(home) ||
		clean == "/Applications" || clean == "/System" || clean == "/usr" || clean == "/bin" || clean == "/etc" {
		c.JSON(http.StatusForbidden, gin.H{"error": "refusing to delete protected path: " + clean})
		return
	}
	fi, err := os.Stat(abs)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	if fi.IsDir() {
		if recursive {
			err = os.RemoveAll(abs)
		} else {
			err = os.Remove(abs) // 非空目录会报错，提示带 recursive
		}
	} else {
		err = os.Remove(abs)
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "ok", "deleted": abs})
}

// fsMkdir POST /api/fs/mkdir {path} → 创建目录（含父目录）
func (h *Handler) fsMkdir(c *gin.Context) {
	var req struct {
		Path string `json:"path"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Path == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "missing path"})
		return
	}
	abs, err := filepath.Abs(expandHome(req.Path))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "ok", "path": abs})
}

// expandHome 把开头的 ~ 展开为用户主目录。
func expandHome(p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, strings.TrimPrefix(strings.TrimPrefix(p, "~"), "/"))
		}
	}
	return p
}

var _ = io.Discard // 保留 io 引用（与 handler.go 风格一致，避免将来裁剪 import 时误删）