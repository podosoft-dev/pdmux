"""Verify the private loopback receiver got the simulator's clipboard image."""
import json
import os
from pathlib import Path
import re

root = Path(os.environ["RUNNER_TEMP"])
trace = root / "safari.jsonl"
if not trace.is_file():
    print((root / "fixture.log").read_text()[-1400:])
    raise SystemExit("No Safari measurements recorded")
events = [json.loads(line) for line in trace.read_text().splitlines()]
for event in events[-8:]:
    print("TC-PDTERM-304", event)
last = events[-1]
assert "sizeOffer" in last and "key" in last, "Safari never reached the terminal paste key"
assert last["secure"] and last["overflow"] == 0
assert last["resizeErrors"] == 0 and "180×48" in last["sizeOffer"]
assert last["keyboard"] == "open" and last["key"][1]+last["key"][3] <= last["viewport"]
assert not last["panel"]
assert len(last["wire"]) == 1 and re.fullmatch(r"[^:\r\n]+:\x1b\[200~[^\x1b\r\n]*/1\.png\x1b\[201~", last["wire"][0])
assert last["pixel"] == [60, 40, 255, 0, 0, 255]
