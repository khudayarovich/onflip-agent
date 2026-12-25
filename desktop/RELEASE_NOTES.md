# OnFlip Desktop 0.10.79

**ChatGPT's replies are read whole again, and when DeepSeek wants to check that you're human, OnFlip stops and tells you.**

<img src="https://raw.githubusercontent.com/khudayarovich/onflip-agent/desktop-v0.10.79/.github/assets/screenshot.png" width="820" alt="OnFlip workspace">

## Download

| Platform | File |
| --- | --- |
| **Windows** 10/11 | [OnFlip-Setup-0.10.79.exe](https://github.com/khudayarovich/onflip-agent/releases/download/desktop-v0.10.79/OnFlip-Setup-0.10.79.exe) |
| **macOS** · Apple Silicon | [OnFlip-0.10.79-mac-arm64.dmg](https://github.com/khudayarovich/onflip-agent/releases/download/desktop-v0.10.79/OnFlip-0.10.79-mac-arm64.dmg) |
| **macOS** · Intel | [OnFlip-0.10.79-mac-x64.dmg](https://github.com/khudayarovich/onflip-agent/releases/download/desktop-v0.10.79/OnFlip-0.10.79-mac-x64.dmg) |

Existing installs offer the update in the app. The zip and blockmap files support the updater, which checks the accompanying SHA256 digest.

## Fixed

- **ChatGPT replies cut off or mixed up.** Since October 2026 ChatGPT sends a reply in batches, and OnFlip read only the first one. A complete answer could be judged cut off and asked for again, and a reply written in two stretches could come out with its lines doubled. Both are read correctly now.
- **ChatGPT's newer page.** It keeps hidden copies of the message box and the Stop button, splits one reply into several parts, and draws only the visible part of a long code block. OnFlip handles all of these, and a code block it cannot read in full is never saved as a file.
- **Being signed out of ChatGPT.** ChatGPT now shows a chat for a moment and then moves to its sign-in page. OnFlip could wait a minute and a half there, or ignore a saved session that still worked. It now says so within seconds, and tries the saved session first.
- **DeepSeek's "verify you're human" check.** DeepSeek sends it as if it were a normal answer, so OnFlip waited 90 seconds and then sent the message again. It now stops at once and says what is needed.
- Some finished replies took twelve seconds longer than they needed to.

## Changed

- An error that needs you on the service's own page has an **Open the service** button. OnFlip never tries to pass a human check itself.
- ChatGPT's current free model often answers that it cannot run tools. The instructions now explain that it only writes the step and OnFlip runs it. It may still need a reminder, which OnFlip sends by itself.

## Good to know

- ChatGPT chooses the model from its own menu and ignores the one OnFlip asks for. To change it, pick the model on ChatGPT's page.
- The DeepSeek check was recorded on a real account and tested by replaying it. That account was still being asked for the check when this version was made, so normal DeepSeek answers were not tried live on it.

## Validation

Engine and desktop typechecks passed. The full regression suite passed 1,676 tests with four skipped. Ten further checks drive OnFlip in a real Chrome against copies of ChatGPT's current pages: all ten pass, and version 0.10.78 fails nine of them. Checked live on a Free ChatGPT account with small tasks that create files and run commands.

## Installing

Windows builds are unsigned: if SmartScreen prompts, choose **More info → Run anyway**. On macOS, first launch with **right-click → Open → Open**.

## Requirements

Windows 10/11, or macOS 12+ on Apple Silicon or Intel. A ChatGPT, DeepSeek or Qwen account, or a Google AI Studio API key for Gemini.

**Full changelog:** [desktop-v0.10.78...desktop-v0.10.79](https://github.com/khudayarovich/onflip-agent/compare/desktop-v0.10.78...desktop-v0.10.79)
