package agent

// askStill refuses ASK_CHANGED unless the ask open on the session is the one
// the answer is for, by the id the agent gave that occurrence. A person who
// answered meanwhile, or the CLI asking again (even the same thing), gives a
// new id. An empty id asks nothing (an older server, or keys of a person's
// own that name no ask).
func askStill(look dispatchLook, id string) error {
	if id == "" {
		return nil
	}
	if look.activity == nil || look.activity.Ask == nil || look.activity.Ask.ID == nil || *look.activity.Ask.ID != id {
		return refuse("ASK_CHANGED", "The CLI asks something else now")
	}
	return nil
}
