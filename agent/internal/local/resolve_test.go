package local

import "testing"

func TestResolve(t *testing.T) {
	// init(1) → tmux server(100) → pane shells 101 ($1) and 102 ($2) → their children;
	// a native engine(200) → shell 201 → child 202; a daemon 300 under init.
	tree := map[int]int{100: 1, 101: 100, 102: 100, 110: 101, 111: 110, 120: 102, 200: 1, 201: 200, 202: 201, 300: 1, 400: 401, 401: 400}
	parents := func(pid int) (int, bool) {
		parent, ok := tree[pid]
		return parent, ok
	}
	sessions := Sessions{TmuxPanes: map[int]string{101: "$1", 102: "$2"}, Natives: map[int]string{201: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}}

	t.Run("[TC-PDAGENT-183] finds the session of the nearest ancestor that starts one", func(t *testing.T) {
		cases := map[int]string{111: "$1", 110: "$1", 101: "$1", 120: "$2", 202: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}
		for pid, want := range cases {
			session, ok := Resolve(pid, parents, sessions)
			if !ok || SessionKey(session) != want {
				t.Errorf("pid %d: %+v %v, want %s", pid, session, ok, want)
			}
		}
		if session, _ := Resolve(111, parents, sessions); session.Backend != "tmux" {
			t.Errorf("backend %q", session.Backend)
		}
		if session, _ := Resolve(202, parents, sessions); session.Backend != "native" {
			t.Errorf("backend %q", session.Backend)
		}
	})

	t.Run("[TC-PDAGENT-183] finds none for a process outside every session, an unknown one or a loop", func(t *testing.T) {
		for _, pid := range []int{300, 100, 200, 1, 0, 999, 400} {
			if session, ok := Resolve(pid, parents, sessions); ok {
				t.Errorf("pid %d resolved to %+v", pid, session)
			}
		}
	})
}
