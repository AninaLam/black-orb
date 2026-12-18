# Black Orb

**Talk through a regular ChatGPT text conversation, hands-free.** Speak for as long as you need, pause, then listen to the written reply. When Read Aloud finishes, the microphone opens for your next turn.

**Which voice will I hear?** Press **Read Aloud** on a written reply in ChatGPT. That’s the voice Black Orb uses. It can’t pick or clone a voice, bring back a retired one or speak when Read Aloud is unavailable. Your conversation stays in the regular text chat.

[Download Black Orb for Chrome](https://github.com/AninaLam/black-orb/releases/latest/download/black-orb-chrome.zip) · [Install](#install-in-chrome) · [Customize](#make-it-yours) · [Privacy](#what-stays-local) · [Animated Face for Mac](mac/) · [Try a silent demo](#try-a-silent-demo) · [☕ Buy me a coffee](#support-black-orb)

<p align="center"><img src="docs/ready.png" width="760" alt="Black Orb on a warm light background with Start talking, microphone-free replay and a five-second pause slider"></p>

## Why a pause slider?

Sometimes you stop talking because you’re looking for a word. Sometimes you’ve finished. The difference is personal. Black Orb gives you **1 to 15 seconds** of quiet, in half-second steps. The default is five seconds. Start speaking again before the ring fills and the countdown resets.

The extension uses the Dictate and Read Aloud controls in the chat you already have open. Your messages and the written replies stay in that thread. The standard Chrome download needs no API key, separate voice subscription, local model or server setup.

## Install in Chrome

You need desktop Chrome, a microphone, and a signed-in [ChatGPT](https://chatgpt.com/) account with **Dictate** and **Read Aloud** available. The extension recognizes English control labels. Try those two controls manually first.

1. [Download the extension ZIP](https://github.com/AninaLam/black-orb/releases/latest/download/black-orb-chrome.zip) and unzip it into a folder you can keep.
2. Enter `chrome://extensions` in Chrome’s address bar. Turn on **Developer mode**, then choose **Load unpacked**.
3. Select the extracted folder containing **manifest.json**. If you downloaded the full source instead, select the **extension** folder inside it.
4. Refresh your ChatGPT tab. Open a text chat and select **Voice orb** at the bottom right.
5. Choose your pause and click **Start talking**. Allow microphone access when prompted. Keep this tab visible.

This is an unpacked extension. Chrome loads it from the folder you selected. See [Chrome’s installation guide](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked) for the browser controls.

## Have a conversation

**Your transcript sends automatically** when the silence timer finishes. There is no review step. A useful first try is “Give me two ideas for a rainy afternoon.” Watch the meter move and the ring fill when you stop. Background noise can count as speech.

- **Send this turn now** finishes a spoken turn early.
- **Pause** stops the current turn. **Start again** resumes with a fresh turn. **End** stops the session. Closing the panel also stops it.
- **Replay last reply** reads the latest completed answer once and leaves the microphone off.
- To change conversations, end the session first. Only one tab can run a session at a time. Hiding the tab pauses it.

<p align="center"><img src="docs/listening.png" width="670" alt="Listening view with a partially filled countdown ring, input meter, Pause, End and Send this turn now"></p>

## Make it yours

Choose **Customize** while stopped or paused. Set a display name, write a greeting, and pick Ink, Ocean, Plum or Ember. Add a JPEG, PNG or WebP up to 8 MB if you prefer a picture. The picture moves with the orb. It does not animate facial expressions or lip-sync.

Choose **Save changes** to keep the look, or **Reset** and **Save changes** to restore the default. The name and greeting only change the panel. They never become prompts or change the model or voice.

<p align="center"><img src="docs/customize.png" width="48%" alt="Customize dialog with a sample display name, greeting, four colors and a picture picker"> <img src="docs/personal.png" width="48%" alt="Blue orb with an example greeting and a seven and a half second pause"></p>

*All screenshots show the actual extension interface in the local demo with simulated input.*

## Animated Face on Mac

The [experimental Face edition](mac/) adds an **Orb / Face** switch. Bring your own portrait. An Apple Silicon Mac generates listening motion and animates the mouth to the same ChatGPT Read Aloud audio. Generation takes time, particularly on long replies. The model is a separate noncommercial download. The regular Chrome ZIP contains only the standard edition.

## What stays local

The following describes the standard Chrome ZIP. Face also sends reply audio to a helper on your own Mac. See [Face data and permissions](mac/#data-and-permissions).

- The extension runs on `https://chatgpt.com/*`. It reads the composer, reply text and page controls to recognize completed turns, then clicks Dictate, Send and Read Aloud. A small page script watches audio playback events to detect when a reply ends.
- ChatGPT handles dictation, the sent message and Read Aloud. Those interactions use your existing account and its data settings. Black Orb measures microphone level locally to detect pauses. It has no analytics, external server or separate audio upload.
- Chrome’s local extension storage holds your pause and appearance settings, including a cropped copy of an optional picture. The extension does not save chat text or audio. **Connection details** shows a limited in-memory event log for this tab. Copying it is optional.
- To remove a picture, choose **Customize → Remove → Save changes**. To uninstall, use **Remove** on the Black Orb card in `chrome://extensions`.

## If something goes quiet

| What happens | What to try |
| --- | --- |
| No Voice orb button | Check the folder you loaded, enable the extension and refresh the ChatGPT page. |
| The meter stays flat | Check microphone permission and the selected input in Chrome, especially after changing headphones. |
| The turn sends too soon | Move the slider to the right. Changing it gives you the full new interval. |
| There is text in the composer | Review it yourself. Black Orb refuses to start over an existing draft. |
| The answer appears but there is no sound | Try the reply’s own Read Aloud button and check the tab is audible. If playback cannot be confirmed, the microphone stays off. |
| A session stops after a site update | Refresh the tab and check the English controls. ChatGPT can change its page structure. If reporting a bug, leave out transcripts, screenshots of private chats and account details. |

For updates, extract the new release into the same folder, click **Reload** on the Black Orb card and refresh your ChatGPT tabs.

## Try a silent demo

With Node.js 22 or newer, run these from the repository root. No dependency installation is needed.

```sh
npm run check
npm test
npm run preview
```

Open the local URL printed by the last command. **Show the orb** opens the interface. **Run five scripted turns** exercises the pause detector, simulated page controls, silent audio playback and return to listening. Close the panel when the run ends to see its result. The demo never uses a microphone or connects to ChatGPT. Press Ctrl+C in the terminal to stop the preview.

The tests cover silence timing, playback ending, cancellation, microphone changes, tab ownership, reply detection and appearance settings. Live behavior depends on the controls available to your account.

## Support Black Orb

I built Black Orb because I wanted time to find my words without losing my turn. If it’s given you that space too, hearing about it makes my day. 🖤

[☕ Buy me a coffee](https://buy.stripe.com/3cIaEQ5wQ9seeF31QSbfO00) if you’d like to leave a one-time tip for the Chrome extension. £5 is just a suggestion. You choose the amount, and Black Orb is free either way. Stripe shows Relational AI Lab LTD at checkout.

Black Orb is an independent project and is not affiliated with OpenAI.
