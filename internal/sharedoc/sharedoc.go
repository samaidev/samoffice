// Package sharedoc 保存「人机共用的当前文档」。
//
// 智能体和真人打开的是同一份文档：
//   - 智能体调 POST /api/shared/session 写新内容，真人在界面立刻看到；
//   - 真人在界面里改完，界面每 2 秒 PUT 一次，智能体 GET 读到的也是最新内容。
//
// 文档格式（kind 字段）：
//   - docx：Word。content 是 UDM JSON（结构见 SamOffice-API.md 第 7 节）。
//   - xlsx：表格。content 是 {sheets:[{name,cells:{A1 或 行-列:{value,...}},colWidths,freeze}]}。
//   - pptx：演示文稿。content 是 {pageW,pageH,slides:[{title,content,bg,shapes,...}]}。
//   - pdf：只读预览。content 是 base64 编码的 PDF 字节（几百 KB 以内），界面只显示不编辑。
//   - md：Markdown 纯文本。content 直接是文本。
//   - html：HTML 纯文本。content 直接是文本。
//
// 版本号（version）：每次内容变化 +1。界面轮询时带上次版本号，
// 服务器只在内容变了时才返回新内容，省流量。
package sharedoc

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

// Session 是一份共用文档的全部状态。
type Session struct {
	ID        string          `json:"id"`
	Kind      string          `json:"kind"` // docx/xlsx/pptx/md/html/pdf
	Title     string          `json:"title"`
	Content   json.RawMessage `json:"content"`
	Version   int             `json:"version"`
	UpdatedAt time.Time       `json:"updated_at"`
	UpdatedBy string          `json:"updated_by"` // agent 或 user
}

// Registry 保存当前共用文档。只保存一份，重启后从文件恢复。
type Registry struct {
	mu     sync.Mutex
	cur    *Session
	path   string
	hbMu   sync.Mutex
	hbSeen time.Time
	hbTok  string
	hbKind string
	hbTit  string
}

// New 新建共用文档区。dataDir 非空时把当前文档存到 dataDir/shared-session.json，重启可恢复。
func New(dataDir string) *Registry {
	r := &Registry{}
	if dataDir != "" {
		r.path = filepath.Join(dataDir, "shared-session.json")
		r.loadFromDisk()
	}
	return r
}

func (r *Registry) loadFromDisk() {
	raw, err := os.ReadFile(r.path)
	if err != nil {
		return
	}
	var s Session
	if json.Unmarshal(raw, &s) != nil || s.ID == "" {
		return
	}
	r.cur = &s
}

func (r *Registry) saveLocked() {
	if r.path == "" || r.cur == nil {
		return
	}
	raw, err := json.MarshalIndent(r.cur, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(r.path), 0o755)
	tmp := r.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, r.path)
}

// Get 返回当前共用文档的副本。
func (r *Registry) Get() (Session, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.cur == nil {
		return Session{}, false
	}
	return *r.cur, true
}

// Put 写入新内容。content 为空时保持原内容不变（只改标题时可用）。
// version 每次内容变化 +1；标题变化但内容没变时版本不变。
func (r *Registry) Put(kind, title string, content json.RawMessage, by string) Session {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.cur == nil {
		r.cur = &Session{ID: newID(), Version: 0}
	}
	if kind != "" {
		r.cur.Kind = kind
	}
	if title != "" {
		r.cur.Title = title
	}
	if len(content) > 0 && string(content) != string(r.cur.Content) {
		r.cur.Content = content
		r.cur.Version++
	}
	if by == "" {
		by = "agent"
	}
	r.cur.UpdatedBy = by
	r.cur.UpdatedAt = time.Now()
	r.saveLocked()
	return *r.cur
}

// Register 注册全部共用文档路由。
// base 是按请求算的基地址（拼打开页面链接时用）。
// apiTokenFunc 返回当前隧道 token（独立服务版返回空）。
func (r *Registry) Register(engine *gin.Engine, base func(*gin.Context) string, apiTokenFunc func() string) {
	if base == nil {
		base = func(c *gin.Context) string { return "" }
	}
	if apiTokenFunc == nil {
		apiTokenFunc = func() string { return "" }
	}

	// 智能体读当前共用文档。带 ?since=<上次版本号> 时，版本没变就只回版本号。
	engine.GET("/api/shared/session", func(c *gin.Context) {
		s, ok := r.Get()
		if !ok {
			c.JSON(http.StatusNotFound, gin.H{"error": "尚无共用文档：请先 POST /api/shared/session 创建"})
			return
		}
		since := 0
		fmt.Sscanf(c.Query("since"), "%d", &since)
		if since > 0 && since >= s.Version {
			c.JSON(http.StatusOK, gin.H{
				"id": s.ID, "kind": s.Kind, "title": s.Title,
				"version": s.Version, "updated_by": s.UpdatedBy, "unchanged": true,
			})
			return
		}
		c.JSON(http.StatusOK, s)
	})

	// 智能体或界面写入。kind/title/content，updated_by 不填默认 agent。
	engine.POST("/api/shared/session", r.writeHandler(base, apiTokenFunc))
	engine.PUT("/api/shared/session", r.writeHandler(base, apiTokenFunc))

	// 界面轮询：报到 + 拉新版本。内容变了才带 content，省流量。
	engine.POST("/api/shared/heartbeat", r.heartbeatHandler())
}

// writeHandler 处理 POST/PUT /api/shared/session。
func (r *Registry) writeHandler(base func(*gin.Context) string, apiTokenFunc func() string) gin.HandlerFunc {
	return func(c *gin.Context) {
		var req struct {
			Kind      string          `json:"kind"`
			Title     string          `json:"title"`
			Content   json.RawMessage `json:"content"`
			UpdatedBy string          `json:"updated_by"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		if req.Kind == "" {
			req.Kind = "docx"
		}
		s := r.Put(req.Kind, req.Title, req.Content, req.UpdatedBy)
		b := strings.TrimRight(base(c), "/")
		tok := apiTokenFunc()
		openURL := b + "/?shared=1"
		if tok != "" {
			openURL = b + "/?token=" + tok + "&shared=1"
		}
		c.JSON(http.StatusOK, gin.H{
			"id": s.ID, "kind": s.Kind, "title": s.Title, "version": s.Version,
			"updated_by": s.UpdatedBy,
			"next":       "真人界面会自动打开这份文档（每 2 秒同步）。你不用下载任何文件，也不要把二进制返回给真人。",
			"shared_url": openURL,
		})
	}
}

// heartbeatHandler 处理界面轮询：登记在线，版本变了才带回新内容。
func (r *Registry) heartbeatHandler() gin.HandlerFunc {
	return func(c *gin.Context) {
		var req struct {
			Since int    `json:"since"`
			Kind  string `json:"kind"`
			Title string `json:"title"`
			Token string `json:"token"`
		}
		_ = c.ShouldBindJSON(&req)
		if req.Token == "" {
			b := make([]byte, 8)
			_, _ = rand.Read(b)
			req.Token = hex.EncodeToString(b)
		}
		r.hbMu.Lock()
		r.hbSeen = time.Now()
		r.hbTok = req.Token
		r.hbKind = req.Kind
		r.hbTit = req.Title
		r.hbMu.Unlock()

		s, ok := r.Get()
		if !ok {
			c.JSON(http.StatusOK, gin.H{"exists": false, "token": req.Token})
			return
		}
		resp := gin.H{
			"exists": true, "id": s.ID, "kind": s.Kind, "title": s.Title,
			"version": s.Version, "updated_by": s.UpdatedBy, "token": req.Token,
		}
		if req.Since < s.Version {
			resp["content"] = s.Content
			resp["changed"] = true
		} else {
			resp["changed"] = false
		}
		c.JSON(http.StatusOK, resp)
	}
}

// StatusHandler 给智能体看的在线状态：GET /api/shared/status。
// 智能体写文档前调一次，就知道真人界面开着没有、当前在哪份文档上。
func (r *Registry) StatusHandler() gin.HandlerFunc {
	return func(c *gin.Context) {
		s, ok := r.Get()
		r.hbMu.Lock()
		online := time.Since(r.hbSeen) < 10*time.Second && r.hbSeen.Year() > 1
		kind, tit := r.hbKind, r.hbTit
		r.hbMu.Unlock()
		out := gin.H{
			"human_online": online,
			"human_kind":   kind,
			"human_title":  tit,
			"exists":       ok,
		}
		if ok {
			out["id"] = s.ID
			out["kind"] = s.Kind
			out["title"] = s.Title
			out["version"] = s.Version
			out["updated_by"] = s.UpdatedBy
			out["updated_at"] = s.UpdatedAt
		}
		c.JSON(http.StatusOK, out)
	}
}

func newID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("s%d", time.Now().UnixNano())
	}
	return "s_" + hex.EncodeToString(b)
}
