"""Wait out Android's first boot and dismiss Chrome's notification tutorial."""
import os
import re
import subprocess
import time
import xml.etree.ElementTree as ET

def adb(*args):
    return subprocess.check_output(["adb", *args], timeout=20, text=True).strip()

assert os.getenv("GITHUB_ACTIONS") == "true"
assert adb("get-serialno").startswith("emulator-")

for attempt in range(8):
    try:
        adb("shell", "uiautomator", "dump", "/sdcard/prompt.xml")
        nodes = list(ET.fromstring(adb("exec-out", "cat", "/sdcard/prompt.xml")).iter("node"))
    except (subprocess.SubprocessError, ET.ParseError):
        time.sleep(2)
        continue
    # "Wait" can bring the same unresponsive launcher back above Chrome.
    # Only the disposable emulator's Pixel Launcher can be closed here.
    launcher = any(n.get("package") == "android" and
                   "Pixel Launcher isn" in n.get("text", "") for n in nodes)
    action = "Close app" if launcher else "Wait"
    choice = next((n for n in nodes if
                   (n.get("package") == "com.android.chrome" and n.get("text") in ("No thanks", "Got it"))
                   or (n.get("package") == "android" and n.get("text") == action)), None)
    if choice is None:
        if any(n.get("package") == "com.android.chrome" for n in nodes):
            print("Chrome ready", attempt)
            break
    else:
        x,y,X,Y = map(int, re.findall(r"\d+",choice.get("bounds")))
        print("First boot:", choice.get("text"))
        adb("shell","input","tap",str((x+X)//2),str((y+Y)//2))
    time.sleep(3)
else:
    raise SystemExit("Chrome is still obscured after first boot")
