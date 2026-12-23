import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:5245";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9222", { timeout: 15000 });
try {
    const context = browser.contexts()[0];
    const page = context.pages().find(p => p.url().startsWith(origin + "/?phone")) || context.pages()[0];
    assert.ok(page, "Android Chrome tab");
    await page.bringToFront();
    page.setDefaultTimeout(15000);
    const cdp = await context.newCDPSession(page);
    const shot = (name) => writeFileSync(process.env.ART + "/" + name + ".png",
        execFileSync("adb", ["exec-out", "screencap", "-p"], {maxBuffer: 8000000}));
    const touch = async (selector) => {
        const box = await page.locator(selector).first().boundingBox();
        assert.ok(box, selector);
        const touchPoints = [{x: box.x + box.width / 2, y: box.y + box.height / 2}];
        await cdp.send("Input.dispatchTouchEvent", {type:"touchStart", touchPoints});
        await sleep(100);
        await cdp.send("Input.dispatchTouchEvent", {type:"touchEnd", touchPoints:[]});
    };
    const posts = [];
    page.on("response", r => { if (r.url().includes("/sessions/picture?")) posts.push(r.status()); });
    page.on("pageerror", error => console.error(error.message.slice(0,180)));
    await context.grantPermissions(["clipboard-read","clipboard-write"], {origin});
    console.log("tab", page.url());
    page.on("close", () => console.log("tab closed"));
    page.on("crash", () => console.log("tab crashed"));
    if (!page.url().startsWith(origin + "/?phone")) {
        await page.goto(origin + "/?phone", {waitUntil: "domcontentloaded",timeout: 30000});
    }
    await page.waitForFunction(() => window.harness && document.querySelector(".xterm-screen"));
    console.log("browser", await page.evaluate(()=>[navigator.userAgent, isSecureContext, innerWidth,innerHeight]));
    const key = '[data-pdmux-key="paste"]';
    const dimensions = execFileSync("adb", ["shell","wm","size"], {encoding:"utf8"}).match(/(\d+)x(\d+)/);
    assert.ok(dimensions, "emulator display dimensions");
    const inputTap = (x,y) => execFileSync("adb",["shell","input","tap",String(Math.round(x)),String(Math.round(y))]);
    const keyboardOpen = () => page.locator("[data-keyboard]").first().getAttribute("data-keyboard").then(s=>s === "open");
    const chromeFocused = () => {
        const windows = execFileSync("adb", ["shell", "dumpsys", "window"], {encoding:"utf8", maxBuffer:8000000});
        return /mCurrentFocus=Window\{[^\n}]*com\.android\.chrome\//.test(windows);
    };
    const requireChrome = () => {
        if (!chromeFocused()) {
            execFileSync("python3", ["tools/mobile-check/chrome-ready.py"], {stdio:"inherit"});
        }
        assert.ok(chromeFocused(), "A system window is covering Chrome");
    };
    for (const [index, color] of [[0,[219,41,17]], [1,[18,124,222]]]) {
        await page.evaluate(async (rgb) => {
            const canvas = document.createElement("canvas");
            canvas.width = 60; canvas.height = 40;
            const g = canvas.getContext("2d");
            g.fillStyle = "rgb(" + rgb.join(",") + ")"; g.fillRect(0,0,60,40);
            const b = await new Promise(resolve => canvas.toBlob(resolve,"image/png"));
            await navigator.clipboard.write([new ClipboardItem({"image/png":b})]);
        }, color);
        // Let the system's clipboard preview disappear before touching the page.
        await sleep(7000);
        requireChrome();
        for (let attempt=0; attempt<3 && !await keyboardOpen(); attempt++) {
            if (attempt === 0) inputTap(Number(dimensions[1])/2,Number(dimensions[2])*0.36);
            else await touch(".xterm-screen");
            await sleep(3000);
        }
        if (!await page.locator(key).count()) await touch("[data-pdmux-keyset-next]");
        await page.locator(key).waitFor();
        await sleep(800);
        const bounds = await page.locator(key).evaluate(e=>{
            const b=e.getBoundingClientRect();
            return [b.x,b.y,b.width,b.height, visualViewport.height, visualViewport.offsetTop,
                document.activeElement.matches(".xterm-helper-textarea")];
        });
        console.log("key and visual viewport", bounds);
        console.log("software keyboard",await page.locator("[data-keyboard]").first().getAttribute("data-keyboard"));
        requireChrome();
        shot("key-"+index);
        assert.ok(await keyboardOpen(), "The Android software keyboard must be open");
        assert.ok(bounds[6] && bounds[1] >= bounds[5] && bounds[1]+bounds[3] <= bounds[4]+bounds[5]+1,
            "The focused terminal and its Paste key must be unobscured");
        await touch(key);
        await page.waitForFunction(i=>window.harness.wire.length > i || document.querySelector("[data-pdmux-paste-panel]"),index);
        await sleep(500);
        requireChrome();
        shot("after-"+index);
        const state = await page.evaluate(()=>({wire:window.harness.wire,
            panel:!!document.querySelector("[data-pdmux-paste-panel]"),
            resizeErrors:window.mobileResizeErrors,
            sizeOffer:document.querySelector('[data-testid="phone-size-take"]')?.getAttribute("aria-label"),
            overflow:document.documentElement.scrollWidth - innerWidth}));
        console.log("TC-PDTERM-304", JSON.stringify(state), posts);
        assert.equal(state.resizeErrors,0);
        assert.match(state.sizeOffer,/180×48/);
        assert.equal(state.panel,false);
        assert.equal(state.overflow,0);
        assert.equal(state.wire.length,index+1);
        assert.deepEqual(posts, Array(index+1).fill(200));
        const result = /^[^:\r\n]*:\x1b\[200~[^\x1b\r\n]*\/(\d+)\.png\x1b\[201~$/.exec(state.wire[index]);
        assert.ok(result, "one bracketed path without Return");
        const pixel = await page.evaluate(async n=>{
            const bytes = await (await fetch("/stored/"+n)).blob();
            const pic = await createImageBitmap(bytes);
            const ctx = document.createElement("canvas").getContext("2d");
            ctx.drawImage(pic,0,0);
            return [pic.width,pic.height,...ctx.getImageData(1,1,1,1).data];
        }, result[1]);
        assert.deepEqual(pixel,[60,40,...color,255]);
        console.log("TC-PDTERM-304 confirmed stored PNG",pixel);
    }
} finally {
    await browser.close();
}
