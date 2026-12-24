package agent

import (
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// A successful probe authorizes one append from the same process, for the
// same event and original session. The grant holds no text. The server still
// checks the connection and consent again before storing a message.
type conversationGrant struct {
	pid                                       int
	created                                   int64
	session, provider, cliID, role, event, id string
}

func grantFor(peer local.Peer, session protocol.LocalSession, c *protocol.LocalConversation, id string) conversationGrant {
	return conversationGrant{pid: peer.PID, created: session.CreatedAt, session: local.SessionKey(session),
		provider: c.Provider, cliID: *c.ConversationID, role: c.Role, event: c.EventID, id: id}
}

func (w *localWaits) grant(conn uint64, key conversationGrant) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.conn != conn {
		return
	}
	if w.grants == nil {
		w.grants = make(map[conversationGrant]time.Time)
	}
	now := time.Now()
	for k, until := range w.grants {
		if now.After(until) {
			delete(w.grants, k)
		}
	}
	if len(w.grants) < 128 {
		w.grants[key] = now.Add(2 * time.Second)
	}
}

func (w *localWaits) consume(key conversationGrant) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	until := w.grants[key]
	delete(w.grants, key)
	return time.Now().Before(until)
}
