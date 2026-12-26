//go:build linux || darwin

package local

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestInletLines(t *testing.T) {
	t.Run("[TC-PDCOORD-341] connections that stay open take no slot, end with the server, and carry whole lines only", func(t *testing.T) {
		var held atomic.Int32
		s := serve(t, ok, Options{Holder: func(ctx context.Context, _ Peer, _ Request, send func(any) error) {
			if send(Response{Code: CodeOK}) != nil || send(InletPrompt{ID: "one", Conversation: "talk", Text: "a\nb 🚀"}) != nil {
				t.Error("could not send")
			}
			held.Add(1)
			<-ctx.Done()
			held.Add(-1)
			if send(InletPrompt{ID: "late", Text: "x"}) == nil {
				t.Error("sent to a caller that is gone")
			}
		}})
		const many = Slots * 3
		got := make(chan InletPrompt, many)
		ended := make(chan Response, many)
		ctx, hangUp := context.WithCancel(context.Background())
		defer hangUp()
		for n := range many {
			with := context.Background()
			if n == 0 {
				with = ctx
			}
			go func() {
				answer, err := OpenInlet(with, s.path, Inlet{CLI: "claude", PID: 2}, func(p InletPrompt) error { got <- p; return nil })
				if err != nil {
					t.Error(err)
				}
				ended <- answer
			}()
			if p := <-got; p.Text != "a\nb 🚀" {
				t.Errorf("%+v", p)
			}
		}
		if answer, err := Ask(context.Background(), s.path, Request{Op: "claimCheck"}); err != nil || answer.Code != CodeOK {
			t.Errorf("another caller: %+v %v", answer, err)
		}
		hangUp()
		<-ended
		s.cancel()
		for range many - 1 {
			if answer := <-ended; answer.Code != CodeOK {
				t.Errorf("ended with %+v", answer)
			}
		}
		<-s.done
		if held.Load() != 0 {
			t.Errorf("%d still held", held.Load())
		}
	})

	t.Run("[TC-PDCOORD-341] one more than it can hold is told that it is busy, and gets the place of one that left", func(t *testing.T) {
		s := serve(t, ok, Options{Holder: func(ctx context.Context, _ Peer, _ Request, send func(any) error) {
			_ = send(Response{Code: CodeOK})
			_ = send(InletPrompt{ID: "one", Text: "x"})
			<-ctx.Done()
		}})
		defer s.cancel()
		ctx, hangUp := context.WithCancel(context.Background())
		defer hangUp()
		open := make(chan struct{}, InletLines)
		for range InletLines {
			go func() {
				_, _ = OpenInlet(ctx, s.path, Inlet{CLI: "claude", PID: 2}, func(InletPrompt) error { open <- struct{}{}; return nil })
			}()
			<-open
		}
		none := func(InletPrompt) error { return errors.New("enough") }
		if answer, err := OpenInlet(context.Background(), s.path, Inlet{CLI: "claude", PID: 2}, none); err != nil || answer.Code != CodeBusy {
			t.Errorf("%+v %v", answer, err)
		}
		hangUp()
		for until := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
			if answer, _ := OpenInlet(context.Background(), s.path, Inlet{CLI: "claude", PID: 2}, none); answer.Code == CodeOK {
				break
			} else if time.Now().After(until) {
				t.Fatalf("%+v after the others left", answer)
			}
		}
	})
}
