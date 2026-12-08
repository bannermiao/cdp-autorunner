package ws

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// timeout 默认超时
const defaultTimeout = 30 * time.Second

// Port daemon 监听端口，由 cmd 包在启动时写入
var Port = 18765

// callSeq 给每条命令的 id 加序号，避免同一纳秒内两条命令撞 id
var callSeq uint64

type response struct {
	ID     string      `json:"id"`
	Type   string      `json:"type"`
	Result interface{} `json:"result"`
	Error  interface{} `json:"error"`
}

// unwrap 把扩展的 {ok:true,data} / {ok:false,error} 解成结果或错误
func unwrap(resp response) (interface{}, error) {
	if resp.Type == "error" {
		return nil, fmt.Errorf("%v", resp.Error)
	}
	if resultMap, ok := resp.Result.(map[string]interface{}); ok {
		if okVal, _ := resultMap["ok"].(bool); okVal {
			return resultMap["data"], nil
		}
		if errStr, hasErr := resultMap["error"]; hasErr {
			return nil, fmt.Errorf("%v", errStr)
		}
	}
	return resp.Result, nil
}

func probeDaemon() {
	c := &http.Client{Timeout: 2 * time.Second}
	if resp, err := c.Get(fmt.Sprintf("http://127.0.0.1:%d", Port)); err == nil {
		resp.Body.Close()
	}
}

// Client 常驻连接：一条 WS 承载多条命令，命令之间串行。
// 批量执行时省掉每条命令一次进程内探活 + 建连的开销。
type Client struct {
	mu   sync.Mutex
	conn *websocket.Conn
}

var (
	sharedMu sync.Mutex
	shared   *Client
)

// UseClient 让后续 Send* 复用这条连接；传 nil 恢复一次性连接
func UseClient(c *Client) {
	sharedMu.Lock()
	shared = c
	sharedMu.Unlock()
}

func sharedClient() *Client {
	sharedMu.Lock()
	defer sharedMu.Unlock()
	return shared
}

// Dial 建立常驻连接
func Dial() (*Client, error) {
	probeDaemon()
	wsURL := fmt.Sprintf("ws://127.0.0.1:%d", Port)
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		return nil, fmt.Errorf("连接 daemon 失败: %w", err)
	}
	return &Client{conn: conn}, nil
}

// Close 关闭常驻连接
func (c *Client) Close() {
	c.conn.Close()
}

// Call 在这条连接上发一条命令并等待对应回包。
// 每条命令用独立 id：上一条超时后迟到的回包会因 id 不符被跳过，不会串到下一条。
func (c *Client) Call(payload interface{}, timeout time.Duration) (interface{}, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	id := fmt.Sprintf("%d-%d", time.Now().UnixNano(), atomic.AddUint64(&callSeq, 1))
	if err := c.conn.WriteJSON(map[string]interface{}{"id": id, "code": payload}); err != nil {
		return nil, fmt.Errorf("发送命令失败: %w", err)
	}
	deadline := time.Now().Add(timeout)
	for {
		c.conn.SetReadDeadline(deadline)
		_, msg, err := c.conn.ReadMessage()
		if err != nil {
			return nil, fmt.Errorf("读取响应失败: %w", err)
		}
		var resp response
		if err := json.Unmarshal(msg, &resp); err != nil {
			continue
		}
		if resp.Type == "ack" {
			continue
		}
		// daemon 的全局错误可能不带 id，先于 id 过滤处理，避免干等到超时
		if resp.ID == "" && resp.Type == "error" {
			return nil, fmt.Errorf("%v", resp.Error)
		}
		if resp.ID != id {
			continue
		}
		return unwrap(resp)
	}
}

// send 发送命令到 daemon 并等待结果
func send(payload interface{}, timeout time.Duration) (interface{}, error) {
	// 有常驻连接时直接复用
	if c := sharedClient(); c != nil {
		return c.Call(payload, timeout)
	}

	// 先发送 HTTP 探测，唤醒可能的休眠 SW
	probeDaemon()

	wsURL := fmt.Sprintf("ws://127.0.0.1:%d", Port)

	ws, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		return nil, fmt.Errorf("连接 daemon 失败: %w", err)
	}
	defer ws.Close()

	id := fmt.Sprintf("%d", time.Now().UnixNano())

	if err := ws.WriteJSON(map[string]interface{}{
		"id":   id,
		"code": payload,
	}); err != nil {
		return nil, fmt.Errorf("发送命令失败: %w", err)
	}

	done := make(chan interface{}, 1)
	errCh := make(chan error, 1)

	go func() {
		defer func() { recover() }()
		for {
			ws.SetReadDeadline(time.Now().Add(timeout))
			_, msg, err := ws.ReadMessage()
			if err != nil {
				errCh <- fmt.Errorf("读取响应失败: %w", err)
				return
			}

			var resp response
			if err := json.Unmarshal(msg, &resp); err != nil {
				continue
			}

			if resp.Type == "ack" {
				continue
			}
			// daemon 的全局错误（如"扩展未连接"）可能不带 id —— 不能因为 id 匹配不上就丢掉，
			// 否则调用方只能干等到超时。先于 id 过滤处理，兼容旧版 daemon。
			if resp.ID == "" && resp.Type == "error" {
				errCh <- fmt.Errorf("%v", resp.Error)
				return
			}
			if resp.ID != id {
				continue
			}
			result, uerr := unwrap(resp)
			if uerr != nil {
				errCh <- uerr
				return
			}
			done <- result
			return
		}
	}()

	select {
	case result := <-done:
		return result, nil
	case err := <-errCh:
		return nil, err
	case <-time.After(timeout):
		return nil, fmt.Errorf("命令超时 (%v)", timeout)
	}
}

// SendEval 执行 JS 并返回结果
func SendEval(code string, timeout time.Duration) (interface{}, error) {
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	return send(map[string]interface{}{
		"cmd":  "exec",
		"code": code,
	}, timeout)
}

// SendExt 在扩展上下文中执行命令（可调用 chrome.debugger 等扩展 API）
// action: 命令名, params: 参数字典
func SendExt(action string, params map[string]interface{}, timeout time.Duration) (interface{}, error) {
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	payload := map[string]interface{}{
		"cmd":    "ext",
		"action": action,
	}
	for k, v := range params {
		payload[k] = v
	}
	return send(payload, timeout)
}

// SendCDP 发送 CDP 协议命令
func SendCDP(method string, params map[string]interface{}, timeout ...time.Duration) (interface{}, error) {
	t := defaultTimeout
	if len(timeout) > 0 && timeout[0] > 0 {
		t = timeout[0]
	}
	return send(map[string]interface{}{
		"cmd":    "cdp",
		"method": method,
		"params": params,
	}, t)
}

// DecodeBase64 解码 base64 字符串
func DecodeBase64(s string) ([]byte, error) {
	return base64.StdEncoding.DecodeString(s)
}
