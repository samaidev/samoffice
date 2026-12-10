// Package share 提供「按文档」的公网只读 / 可编辑分享。
//
// 桌面端把当前文档的 HTML 快照推给本包（经 aitun 隧道暴露到公网），
// 每个文档生成两个互不相同的 token：
//   - 只读 token：只能打开 /s/{id}/r/{token} 查看
//   - 可编辑 token：打开 /s/{id}/w/{token}，页面可直接编辑并保存回桌面端
//
// 重新生成 token 会让旧地址立即失效。
package share

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html/template"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

// Entry 是一个被分享的文档
type Entry struct {
	ID      string    `json:"id"`
	Title   string    `json:"title"`
	HTML    string    `json:"html"`
	Version int       `json:"version"`
	Read    string    `json:"read"`
	Write   string    `json:"write"`
	Updated time.Time `json:"updated"`
}

// Info 是返回给前端的分享信息
type Info struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Version  int    `json:"version"`
	ReadURL  string `json:"readURL"`
	WriteURL string `json:"writeURL"`
}

// Update 是客户端拉取远端编辑结果
type Update struct {
	Version int    `json:"version"`
	HTML    string `json:"html"`
}

// Registry 保存所有分享中的文档。
// dataDir 非空时，快照与 token 会持久化到 dataDir/shares.json，
// 重启后旧分享地址仍然有效（否则只在内存中，进程退出即清空）。
type Registry struct {
	mu   sync.Mutex
	docs map[string]*Entry
	path string
}

func New(dataDir string) *Registry {
	r := &Registry{docs: map[string]*Entry{}}
	if dataDir != "" {
		r.path = filepath.Join(dataDir, "shares.json")
		r.loadFromDisk()
	}
	return r
}

// loadFromDisk 读取持久化的分享快照；文件缺失或损坏时按空表处理。
func (r *Registry) loadFromDisk() {
	raw, err := os.ReadFile(r.path)
	if err != nil {
		return
	}
	var docs map[string]*Entry
	if json.Unmarshal(raw, &docs) != nil {
		return
	}
	for id, e := range docs {
		if e == nil || e.ID == "" || e.Read == "" || e.Write == "" {
			continue
		}
		r.docs[id] = e
	}
}

// saveToDisk 需在持有锁时调用；先写临时文件再改名，避免写到一半留下坏文件。
func (r *Registry) saveToDisk() {
	if r.path == "" {
		return
	}
	raw, err := json.MarshalIndent(r.docs, "", "  ")
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(r.path), 0o755); err != nil {
		return
	}
	tmp := r.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, r.path)
}

func newToken(prefix string) string {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("%s%d", prefix, time.Now().UnixNano())
	}
	return prefix + hex.EncodeToString(b)
}

// Upsert 创建或更新快照；已存在时保留原 token（链接不变），并持久化到磁盘
func (r *Registry) Upsert(id, title, html string) Entry {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.docs[id]
	if !ok {
		e = &Entry{ID: id, Read: newToken("r_"), Write: newToken("w_")}
		r.docs[id] = e
	}
	e.Title = title
	if html != "" && html != e.HTML {
		e.HTML = html
		e.Version++
	}
	if e.Version == 0 {
		e.Version = 1
	}
	e.Updated = time.Now()
	r.saveToDisk()
	return *e
}

// Regenerate 重新生成两个 token（旧地址立即失效）
func (r *Registry) Regenerate(id string) (Entry, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.docs[id]
	if !ok {
		return Entry{}, false
	}
	e.Read = newToken("r_")
	e.Write = newToken("w_")
	e.Updated = time.Now()
	r.saveToDisk()
	return *e, true
}

func (r *Registry) get(id string) (Entry, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.docs[id]
	if !ok {
		return Entry{}, false
	}
	return *e, true
}

// Status 返回文档是否已分享及当前版本（不推送内容）
func (r *Registry) Status(id string) (Entry, bool) {
	return r.get(id)
}

// Updates 返回版本号大于 since 的快照内容
func (r *Registry) Updates(id string, since int) Update {
	e, ok := r.get(id)
	if !ok {
		return Update{}
	}
	if e.Version <= since {
		return Update{Version: e.Version}
	}
	return Update{Version: e.Version, HTML: e.HTML}
}

// SaveFromWeb 保存来自分享页的编辑（仅可编辑 token 允许）
func (r *Registry) saveFromWeb(id, html string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.docs[id]
	if !ok {
		return false
	}
	e.HTML = html
	e.Version++
	e.Updated = time.Now()
	r.saveToDisk()
	return true
}

// URLs 用公网基地址拼出两个「打开完整 SamOffice 编辑器」的分享地址。
func (r *Registry) URLs(id, base, apiToken string) (Info, bool) {
	e, ok := r.get(id)
	if !ok {
		return Info{}, false
	}
	base = strings.TrimRight(base, "/")
	return Info{
		ID:       e.ID,
		Title:    e.Title,
		Version:  e.Version,
		ReadURL:  buildShareOpenURL(base, apiToken, e.Read, "r"),
		WriteURL: buildShareOpenURL(base, apiToken, e.Write, "w"),
	}, true
}

// buildShareOpenURL 拼出分享打开地址（完整 SPA + token + share + mode）
func buildShareOpenURL(base, apiToken, shareToken, mode string) string {
	params := []string{}
	if apiToken != "" {
		params = append(params, "token="+apiToken)
	}
	params = append(params, "share="+shareToken)
	params = append(params, "mode="+mode)
	return base + "/?" + strings.Join(params, "&")
}

// Register 注册分享路由。分享页用自己的路径 token 鉴权，全局 token 中间件会放行 /s/。
// 新格式 /s/{r|w}/{token} 不在 URL 里暴露文档 ID（避免路径中的斜杠等字符导致路由失败）；
// 旧格式 /s/{id}/{r|w}/{token} 保留兼容。
func (r *Registry) Register(engine *gin.Engine) {
	engine.GET("/s/r/:token", r.pageByToken)
	engine.GET("/s/w/:token", r.pageByToken)
	engine.GET("/s/r/:token/data", r.dataByToken)
	engine.GET("/s/w/:token/data", r.dataByToken)
	engine.POST("/s/r/:token/save", r.saveByToken)
	engine.POST("/s/w/:token/save", r.saveByToken)
	engine.GET("/s/:id/:mode/:token", r.page)
	engine.POST("/s/:id/:mode/:token/save", r.save)
}

func (r *Registry) auth(id, mode, token string) (Entry, bool, bool) {
	e, ok := r.get(id)
	if !ok {
		return Entry{}, false, false
	}
	switch mode {
	case "r":
		return e, token == e.Read, true
	case "w":
		return e, token == e.Write, true
	}
	return Entry{}, false, false
}

// authByToken 按 token 查找（新 URL 格式不含文档 ID）
func (r *Registry) authByToken(mode, token string) (Entry, bool, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, e := range r.docs {
		if mode == "r" && e.Read == token {
			return *e, true, true
		}
		if mode == "w" && e.Write == token {
			return *e, true, true
		}
	}
	return Entry{}, false, false
}

func (r *Registry) pageByToken(c *gin.Context) {
	mode := "r"
	if strings.HasPrefix(c.Request.URL.Path, "/s/w/") {
		mode = "w"
	}
	e, valid, exists := r.authByToken(mode, c.Param("token"))
	if !exists {
		c.String(http.StatusNotFound, "分享不存在或已被关闭")
		return
	}
	if !valid {
		c.String(http.StatusForbidden, "链接已失效：请让文档所有者重新生成分享链接")
		return
	}
	editable := mode == "w"
	c.Header("Content-Type", "text/html; charset=utf-8")
	c.Header("Cache-Control", "no-store")
	data := pageData{
		Title:    e.Title,
		Body:     template.HTML(e.HTML),
		Editable: editable,
		SavePath: "/s/" + mode + "/" + c.Param("token") + "/save",
	}
	if err := pageTmpl.Execute(c.Writer, data); err != nil {
		c.String(http.StatusInternalServerError, "render: %v", err)
	}
}

func (r *Registry) saveByToken(c *gin.Context) {
	mode := "r"
	if strings.HasPrefix(c.Request.URL.Path, "/s/w/") {
		mode = "w"
	}
	_, valid, exists := r.authByToken(mode, c.Param("token"))
	if !exists || !valid {
		c.JSON(http.StatusForbidden, gin.H{"error": "invalid or expired link"})
		return
	}
	if mode != "w" {
		c.JSON(http.StatusForbidden, gin.H{"error": "read-only link"})
		return
	}
	var body struct {
		HTML string `json:"html"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	e, _, _ := r.authByToken(mode, c.Param("token"))
	if !r.saveFromWeb(e.ID, body.HTML) {
		c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"success": true})
}

// dataByToken 返回分享文档的 JSON 快照，供完整 SPA 编辑器加载
func (r *Registry) dataByToken(c *gin.Context) {
	mode := "r"
	if strings.HasPrefix(c.Request.URL.Path, "/s/w/") {
		mode = "w"
	}
	e, valid, exists := r.authByToken(mode, c.Param("token"))
	if !exists {
		c.JSON(http.StatusNotFound, gin.H{"error": "分享不存在或已被关闭"})
		return
	}
	if !valid {
		c.JSON(http.StatusForbidden, gin.H{"error": "链接已失效"})
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{
		"id":       e.ID,
		"title":    e.Title,
		"html":     e.HTML,
		"version":  e.Version,
		"mode":     mode,
		"editable": mode == "w",
	})
}

func (r *Registry) page(c *gin.Context) {
	e, valid, exists := r.auth(c.Param("id"), c.Param("mode"), c.Param("token"))
	if !exists {
		c.String(http.StatusNotFound, "分享不存在或已被关闭")
		return
	}
	if !valid {
		c.String(http.StatusForbidden, "链接已失效：请让文档所有者重新生成分享链接")
		return
	}
	editable := c.Param("mode") == "w"
	c.Header("Content-Type", "text/html; charset=utf-8")
	c.Header("Cache-Control", "no-store")
	data := pageData{
		Title:    e.Title,
		Body:     template.HTML(e.HTML),
		Editable: editable,
		SavePath: "/s/" + c.Param("mode") + "/" + c.Param("token") + "/save",
	}
	if err := pageTmpl.Execute(c.Writer, data); err != nil {
		c.String(http.StatusInternalServerError, "render: %v", err)
	}
}

type pageData struct {
	Title    string
	Body     template.HTML
	Editable bool
	SavePath string
}

func (r *Registry) save(c *gin.Context) {
	_, valid, exists := r.auth(c.Param("id"), c.Param("mode"), c.Param("token"))
	if !exists || !valid {
		c.JSON(http.StatusForbidden, gin.H{"error": "invalid or expired link"})
		return
	}
	if c.Param("mode") != "w" {
		c.JSON(http.StatusForbidden, gin.H{"error": "read-only link"})
		return
	}
	var body struct {
		HTML string `json:"html"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if !r.saveFromWeb(c.Param("id"), body.HTML) {
		c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"success": true})
}

var pageTmpl = template.Must(template.New("share").Parse(pageHTML))

const pageHTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=3">
<title>{{.Title}}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 0 16px 96px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", serif;
    line-height: 1.75; font-size: 16px;
    background: #f4f5f7; color: #1f2937;
  }
  header {
    position: sticky; top: 0; z-index: 9; display: flex; align-items: center; gap: 8px;
    padding: 12px 0; margin: 0 -16px 8px; padding-left: 16px; padding-right: 16px;
    background: rgba(244,245,247,.94); backdrop-filter: blur(8px);
    border-bottom: 1px solid #e5e7eb; font-size: 13px; color: #6b7280;
  }
  header b { color: #111827; font-size: 14px; font-weight: 600; }
  .badge { margin-left: auto; font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #eef2ff; color: #4f46e5; }
  .badge.edit { background: #dcfce7; color: #15803d; }
  #doc {
    max-width: 820px; margin: 0 auto; background: #fff; border-radius: 10px;
    padding: 28px 24px; box-shadow: 0 2px 16px rgba(15,23,42,.08);
    min-height: 55vh;
  }
  #doc:focus { outline: 2px solid #4f46e5; outline-offset: 2px; }
  #doc h1 { font-size: 1.7em; } #doc h2 { font-size: 1.4em; } #doc h3 { font-size: 1.2em; }
  #doc img { max-width: 100%; height: auto; }
  #doc table { border-collapse: collapse; width: 100%; margin: 12px 0; }
  #doc td, #doc th { border: 1px solid #cbd5e1; padding: 6px 8px; }
  #doc blockquote { margin: 12px 0; padding: 4px 14px; border-left: 4px solid #c7d2fe; color: #475569; }
  #doc pre { background: #0f172a; color: #e2e8f0; padding: 12px; border-radius: 8px; overflow: auto; }
  #doc a { color: #4f46e5; }
  footer {
    position: fixed; left: 0; right: 0; bottom: 0; display: flex; align-items: center; gap: 10px;
    padding: 10px 16px; background: rgba(255,255,255,.96); border-top: 1px solid #e5e7eb;
    font-size: 12px; color: #6b7280;
  }
  button {
    margin-left: auto; border: none; border-radius: 8px; padding: 9px 18px; font-size: 14px;
    font-weight: 600; color: #fff; background: #4f46e5; cursor: pointer;
  }
  button:disabled { opacity: .55; cursor: default; }
  @media (prefers-color-scheme: dark) {
    body { background: #0f172a; color: #e2e8f0; }
    header { background: rgba(15,23,42,.92); border-color: #1e293b; color: #94a3b8; }
    header b { color: #f1f5f9; }
    #doc { background: #1e293b; box-shadow: none; }
    #doc td, #doc th { border-color: #475569; }
    #doc blockquote { color: #cbd5e1; }
    footer { background: rgba(15,23,42,.96); border-color: #1e293b; }
  }
</style>
</head>
<body>
<header>
  <b>{{.Title}}</b>
  {{if .Editable}}<span class="badge edit">可编辑分享</span>{{else}}<span class="badge">只读分享</span>{{end}}
  <span style="margin-left:auto;font-size:11px">SamOffice · aitun.cc</span>
</header>
<article id="doc" {{if .Editable}}contenteditable="true" spellcheck="false"{{end}}>{{.Body}}</article>
{{if .Editable}}
<footer>
  <span id="msg">修改后点右侧按钮保存到原文档</span>
  <button id="save" data-path="{{.SavePath}}">保存</button>
</footer>
<script>
(function(){
  var doc = document.getElementById('doc');
  var btn = document.getElementById('save');
  var msg = document.getElementById('msg');
  btn.addEventListener('click', function(){
    btn.disabled = true; msg.textContent = '正在保存…';
    fetch(btn.dataset.path, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({html: doc.innerHTML})
    }).then(function(r){
      if (!r.ok) throw new Error('HTTP ' + r.status);
      msg.textContent = '已保存，桌面端会自动同步';
      setTimeout(function(){ msg.textContent = '修改后点右侧按钮保存到原文档'; }, 4000);
    }).catch(function(e){
      msg.textContent = '保存失败：' + e.message;
    }).then(function(){ btn.disabled = false; });
  });
})();
</script>
{{else}}
<footer><span style="margin-left:auto">只读分享 · 如需编辑请向文档所有者索取可编辑链接</span></footer>
{{end}}
</body>
</html>`
