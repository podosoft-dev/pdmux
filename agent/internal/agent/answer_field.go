package agent

import (
	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// dialogField says a look found the cursor in the text field of the CLI's own
// dialog (activity.Look.Field): the question's own-words row, or the plan's
// send-back row, with the cursor on it. It is the press path's own check
// (answerRow `own` and `revise`, then `ready`), read from the same screen: a
// sentence a person pastes there is an answer, not a prompt. Anything else,
// a permission's second row included (an edit field for a rule), is not.
func dialogField(judged *protocol.MuxActivity, answers *protocol.AiProfileAnswers, lines []string) bool {
	if judged == nil || judged.State != activity.StateWaiting || judged.Ask == nil || answers == nil {
		return false
	}
	var words []string
	switch {
	case judged.Ask.Kind == activity.AskQuestion && len(judged.Ask.Questions) == 1:
		words = answers.FreeText
	case judged.Ask.Kind == activity.AskPlan:
		words = answers.PlanRevise
	default:
		return false
	}
	rows, ok := readRows(lines, answers.Cursor)
	if !ok {
		return false
	}
	at := rows.rowOf(words)
	return at >= 0 && rows.cursor == at
}

// profileAnswers are the dialog words of the profile a verdict names; nil for
// none.
func profileAnswers(observer *activity.Observer, judged *protocol.MuxActivity) *protocol.AiProfileAnswers {
	if judged == nil || judged.Profile == nil {
		return nil
	}
	for _, profile := range observer.Profiles() {
		if profile.ID == *judged.Profile {
			return profile.Answers
		}
	}
	return nil
}
