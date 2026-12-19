package activity

// DraftShown says that the screen of terminal key, read by itself, shows a text in the
// CLI's input box. judgeAI gives such a screen the hook's state while a turn runs.
func (o *Observer) DraftShown(key string, profile Profile, screen Screen) bool {
	if o != nil {
		screen = o.ownRows(key, screen)
	}
	return ReadScreen(profile, screen).State == StateDraft
}
