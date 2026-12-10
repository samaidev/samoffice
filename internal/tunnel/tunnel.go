// Package tunnel 负责通过 aitun.cc 的临时代理服务把本机 SamOffice HTTP 接口暴露到公网。
//
// 组成：
//   - 常驻状态（是否启用 + API 鉴权 token）持久化到 ~/.samoffice/tunnel.json，
//     应用下次启动时按上次的状态自动恢复。
//   - 启用时拉起本机的 aitun 客户端（aitun / aitun-client）代理内嵌 HTTP 端口，
//     解析它输出的 https://aitun.cc/<code> 公网地址。
//   - Guard() 对「经隧道路由进来的请求」强制校验 token —— 公网地址本身可被任何人
//     访问，只有带上 ?token=... 才能操作文档。
package tunnel

import (
	"bufio"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

// Info 是暴露给前端的隧道状态
type Info struct {
	Enabled bool   `json:"enabled"`
	Running bool   `json:"running"`
	URL     string `json:"url"`     // 公网基地址，如 https://aitun.cc/ABC123
	AuthURL string `json:"authURL"` // 带 token 的鉴权地址
	Token   string `json:"token"`
	Binary  bool   `json:"binary"` // 本机是否找到 aitun 客户端
	Error   string `json:"error"`
}

type state struct {
	Enabled  bool   `json:"enabled"`
	APIToken string `json:"apiToken"`
}

// Manager 管理 aitun 隧道子进程与鉴权 token
type Manager struct {
	mu        sync.Mutex
	dataDir   string
	statePath string
	pidPath   string
	port      int
	enabled   bool
	token     string
	url       string
	errMsg    string
	cmd       *exec.Cmd
	gen       int // 每次启动递增，用于丢弃上一轮进程的输出
	stopping  bool
}

// New 创建管理器并读取上次的状态
func New(dataDir string) *Manager {
	m := &Manager{
		dataDir:   dataDir,
		statePath: filepath.Join(dataDir, "tunnel.json"),
		pidPath:   filepath.Join(dataDir, "aitun.pid"),
	}
	m.load()
	if m.token == "" {
		m.token = newToken()
		m.save()
	}
	return m
}

func newToken() string {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("sam_%d", time.Now().UnixNano())
	}
	return "sam_" + hex.EncodeToString(buf)
}

func (m *Manager) load() {
	raw, err := os.ReadFile(m.statePath)
	if err != nil {
		return
	}
	var s state
	if json.Unmarshal(raw, &s) == nil {
		m.enabled = s.Enabled
		m.token = s.APIToken
	}
}

// save 需在持有锁时调用
func (m *Manager) save() {
	_ = os.MkdirAll(m.dataDir, 0o755)
	raw, err := json.MarshalIndent(state{Enabled: m.enabled, APIToken: m.token}, "", "  ")
	if err != nil {
		return
	}
	_ = os.WriteFile(m.statePath, raw, 0o600)
}

// Token 返回 API 鉴权 token（隧道公网访问必须携带）
func (m *Manager) Token() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.token
}

// EnabledOnStart 表示上次退出时隧道处于启用状态
func (m *Manager) EnabledOnStart() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.enabled
}

// Status 返回当前状态
func (m *Manager) Status() Info {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.infoLocked()
}

func (m *Manager) infoLocked() Info {
	info := Info{
		Enabled: m.enabled,
		Running: m.cmd != nil,
		URL:     m.url,
		Token:   m.token,
		Error:   m.errMsg,
		Binary:  true,
	}
	if _, err := findBinary(); err != nil {
		info.Binary = false
		if info.Error == "" {
			info.Error = err.Error()
		}
	}
	if info.URL != "" {
		if strings.Contains(info.URL, "?") {
			info.AuthURL = info.URL + "&token=" + m.token
		} else {
			info.AuthURL = info.URL + "?token=" + m.token
		}
	}
	return info
}

// RegenerateToken 换一个新的 API token：旧 token（含已发出的分享地址）立即失效
func (m *Manager) RegenerateToken() Info {
	m.mu.Lock()
	m.token = newToken()
	m.save()
	info := m.infoLocked()
	m.mu.Unlock()
	return info
}

// Start 启动隧道（并把「启用」状态持久化）
func (m *Manager) Start(port int) Info {
	m.mu.Lock()
	m.port = port
	m.enabled = true
	m.errMsg = ""
	m.save()
	if m.cmd != nil {
		info := m.infoLocked()
		m.mu.Unlock()
		return info
	}

	// 清理上一次遗留的 aitun 子进程（异常退出时可能残留，导致新实例进入 standby 而拿不到 URL）
	if raw, err := os.ReadFile(m.pidPath); err == nil {
		if pid, err := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil && pid > 0 {
			if proc, err := os.FindProcess(pid); err == nil {
				_ = proc.Kill()
				_, _ = proc.Wait()
			}
		}
	}
	_ = os.Remove(m.pidPath)
	// 清理残留的锁文件
	home := filepath.Join(m.dataDir, "aitun-home")
	for _, pat := range []string{"tunnel-*.lock"} {
		matches, _ := filepath.Glob(filepath.Join(home, pat))
		for _, f := range matches {
			_ = os.Remove(f)
		}
	}

	bin, err := findBinary()
	if err != nil {
		m.errMsg = err.Error()
		info := m.infoLocked()
		m.mu.Unlock()
		return info
	}

	_ = os.MkdirAll(home, 0o700)

	cmd := exec.Command(bin, "-p", strconv.Itoa(port), "-no-p2p")
	// GUI 启动时 PATH 可能不完整，显式把常见目录加上，避免子进程找不到依赖
	pathEnv := os.Getenv("PATH")
	extra := []string{"/usr/local/bin", "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/bin", "/bin"}
	if home != "" {
		extra = append(extra, filepath.Join(home, "bin"), filepath.Join(home, ".local", "bin"), filepath.Join(home, ".samcommand"))
	}
	cmd.Env = append(os.Environ(),
		"HOME="+home,
		"USERPROFILE="+home,
		"PATH="+strings.Join(append(extra, pathEnv), string(os.PathListSeparator)),
	)
	pr, pw, err := os.Pipe()
	if err != nil {
		m.errMsg = "无法创建管道: " + err.Error()
		info := m.infoLocked()
		m.mu.Unlock()
		return info
	}
	cmd.Stdout = pw
	cmd.Stderr = pw
	if err := cmd.Start(); err != nil {
		pw.Close()
		pr.Close()
		m.errMsg = "启动 aitun 客户端失败: " + err.Error()
		info := m.infoLocked()
		m.mu.Unlock()
		return info
	}
	pw.Close()
	m.cmd = cmd
	_ = os.WriteFile(m.pidPath, []byte(strconv.Itoa(cmd.Process.Pid)), 0o600)
	m.gen++
	gen := m.gen
	m.url = ""
	m.mu.Unlock()

	go m.readOutput(pr, gen)
	go func() {
		err := cmd.Wait()
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.gen != gen {
			return
		}
		m.cmd = nil
		m.url = ""
		_ = os.Remove(m.pidPath)
		if !m.stopping && err != nil {
			if m.errMsg == "" {
				m.errMsg = "隧道进程已退出: " + err.Error()
			}
		}
	}()

	// 等公网地址（最多 30s）
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		m.mu.Lock()
		url := m.url
		errMsg := m.errMsg
		alive := m.cmd != nil
		m.mu.Unlock()
		if url != "" || errMsg != "" || !alive {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	return m.Status()
}

func (m *Manager) readOutput(r *os.File, gen int) {
	defer r.Close()
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		line := sc.Text()
		if i := strings.Index(line, "Proxy URL:"); i >= 0 {
			u := strings.TrimSpace(line[i+len("Proxy URL:"):])
			if strings.HasPrefix(u, "http") {
				m.mu.Lock()
				if m.gen == gen {
					m.url = strings.TrimRight(u, "/")
					m.errMsg = ""
				}
				m.mu.Unlock()
			}
			continue
		}
		if strings.Contains(line, "[Standby]") && strings.Contains(line, "already running") {
			m.mu.Lock()
			if m.gen == gen && m.url == "" {
				m.errMsg = "已有残留的 aitun 隧道进程占用同一通道，正在清理；请稍后重新开启"
			}
			m.mu.Unlock()
			continue
		}
		if j := strings.Index(line, "Error:"); j >= 0 {
			msg := strings.TrimSpace(line[j+len("Error:"):])
			m.mu.Lock()
			if m.gen == gen && m.url == "" {
				m.errMsg = msg
			}
			m.mu.Unlock()
		}
	}
}

// Stop 停止隧道（并把「启用」状态持久化）
func (m *Manager) Stop() Info {
	m.mu.Lock()
	m.enabled = false
	m.stopping = true
	cmd := m.cmd
	m.cmd = nil
	m.url = ""
	m.errMsg = ""
	m.save()
	m.mu.Unlock()

	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	}
	_ = os.Remove(m.pidPath)
	m.mu.Lock()
	m.stopping = false
	m.mu.Unlock()
	return m.Status()
}

// 常见安装位置：PATH（pip / 安装脚本）、可执行文件同目录、macOS App 资源目录、
// 以及 GUI 启动时 PATH 不包含的常见用户/系统目录（~/.local/bin、Homebrew 等）。
func findBinary() (string, error) {
	if p := os.Getenv("SAMOFFICE_AITUN_BIN"); p != "" {
		if _, err := os.Stat(p); err == nil {
			return p, nil
		}
	}
	for _, name := range []string{"aitun", "aitun-client"} {
		if p, err := exec.LookPath(name); err == nil {
			return p, nil
		}
	}
	home, _ := os.UserHomeDir()
	var dirs []string
	if exe, err := os.Executable(); err == nil {
		d := filepath.Dir(exe)
		dirs = append(dirs, d, filepath.Join(d, "..", "Resources"), filepath.Join(d, "..", "MacOS"))
	}
	dirs = append(dirs,
		"/usr/local/bin",
		"/opt/homebrew/bin",
		"/opt/homebrew/sbin",
		"/usr/bin",
		"/bin",
	)
	if home != "" {
		dirs = append(dirs,
			filepath.Join(home, "bin"),
			filepath.Join(home, ".local", "bin"),
			filepath.Join(home, ".samcommand"),
			filepath.Join(home, ".cargo", "bin"),
		)
	}
	if pathEnv := os.Getenv("PATH"); pathEnv != "" {
		dirs = append(dirs, filepath.SplitList(pathEnv)...)
	}
	names := []string{"aitun-client", "aitun", "aitun-client-darwin-amd64", "aitun-client-darwin-arm64", "aitun-client-windows-amd64.exe"}
	for _, d := range dirs {
		for _, n := range names {
			p := filepath.Join(d, n)
			if st, err := os.Stat(p); err == nil && !st.IsDir() {
				return p, nil
			}
		}
	}
	return "", fmt.Errorf("未找到 aitun 客户端：请先安装（pip install aitun）或设置环境变量 SAMOFFICE_AITUN_BIN")
}

// RestartIfEnabled 供启动后自动恢复上次状态
func (m *Manager) RestartIfEnabled(port int) {
	if !m.EnabledOnStart() {
		return
	}
	m.Start(port)
}

// Guard 是 gin 中间件：来自隧道的请求必须带正确 token。
// 本机直连（桌面 WebView / 本机 curl）不受影响。
func (m *Manager) Guard() gin.HandlerFunc {
	return func(c *gin.Context) {
		// 文档分享页用自己的路径 token 鉴权（/s/{id}/{r|w}/{token}）
		if strings.HasPrefix(c.Request.URL.Path, "/s/") {
			c.Next()
			return
		}
		if !needsToken(c.Request) {
			c.Next()
			return
		}
		token := c.Query("token")
		fromQuery := token != ""
		if token == "" {
			token = c.GetHeader("X-Samoffice-Token")
		}
		if token == "" {
			if auth := c.GetHeader("Authorization"); strings.HasPrefix(auth, "Bearer ") {
				token = strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
			}
		}
		if token == "" {
			if ck, err := c.Cookie("samoffice_token"); err == nil {
				token = ck
			}
		}
		want := m.Token()
		if want != "" && subtle.ConstantTimeCompare([]byte(token), []byte(want)) == 1 {
			// 首次通过 URL token 访问时写入 cookie，后续静态资源/API 请求自动带上
			if fromQuery {
				c.SetSameSite(http.SameSiteLaxMode)
				c.SetCookie("samoffice_token", want, 7*24*3600, "/", "", false, true)
			}
			c.Next()
			return
		}
		c.Header("WWW-Authenticate", `Bearer realm="SamOffice"`)
		c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
			"error":   "unauthorized",
			"message": "公网访问需要在地址后附带 ?token=<鉴权 token>（或在 X-Samoffice-Token 头中提供）",
			"example": "/api/health?token=" + want,
		})
	}
}

// 隧道转发进来的请求会带 X-Forwarded-For / X-Real-Ip；本机直连没有。
func needsToken(r *http.Request) bool {
	if r.Header.Get("X-Forwarded-For") != "" || r.Header.Get("X-Real-Ip") != "" {
		return true
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return true
	}
	return !ip.IsLoopback()
}
