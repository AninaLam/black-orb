# Black Orb + Face for Apple Silicon

**Experimental, noncommercial preview.** Switch between the orb and a portrait that moves while listening and speaks along with a written ChatGPT reply. Choose a portrait you created or have permission to animate. This project ships without a face, a voice, or model weights.

**Try Read Aloud first.** Open a text chat in Chrome and play a reply. That exact audio drives Face. The Mac generates the video. ChatGPT still handles Dictate, the written answer and Read Aloud. This cannot restore a missing voice or run the whole conversation offline.

For the quickest response, use the [standard Chrome download](../#install-in-chrome). Face waits for the reply audio to finish buffering, then prepares video before playback. On long answers it generates later sections while earlier ones play. The picture can fall behind on a busy Mac.

## What you need

- Apple Silicon Mac, desktop Chrome, a microphone and access to English **Dictate** and **Read Aloud** controls on chatgpt.com.
- Git, Node.js 22 or newer with npm, [uv](https://docs.astral.sh/uv/), FFmpeg including ffprobe, and several GB of free space. With Homebrew you can install missing tools with `brew install git node uv ffmpeg`.
- A square, front-facing PNG or JPEG with a single face, good lighting and the entire chin in frame. Keep it outside the repository. The example uses `~/Pictures/portrait.png`.

The underlying [AvatarForcing](https://github.com/TaekyungKi/AvatarForcing) project by Taekyung Ki and collaborators drives motion from audio. [John Robinson’s AvatarForcing MLX port](https://github.com/johnrobinsn/avatarforcing-mlx) runs it locally with MLX and PyTorch on Apple Silicon. Black Orb supplies the browser integration, listening and playback controls, and local rendering helper. Read the [upstream license](https://github.com/johnrobinsn/avatarforcing-mlx/blob/main/LICENSE) and [attribution and component terms](https://github.com/johnrobinsn/avatarforcing-mlx/blob/main/NOTICE) before downloading. The port is for noncommercial use. The setup below pins the tested port and downloads its models separately from their sources.

## One-time setup

Open a new Terminal window. These commands use two sibling folders inside a new folder in your home directory.

```sh
mkdir -p "$HOME/BlackOrbMac"
cd "$HOME/BlackOrbMac"
git clone https://github.com/AninaLam/black-orb.git
git clone https://github.com/johnrobinsn/avatarforcing-mlx.git
cd avatarforcing-mlx
git checkout d83df52b1d891cae7d12d68b247af7be6e6def07
uv sync --python 3.11
uv run avatarforcing-mlx download
```

Wait for the download to finish. If a model host rate-limits you, see the [upstream download instructions](https://github.com/johnrobinsn/avatarforcing-mlx#install). Once the model files are in place, prepare the extension.

```sh
cd "$HOME/BlackOrbMac/black-orb"
npm ci --prefix mac --ignore-scripts
node mac/setup.mjs
```

1. Open `chrome://extensions`. Disable any other copy of Black Orb. Turn on **Developer mode** and click **Load unpacked**.
2. Press **Command + Shift + G**, paste `~/Library/Application Support/Black Orb Face/extension`, press Return and select that folder. The setup command creates this paired folder. Keep it private.
3. Refresh your ChatGPT tabs. Open a text chat with a short reply you can replay.

## Start Face

In a Terminal window run the following, replacing the last path with your own portrait. Leave this window open during the conversation.

```sh
cd "$HOME/BlackOrbMac/black-orb"
node mac/start.mjs "../avatarforcing-mlx/.venv/bin/python" "$HOME/Pictures/portrait.png"
```

1. Open **Voice orb → Face → Replay last reply**. The microphone stays off. The first replay loads the model and can take a while. You should see listening motion and then hear the original reply with video.
2. Choose **Start talking** for hands-free turns. Allow microphone access, choose a pause and keep this tab visible.
3. Pause or end the turn to switch to **Orb**. The portrait for Face comes from the helper command. **Customize** separately changes the orb, name and greeting.
4. To stop the helper, end the session, then press **Control + C** in its Terminal window. To change the face, run the start command again with a different picture.

## Data and permissions

- The Face edition adds a Chrome service worker, access to the loopback host and a page audio script. The helper listens only on this Mac. The extension contacts `127.0.0.1:17634`. A fresh local key pairs each installation. Setup reuses that pairing on updates.
- In Face mode the extension buffers Read Aloud in the page, sends a lower-rate copy to the local helper to generate motion, and plays the original sound with the video. Page scripts can observe page audio messages. Use only in a trusted browser environment. Listening motion runs without a camera or microphone feed to the renderer.
- During rendering, temporary audio and video segments are written in the system temporary directory under `orb-utterance-*`. They are removed on normal cleanup. A crash may leave temporary files behind. The helper checks Mac GPU load and whether Blender is busy before opening a session.
- The helper reads your chosen portrait locally. Never publish your generated extension, pairing file, portrait, private chat screenshots or logs. To uninstall, end the session, stop the helper, remove the Chrome extension and delete `~/Library/Application Support/Black Orb Face`. Upstream model files remain in `~/.cache/avatarforcing-mlx` unless you remove them separately.

## Troubleshooting

| Symptom | Try this |
| --- | --- |
| Only Orb appears | Disable the regular edition, load the generated folder and refresh ChatGPT. |
| Face is waiting for the Mac | Check the helper window, the portrait path, FFmpeg and the model download. Let heavy GPU tasks finish. |
| Face says occupied after End | Wait for the previous worker to close before starting again. |
| Audio takes a long time | Test a shorter reply. Face buffers the original audio first. Use Orb when speed matters. |
| Playback is unavailable | Test the same reply with ChatGPT’s own Read Aloud button. Page changes and media restrictions can interrupt capture. |

From the repository root, run `npm test --prefix mac` for the automated checks. These exercise local pairing, audio capture, session cleanup, video assembly and playback timing. They do not sign in, open a microphone or run the model. A separate Apple Silicon check produced moving listening frames and a short video from a test tone. End-to-end behavior in a new Chrome profile still needs live testing.
