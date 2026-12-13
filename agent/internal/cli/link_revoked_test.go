package cli

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	agentnet "github.com/podosoft-dev/pdmux/agent/internal/net"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// One real connection through internal/net per case, so the End the decision
// reads is the one the client actually builds from a server's answer.
func firstEnd(t *testing.T, url string, dialTimeout time.Duration) agentnet.End {
	t.Helper()
	ends := make(chan agentnet.End, 4)
	client := agentnet.New(agentnet.Options{
		URL:         url,
		Token:       "test-token",
		Logger:      log.Silent(),
		DialTimeout: dialTimeout,
		Backoff:     agentnet.Backoff{Base: time.Hour, Max: time.Hour, Factor: 2},
		Rand:        func() float64 { return 0.5 },
		OnEnd:       func(end agentnet.End) { ends <- end },
	})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); client.Run(ctx) }()
	defer func() { cancel(); <-done }()
	select {
	case end := <-ends:
		return end
	case <-time.After(10 * time.Second):
		t.Fatalf("the session never ended: %s", url)
		return agentnet.End{}
	}
}

func wsURL(server *httptest.Server) string {
	return "ws" + strings.TrimPrefix(server.URL, "http") + protocol.AgentWSPath
}

func TestLinkRevoked(t *testing.T) {
	t.Run("[TC-PDAGENT-136] only the server's link-revoked refusal removes the link", func(t *testing.T) {
		status := func(code int, body string) *httptest.Server {
			return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(code)
				_, _ = w.Write([]byte(body))
			}))
		}
		closing := func(code websocket.StatusCode, reason string) *httptest.Server {
			return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				conn, err := websocket.Accept(w, r, nil)
				if err != nil {
					return
				}
				time.Sleep(50 * time.Millisecond)
				_ = conn.Close(code, reason)
			}))
		}
		cases := []struct {
			name   string
			server *httptest.Server
			want   bool
		}{
			{"close 4005 desktop link revoked", closing(4005, "desktop link revoked"), true},
			// Longer than a close reason (200 bytes): the envelope must arrive whole.
			{"410 DESKTOP_LINK_REVOKED", status(410, `{"success":false,"error":{"code":"DESKTOP_LINK_REVOKED","message":"This desktop link was revoked","details":{"hint":"Sign in to the server again from the desktop app to link this computer again."}},"requestId":"9b2f6c1e-4d3a-4b8e-9f10-2a3b4c5d6e7f"}`), true},
			{"close 4005 with another reason", closing(4005, "something else"), false},
			{"410 with another code", status(410, `{"success":false,"error":{"code":"GONE"}}`), false},
			{"410 from a proxy (not JSON)", status(410, "<html>Gone</html>"), false},
			{"410 with the code outside the error envelope", status(410, `{"code":"DESKTOP_LINK_REVOKED"}`), false},
			{"401 invalid agent key (an unknown token, any server)", status(401, "invalid agent key"), false},
			{"401 WEBSOCKET_UPGRADE_REJECTED", status(401, `{"success":false,"error":{"code":"WEBSOCKET_UPGRADE_REJECTED"}}`), false},
			{"403 from an older server on a desktop-shared row", status(403, `{"success":false,"error":{"code":"WEBSOCKET_UPGRADE_REJECTED","message":"Manage host credentials on its original backend"}}`), false},
			{"close 4003 an ordinary token revoked", closing(protocol.AgentCloseTokenRevoked, "agent token revoked"), false},
			{"close 4004 host deleted", closing(protocol.AgentCloseHostDeleted, "host deleted"), false},
			{"401 missing agent key (a proxy dropped the header)", status(401, "missing agent key"), false},
			{"401 from a gateway in front of the server", status(401, "<html>Sign in</html>"), false},
			{"403 host disabled", status(403, "host disabled"), false},
			{"503 DATABASE_UNAVAILABLE", status(503, `{"success":false,"error":{"code":"DATABASE_UNAVAILABLE"}}`), false},
			{"503 carrying the revoked code", status(503, `{"success":false,"error":{"code":"DESKTOP_LINK_REVOKED"}}`), false},
			{"500", status(500, "internal error"), false},
			{"502 from a proxy", status(502, "bad gateway"), false},
			{"normal close 1000", closing(websocket.StatusNormalClosure, ""), false},
			{"server shutting down 1001", closing(websocket.StatusGoingAway, "server shutting down"), false},
			{"close 1011", closing(websocket.StatusInternalError, "internal"), false},
			{"close 1012 service restart", closing(websocket.StatusServiceRestart, "restart"), false},
			{"close 4000 replaced by another connection", closing(protocol.AgentCloseReplaced, "replaced"), false},
			{"close 4002 host disabled", closing(protocol.AgentCloseHostDisabled, "host disabled"), false},
		}
		for _, c := range cases {
			end := firstEnd(t, wsURL(c.server), 5*time.Second)
			c.server.Close()
			if got := LinkRevoked(end); got != c.want {
				t.Errorf("%s: LinkRevoked(%+v) = %t, want %t", c.name, end, got, c.want)
			}
		}

		// Below HTTP: a refused connection and a server that never answers.
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		refusedAddress := listener.Addr().String()
		listener.Close()
		if end := firstEnd(t, "ws://"+refusedAddress+protocol.AgentWSPath, time.Second); LinkRevoked(end) {
			t.Errorf("a refused connection removed the link: %+v", end)
		}
		silent, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer silent.Close()
		go func() {
			for {
				conn, err := silent.Accept()
				if err != nil {
					return
				}
				defer conn.Close()
			}
		}()
		if end := firstEnd(t, "ws://"+silent.Addr().String()+protocol.AgentWSPath, 300*time.Millisecond); LinkRevoked(end) {
			t.Errorf("a timeout removed the link: %+v", end)
		}
	})
}
