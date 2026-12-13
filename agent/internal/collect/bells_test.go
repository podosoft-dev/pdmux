package collect

import (
	"reflect"
	"testing"
)

func TestTmuxBellFlags(t *testing.T) {
	t.Run("[TC-PDAGENT-156] reads the windows whose bell flag is set from the session list", func(t *testing.T) {
		bells := parseBells("main|0|3|$1|0!,1#,2#!~\nquiet|1|1|$2|\nbusy|0|2|$3|1#\nunsafe|0|1|$1;x|0!\nodd|0|1|$4|0!;rm\nold|0|1|$5\n")
		want := map[string][]string{"$1": {"0", "2"}}
		if !reflect.DeepEqual(bells, want) {
			t.Fatalf("bells = %v, want %v", bells, want)
		}
		if bells := parseBells(""); bells == nil || len(bells) != 0 {
			t.Fatalf("an empty list is no bells, not an unread list: %v", bells)
		}
		if rows := parseSessions("main|0|3|$1|0!\n"); len(rows) != 1 || rows[0].Windows != 3 || *rows[0].TmuxID != "$1" {
			t.Fatalf("the alerts column moved another: %+v", rows)
		}
	})
}
