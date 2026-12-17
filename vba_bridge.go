// vba_bridge.go — VBA 宏解释器的本地桥接接口。
//
// 前端 JS 运行在 WKWebView 中，受 CORS、禁止请求头、文件系统沙箱限制；
// /api/vba/* 把 VBA 的网络访问、文件读写和文件选择对话框交给 Go 进程执行：
//
//	POST /api/vba/http    {method,url,headers,body(base64),timeoutMs} -> {status,statusText,headers,body(base64),error}
//	POST /api/vba/fs      {op,path,path2,data(base64),content,encoding,recursive,pattern} -> 通用文件操作
//	POST /api/vba/dialog  {kind: open|save|folder, defaultName, format} -> {path}
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/wailsapp/wails/v2/pkg/runtime"
	"golang.org/x/text/encoding/simplifiedchinese"
)

func (a *App) registerVbaBridge(r *gin.Engine) {
	r.POST("/api/vba/http", a.vbaHttp)
	r.POST("/api/vba/fs", a.vbaFs)
	r.POST("/api/vba/dialog", a.vbaDialog)
}

// ---------------- HTTP 代理 ----------------

type vbaHttpRequest struct {
	Method    string            `json:"method"`
	URL       string            `json:"url"`
	Headers   map[string]string `json:"headers"`
	Body      []byte            `json:"body"`
	TimeoutMs int               `json:"timeoutMs"`
}

type vbaHttpResponse struct {
	Status     int               `json:"status"`
	StatusText string            `json:"statusText"`
	Headers    map[string]string `json:"headers"`
	Body       []byte            `json:"body"`
	Error      string            `json:"error,omitempty"`
}

func (a *App) vbaHttp(c *gin.Context) {
	var req vbaHttpRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, vbaHttpResponse{Error: err.Error()})
		return
	}
	if strings.TrimSpace(req.URL) == "" {
		c.JSON(http.StatusBadRequest, vbaHttpResponse{Error: "URL 为空"})
		return
	}
	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = http.MethodGet
	}
	var body io.Reader
	if len(req.Body) > 0 {
		body = bytes.NewReader(req.Body)
	}
	httpReq, err := http.NewRequest(method, req.URL, body)
	if err != nil {
		c.JSON(http.StatusOK, vbaHttpResponse{Error: err.Error()})
		return
	}
	for k, v := range req.Headers {
		// Host 由 net/http 自行填写；其余请求头（含 User-Agent）原样透传。
		if strings.EqualFold(k, "content-length") {
			continue
		}
		httpReq.Header.Set(k, v)
	}
	if httpReq.Header.Get("User-Agent") == "" {
		httpReq.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15")
	}
	timeout := 30 * time.Second
	if req.TimeoutMs > 0 && req.TimeoutMs <= 300000 {
		timeout = time.Duration(req.TimeoutMs) * time.Millisecond
	}
	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(httpReq)
	if err != nil {
		c.JSON(http.StatusOK, vbaHttpResponse{Error: err.Error()})
		return
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		c.JSON(http.StatusOK, vbaHttpResponse{Status: resp.StatusCode, StatusText: resp.Status, Error: err.Error()})
		return
	}
	headers := make(map[string]string, len(resp.Header))
	for k, vals := range resp.Header {
		headers[strings.ToLower(k)] = strings.Join(vals, ", ")
	}
	c.JSON(http.StatusOK, vbaHttpResponse{
		Status:     resp.StatusCode,
		StatusText: resp.Status,
		Headers:    headers,
		Body:       raw,
	})
}

// ---------------- 文件操作 ----------------

type vbaFsRequest struct {
	Op        string `json:"op"`
	Path      string `json:"path"`
	Path2     string `json:"path2"`
	Data      string `json:"data"`    // base64
	Content   string `json:"content"` // 文本
	Encoding  string `json:"encoding"`
	Recursive bool   `json:"recursive"`
	Pattern   string `json:"pattern"`
}

type vbaFsEntry struct {
	Name    string `json:"name"`
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	ModTime int64  `json:"modTime"`
}

type vbaFsResponse struct {
	OK      bool         `json:"ok"`
	Error   string       `json:"error,omitempty"`
	Data    string       `json:"data,omitempty"` // base64
	Content string       `json:"content,omitempty"`
	Exists  bool         `json:"exists"`
	IsDir   bool         `json:"isDir"`
	Size    int64        `json:"size"`
	ModTime int64        `json:"modTime"`
	Name    string       `json:"name,omitempty"`
	Entries []vbaFsEntry `json:"entries,omitempty"`
	Paths   []string     `json:"paths,omitempty"`
	Path    string       `json:"path,omitempty"`
}

func vbaExpandPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if p == "~" || strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, strings.TrimPrefix(strings.TrimPrefix(p, "~"), "/"))
		}
	}
	return filepath.Clean(p)
}

func vbaNormalizeEncoding(enc string) string {
	e := strings.ToLower(strings.TrimSpace(enc))
	switch e {
	case "gb2312", "gbk", "gb18030", "cp936", "ansi":
		return "gbk"
	case "utf-16", "utf-16le", "unicode":
		return "utf-16le"
	case "utf-8", "utf8":
		return "utf-8"
	}
	return "utf-8"
}

func vbaEncodeText(text, enc string) ([]byte, error) {
	switch vbaNormalizeEncoding(enc) {
	case "gbk":
		return simplifiedchinese.GBK.NewEncoder().Bytes([]byte(text))
	case "utf-16le":
		// 手工编码 UTF-16LE（VBA Unicode 文本流）
		out := make([]byte, 0, len(text)*2+2)
		for _, r := range text {
			if r > 0xFFFF {
				r -= 0x10000
				hi := 0xD800 + (r >> 10)
				lo := 0xDC00 + (r & 0x3FF)
				out = append(out, byte(hi), byte(hi>>8), byte(lo), byte(lo>>8))
			} else {
				out = append(out, byte(r), byte(r>>8))
			}
		}
		return out, nil
	default:
		return []byte(text), nil
	}
}

func (a *App) vbaFs(c *gin.Context) {
	var req vbaFsRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, vbaFsResponse{Error: err.Error()})
		return
	}
	op := strings.ToLower(strings.TrimSpace(req.Op))
	p := vbaExpandPath(req.Path)
	if op == "encode" {
		b, err := vbaEncodeText(req.Content, req.Encoding)
		if err != nil {
			c.JSON(http.StatusOK, vbaFsResponse{Error: err.Error()})
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true, Data: base64.StdEncoding.EncodeToString(b), Size: int64(len(b))})
		return
	}
	if p == "" {
		c.JSON(http.StatusOK, vbaFsResponse{Error: "路径为空"})
		return
	}
	fail := func(err error) { c.JSON(http.StatusOK, vbaFsResponse{Error: err.Error()}) }
	switch op {
	case "read":
		b, err := os.ReadFile(p)
		if err != nil {
			fail(err)
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true, Exists: true, Data: base64.StdEncoding.EncodeToString(b), Size: int64(len(b))})
	case "write":
		raw, err := base64.StdEncoding.DecodeString(req.Data)
		if err != nil {
			fail(err)
			return
		}
		if err := os.WriteFile(p, raw, 0o644); err != nil {
			fail(err)
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true, Exists: true, Size: int64(len(raw))})
	case "writetext":
		b, err := vbaEncodeText(req.Content, req.Encoding)
		if err != nil {
			fail(err)
			return
		}
		if err := os.WriteFile(p, b, 0o644); err != nil {
			fail(err)
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true, Exists: true, Size: int64(len(b))})
	case "appendtext":
		b, err := vbaEncodeText(req.Content, req.Encoding)
		if err != nil {
			fail(err)
			return
		}
		f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			fail(err)
			return
		}
		_, werr := f.Write(b)
		cerr := f.Close()
		if werr != nil {
			fail(werr)
			return
		}
		if cerr != nil {
			fail(cerr)
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true, Exists: true})
	case "append":
		raw, err := base64.StdEncoding.DecodeString(req.Data)
		if err != nil {
			fail(err)
			return
		}
		f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			fail(err)
			return
		}
		_, werr := f.Write(raw)
		cerr := f.Close()
		if werr != nil {
			fail(werr)
			return
		}
		if cerr != nil {
			fail(cerr)
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true, Exists: true})
	case "exists", "stat":
		fi, err := os.Stat(p)
		if err != nil {
			if os.IsNotExist(err) {
				c.JSON(http.StatusOK, vbaFsResponse{OK: true, Exists: false})
				return
			}
			fail(err)
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true, Exists: true, IsDir: fi.IsDir(), Size: fi.Size(), ModTime: fi.ModTime().UnixMilli(), Name: fi.Name(), Path: p})
	case "delete":
		fi, err := os.Stat(p)
		if err != nil {
			fail(err)
			return
		}
		if fi.IsDir() {
			if req.Recursive {
				if err := os.RemoveAll(p); err != nil {
					fail(err)
					return
				}
			} else if err := os.Remove(p); err != nil {
				fail(err)
				return
			}
		} else if err := os.Remove(p); err != nil {
			fail(err)
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true})
	case "mkdir":
		if err := os.MkdirAll(p, 0o755); err != nil {
			fail(err)
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true, Exists: true})
	case "rmdir":
		if err := os.Remove(p); err != nil {
			fail(err)
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true})
	case "list":
		entries, err := os.ReadDir(p)
		if err != nil {
			fail(err)
			return
		}
		out := make([]vbaFsEntry, 0, len(entries))
		for _, e := range entries {
			fi, _ := e.Info()
			var size int64
			var mod int64
			if fi != nil {
				size = fi.Size()
				mod = fi.ModTime().UnixMilli()
			}
			out = append(out, vbaFsEntry{Name: e.Name(), IsDir: e.IsDir(), Size: size, ModTime: mod})
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true, Entries: out, Path: p})
	case "glob":
		pattern := req.Pattern
		if pattern == "" {
			pattern = "*"
		}
		full := p
		if !strings.ContainsAny(filepath.Base(p), "*?[") {
			full = filepath.Join(p, pattern)
		}
		matches, err := filepath.Glob(full)
		if err != nil {
			fail(err)
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true, Paths: matches})
	case "copy":
		p2 := vbaExpandPath(req.Path2)
		if p2 == "" {
			fail(fmt.Errorf("目标路径为空"))
			return
		}
		if err := vbaCopyPath(p, p2, req.Recursive); err != nil {
			fail(err)
			return
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true})
	case "move":
		p2 := vbaExpandPath(req.Path2)
		if p2 == "" {
			fail(fmt.Errorf("目标路径为空"))
			return
		}
		if err := os.Rename(p, p2); err != nil {
			if cerr := vbaCopyPath(p, p2, true); cerr != nil {
				fail(err)
				return
			}
			_ = os.RemoveAll(p)
		}
		c.JSON(http.StatusOK, vbaFsResponse{OK: true})
	default:
		fail(fmt.Errorf("未知文件操作: %s", op))
	}
}

func vbaCopyPath(src, dst string, recursive bool) error {
	fi, err := os.Stat(src)
	if err != nil {
		return err
	}
	if fi.IsDir() {
		if !recursive {
			return fmt.Errorf("源路径是目录")
		}
		entries, err := os.ReadDir(src)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(dst, 0o755); err != nil {
			return err
		}
		for _, e := range entries {
			if err := vbaCopyPath(filepath.Join(src, e.Name()), filepath.Join(dst, e.Name()), true); err != nil {
				return err
			}
		}
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if dir := filepath.Dir(dst); dir != "" {
		_ = os.MkdirAll(dir, 0o755)
	}
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// ---------------- 文件对话框 ----------------

type vbaDialogRequest struct {
	Kind        string `json:"kind"` // open | save | folder
	DefaultName string `json:"defaultName"`
	Format      string `json:"format"`
	Title       string `json:"title"`
}

func (a *App) vbaDialog(c *gin.Context) {
	var req vbaDialogRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"path": "", "error": err.Error()})
		return
	}
	if a.ctx == nil {
		c.JSON(http.StatusOK, gin.H{"path": "", "error": "app not started"})
		return
	}
	title := req.Title
	if title == "" {
		title = "选择文件"
	}
	var path string
	var err error
	switch strings.ToLower(req.Kind) {
	case "save":
		format := req.Format
		if format == "" {
			format = "txt"
		}
		path, err = a.SaveFileDialog(req.DefaultName, format)
	case "folder":
		path, err = runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{Title: title})
	default:
		path, err = runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
			Title: title,
			Filters: []runtime.FileFilter{
				{DisplayName: "所有文件 (*.*)", Pattern: "*.*"},
				{DisplayName: "文本文件 (*.txt;*.csv)", Pattern: "*.txt;*.csv"},
			},
		})
	}
	if err != nil {
		c.JSON(http.StatusOK, gin.H{"path": "", "error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"path": path})
}

// 保留 json 引用（错误响应格式与其余 API 一致）
var _ = json.Marshal
