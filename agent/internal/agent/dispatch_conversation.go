package agent

import "context"

// Recheck the judgment guarding each individual write, including Enter after a
// paste. A successful submit can itself change what the next observation says.
type conversationTarget struct {
	dispatchTarget
	profile, id *string
}

func (t conversationTarget) check(seen dispatchLook) error {
	if (t.profile != nil && seen.profile() != *t.profile) ||
		(t.id != nil && (seen.activity == nil || seen.activity.Conversation == nil || seen.activity.Conversation.ID != *t.id)) {
		return refuse("CONVERSATION_CHANGED", "The session no longer shows the expected conversation")
	}
	return nil
}

func (t conversationTarget) write(ctx context.Context, seen dispatchLook, text string, paste, guardOutput bool) error {
	if err := t.check(seen); err != nil {
		return err
	}
	return t.dispatchTarget.write(ctx, seen, text, paste, guardOutput)
}

func (t conversationTarget) press(ctx context.Context, seen dispatchLook, key string) error {
	if err := t.check(seen); err != nil {
		return err
	}
	return t.dispatchTarget.press(ctx, seen, key)
}
