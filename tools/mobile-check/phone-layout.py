"""Mount the app's keyboard sensor on the otherwise fixed-height browser test page."""
import os
from pathlib import Path
import sys

if os.getenv("GITHUB_ACTIONS") != "true" or not os.environ.get("RUNNER_TEMP"):
    sys.exit("For the disposable browser fixture only")
root = Path("apps/web")
shell = (root / "src/routes/(shell)/+layout.svelte").read_text()
terminal = (root / "src/routes/(shell)/terminals/+page.svelte").read_text()
assert "const keyboard = trackVisualViewport();" in shell
assert "height:${keyboard.height}px" in shell
assert "keyboard={shell.keyboardOpen}" in terminal
path = root / "test/picture-paste-ui/Harness.svelte"
data = path.read_text()
def insert(marker, replacement):
    global data
    assert data.count(marker) == 1, marker
    data = data.replace(marker, replacement)

insert('  const query =', '''  import { trackVisualViewport } from "../../src/lib/dashboard/visual-viewport.svelte.ts";
  const keyboard = trackVisualViewport();
  const query =''')
# The shell's phone selector removes the duplicate pane head and its margins.
insert('<Tooltip.Provider>', '''<Tooltip.Provider>
  <div class="pdmux-shell" data-view="terminal" style:--pdmux-vh={keyboard.open ? `${keyboard.height}px` : undefined}>''')
insert('</Tooltip.Provider>', '  </div>\n</Tooltip.Provider>')
insert('id="phone-actions"', 'data-pdmux-region="phone-head" id="phone-actions"')
insert(' data-testid="part">', ''' data-testid="part" data-pdmux-region="terminal"
    style:height={phone && keyboard.open ? `calc(${keyboard.height}px - 3rem)` : undefined}
    data-keyboard={keyboard.open ? "open" : "closed"}>''')
insert('      keyBar', '      keyboard={keyboard.open}\n      keyBar')
# Keep another screen in control while the keyboard changes the size of this pane.
# Match the UI geometry adapter's "other" case. Only the disposable relay changes.
insert("      canSend: () => true,", """      canSend: () => true,
      onSize: (listener) => {
        listener({ cols: 180, rows: 48, owner: false });
        return () => undefined;
      },
      take: () => { throw new Error("The paste gesture took control of the session size"); },""")
path.write_text(data)

path = path.with_name("index.html")
data = path.read_text()
insert("</head>", """<script>
  window.mobileResizeErrors = 0;
  window.addEventListener("error", (event) => {
    if (event.message?.startsWith("ResizeObserver loop")) window.mobileResizeErrors++;
  });
</script></head>""")
path.write_text(data)
