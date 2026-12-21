# Composed input (Korean, Japanese, Chinese) — what works and what does not

This records how composed characters reach the terminal, and **what is not supported or not known**.
It keeps the evidence (event logs from a real device), the alternatives that were rejected, and why —
so nobody re-derives the conclusion from the symptom.

Related: TC-PDTERM-127 and TC-PDTERM-223 to TC-PDTERM-234.

---

## 1. Support at a glance

| Situation | Korean | Japanese, Chinese | ASCII |
|---|---|---|---|
| Desktop, typing into the terminal | **Supported** — the browser announces composition and only finished characters are sent | Supported, the same way | Supported |
| iPhone, typing into the terminal | **Supported** with the two-set keyboard (§3), in a split as well, and in a full-screen program | **Not measured** (§6) | Supported |
| Android, typing into the terminal | Supported where the keyboard announces composition; otherwise the iPhone's path takes it. **Not measured on a device** (§6) | Not measured | Supported |

Every finished character is sent as soon as the next key starts another one. The last one stays in the
browser, **underlined at the cursor**, until it is finished: by the next character, a space, Enter, any
other key, a paste, or leaving the terminal.

There is no separate input line any more. A phone had one under the terminal until 2026-12, because
Korean typed into the terminal came apart into letters; §3 says what that was.

---

## 2. How a terminal receives keys

xterm.js listens on a **hidden textarea**. It sends most keys from `keydown`, some from `keypress`, and
text that arrived with no key from `input`. Composed text needs one of two things:

- **the engine announces composition** (`compositionstart` … `compositionend`): every desktop browser, and
  some phone keyboards. xterm then sends the finished text at the end, and a guard in the adapter keeps its
  `input` handler from sending the unfinished text as well (TC-PDTERM-127);
- **the engine says nothing** and rewrites the field: the iPhone's Korean keyboard. The adapter follows the
  field itself (§3).

---

## 3. The evidence — what an iPhone actually sends

Recorded on an iPhone (iOS 27.2.1, Chrome, the Korean two-set keyboard) in the product's own terminal
(xterm 5.5.0), while typing `한글 테스트`. `packages/ui/test/fixtures/iphone-korean-typing.json` holds five
such recordings. The essential part:

```
keydown ㅎ · keypress ㅎ · insertText "ㅎ"                              field "ㅎ"
keydown ㅏ · keypress ㅏ · deleteContentBackward · insertText "하"      field "하"
keydown ㄴ · keypress ㄴ · deleteContentBackward · insertText "한"      field "한"
…
keydown ㅡ · keypress ㅡ · deleteContentBackward · insertText "스트"    field "한글 테스트"   ← deletes 1, inserts 2
```

**No composition event fired, and every event carried `isComposing: false`.** An iPhone with iOS 26.5
(`CriOS/151`) had shown the same edits earlier, in an ordinary input field.

What follows from it:

1. **The phone composes correctly, in xterm's own hidden field.** The text in the field is right after
   every key. An earlier version of this page said that a phone's keyboard cannot be trusted inside that
   field, and the input line was built on that; the recordings show otherwise.
2. **The letters came from `keypress`.** xterm sends what a `keypress` carries, and this keyboard fires one
   per letter (`keyCode` 0 on the `keydown`, the letter on the `keypress`). The shell got `ㅎㅏㄴ` while the
   field held `한`.
3. A syllable is not finished when it looks finished: the next vowel takes its last consonant (`닥` + `ㅏ` is
   `다가`). The last character can therefore be sent only when the next key cannot change it.
4. A space at the end of the field reads as a no-break space (U+00A0) until more text follows it. Compared
   as they are, the two values look like an edit of text that was already sent.

### What the adapter does

`packages/ui/src/adapters/terminal-field-input.ts` watches the field, and the pure function `editField` in
`@pdmux/core` (`field-input.ts`) decides:

- a `keypress` that carries Hangul never reaches xterm, and neither does a `keydown` that names the letter
  and has a key code of its own (a hardware keyboard), because xterm sends what that carries too. A chord
  with Ctrl, Alt or Meta is xterm's as before;
- right after held Hangul the same is true of the dots a ten-key keyboard writes its vowels with (`·`, `•`,
  `‥` and the Hangul dots; `isHangulDot` in `@pdmux/core` says which): `ㄱ`, `·`, `ㅣ` is `거`. Anywhere else
  a dot is ordinary text;
- after each edit, everything but the last open syllable is sent, and that one is held and drawn at the
  cursor;
- Backspace changes the held character in the field and sends nothing. With nothing held it is xterm's, as
  before;
- a key that xterm sends (Enter, arrows, Latin letters, a chord), the key row, a paste, a wheel report,
  leaving the pane and closing it send the held character **first**. A key xterm sends nothing for, Shift
  for `ㄲ` or an unnamed key, ends nothing;
- an edit that reaches back into text already sent (a keyboard that corrects itself) becomes that many
  DELs and the new text. A delete waits 60 ms for the text that replaces it, so the two arrive as one
  correction;
- when the connection is lost, the held character was typed while there was one: it stays drawn at the
  cursor and goes out first, once, when the terminal is back. What is typed meanwhile is refused, visibly,
  and an erase that was still waiting is dropped. A pane that moves to another session or closes while
  disconnected drops the character, so it never reaches a session it was not typed into;
- a session that has ended is sent none of it, and nothing is held or drawn.

Everything that is not Hangul, and does not follow Hangul in the field, goes through xterm as before.

The diagnosis can be repeated at any time. The product deliberately ships no diagnostic page, so paste
this into the console of a page with a terminal, tap the terminal and type (on a remote device, render it
to the screen from a scratch page instead):

```js
for (const type of ["compositionstart", "compositionupdate", "compositionend", "beforeinput", "input", "keydown", "keypress"])
  document.addEventListener(type, (e) =>
    console.log(type, { data: e.data, inputType: e.inputType, isComposing: e.isComposing, key: e.key, code: e.keyCode, value: e.target.value }), true,
  );
```

---

## 4. Alternatives that were rejected, and why

| Alternative | Why not |
|---|---|
| **A separate input line** under the terminal, sent as a whole | It was the product's answer until 2026-12. It took about 50px of a phone's terminal, was not there in a split, and could not feed a full-screen program that reads every key |
| **Mirroring every edit of the field** as `n` DELs and the new text, with nothing held back | Each letter would draw and erase in the shell. In **a shell without line editing** (`sh`, `dash`) or in **a full-screen program** the erases are not harmless. Holding the one character that can still change leaves nothing to erase while typing; DELs are sent only for an edit of text that was already sent |
| **Implementing the Hangul automaton ourselves** — take letters and assemble syllables | The phone already does it, in the field. A second one would have to agree with every Korean keyboard layout, and would do nothing for Japanese or Chinese |
| **Waiting for an upstream xterm fix** | Adding `&& !e.isComposing` to `_inputEvent` only fixes engines that announce composition. iOS sends no such signal |
| **Swapping in a different terminal widget** | Receiving a phone's keyboard through a hidden textarea is common to web terminals. There is no evidence that swapping widgets solves this |

---

## 5. Wording for users (usable as-is)

> Tap the terminal and type. Korean is sent character by character: the underlined one at the cursor is
> still being written, and goes out with your next key. Esc, Tab, Ctrl, the arrows and Paste are on the key row
> below.

---

## 6. What was checked by hand, and what was not measured

Checked by a person on a real iPhone with the two-set Korean keyboard (2026-12-16): whole sentences with
Enter, typing on after a key of the key row, Backspace in the middle of a character, dictation, and typing
into one pane of a four-way split on an unfolded phone.

Nothing in the rest is known to fail. It has not been seen on a device, and the tests say only what the code does
with the events we assume:

- an **iPad**, and Safari on an iPhone (the recordings are from Chrome, which is the same engine there);
- a **ten-key Korean keyboard** (its dots are held with the letter they belong to), a **hardware keyboard**
  attached to a phone or tablet, and a tap on a **suggestion**;
- what **Backspace** takes out of the field on the phone, one letter or the whole character. Both are handled;
- **Japanese and Chinese on iOS**, which keep their own candidate list. If they announce composition they
  take the desktop's path; if they rewrite the field in silence, unfinished text can reach the shell. The
  input line that used to take them is gone, so this is the first thing to record;
- **Android** keyboards, for the same reason.

To add one, record it with §3's snippet and put the recording next to the five in the fixture.
