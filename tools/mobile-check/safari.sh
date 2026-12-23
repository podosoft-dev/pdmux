#!/usr/bin/env bash
# Sourced inside the simulator job. Only the loopback receiver sees test input.
set -euo pipefail
python3 tools/mobile-check/phone-layout.py
(
  bun ci > "$RUNNER_TEMP/install.log"
  for p in desktop-protocol protocol core ui; do bun run --cwd "packages/$p" build; done
  cd apps/web
  bunx --bun svelte-kit sync
  test -f "node_modules/\$app/tsconfig.json"
)
fixture=apps/web/test/picture-paste-ui
cat >> "$fixture/index.html" <<'HTML'
<script>
setInterval(async () => {
  if (new URLSearchParams(location.search).has("warmup")) return;
  const wire = window.harness?.wire;
  if (!wire) return;
  const key = document.querySelector('[data-pdmux-key="paste"]');
  const box = key?.getBoundingClientRect();
  const cycle = document.querySelector("[data-pdmux-keyset-next]")?.getBoundingClientRect();
  const state = { wire, secure: isSecureContext, viewport: visualViewport.height,
    key: box && [box.x, box.y, box.width, box.height],
    next: cycle && [cycle.x, cycle.y, cycle.width, cycle.height],
    resizeErrors: window.mobileResizeErrors,
    sizeOffer: document.querySelector('[data-testid="phone-size-take"]')?.getAttribute("aria-label"),
    keyboard: document.querySelector("[data-keyboard]")?.dataset.keyboard,
    panel: !!document.querySelector("[data-pdmux-paste-panel]"),
    overflow: document.documentElement.scrollWidth - innerWidth };
  if (wire.length) {
    const result = await fetch("/stored/1");
    if (result.ok) {
      const img = document.createElement("img");
      img.src = URL.createObjectURL(new Blob([await result.arrayBuffer()], {type:"image/png"}));
      await img.decode();
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.drawImage(img,0,0);
      state.pixel = [img.width,img.height,...ctx.getImageData(1,1,1,1).data];
      URL.revokeObjectURL(img.src);
    }
  }
  const text = JSON.stringify(state);
  if (window.mobileProbe !== text) {
    window.mobileProbe = text;
    await fetch("/__gesture", {method:"POST",body:text});
  }
}, 300);
</script>
HTML
python3 - "$fixture/host.ts" <<'PY'
from pathlib import Path
import sys
f = Path(sys.argv[1])
mark = '        const url = new URL('
assert f.read_text().count(mark) == 1
f.write_text('import { appendFileSync } from "node:fs";\n' + f.read_text().replace(mark, '''
        if (request.url === "/__gesture" && request.method === "POST") {
          let value = "";
          request.on("data", chunk => value += chunk);
          request.on("end", () => {
            appendFileSync(process.env.RUNNER_TEMP + "/safari.jsonl", value + "\\n");
            response.end();
          });
          return;
        }
''' + mark))
PY
(
  cd apps/web
  exec ../../node_modules/.bin/vite --config test/picture-paste-ui/vite.config.ts
) > "$RUNNER_TEMP/fixture.log" 2>&1 &
server=$!
trap 'kill "$server" || true' EXIT
curl -fsS --retry 10 --retry-connrefused --retry-delay 1 http://127.0.0.1:5245/ >/dev/null
