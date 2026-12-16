"""One local MLX thread, one continuous HLS timeline per spoken reply.

JSON lines on stdin/stdout; all diagnostics go to stderr. No microphone,
conversation model, network listener, or local configuration is opened here.
"""
import base64
import json
import os
import queue
import sys
import threading
import time
from fractions import Fraction
from pathlib import Path

import av
import mlx.core as mx
import numpy as np
import torch
import io
from PIL import Image
from avatarforcing_mlx import media
from avatarforcing_mlx.pipeline import AvatarPipeline
from avatarforcing_mlx.sampler import FlowSamplerMLX
from partner_context import PartnerContext
from motion_control import PlaybackMotionGate
from portrait import fill_side_padding

GUIDANCE = float(os.environ.get("LOCAL_FACE_GUIDANCE", "2.0"))
NFE = int(os.environ.get("LOCAL_FACE_NFE", "10"))
OUTPUT_SIZE = int(os.environ.get("LOCAL_FACE_OUTPUT_SIZE", "512"))
CRF = str(int(os.environ.get("LOCAL_FACE_CRF", "18")))
REACTIONS = os.environ.get("LOCAL_FACE_REACTIONS", "0") == "1"
PARTNER_SCALE = float(os.environ.get("LOCAL_FACE_PARTNER_SCALE", "0.5"))
SEED = int(os.environ.get("LOCAL_FACE_SEED", "7"))
REANCHOR_FRAMES = round(float(os.environ.get("LOCAL_FACE_REANCHOR_SECONDS", "0")) * 25)
REANCHOR_BLEND = round(float(os.environ.get("LOCAL_FACE_REANCHOR_BLEND_SECONDS", "1.2")) * 25)
HANDOFF_BLEND = round(float(os.environ.get("LOCAL_FACE_HANDOFF_BLEND_SECONDS", "0")) * 25)
LISTENING_SCALE = float(os.environ.get("LOCAL_FACE_LISTENING_MOTION_SCALE", "1"))
TRUE_SILENCE = os.environ.get("LOCAL_FACE_TRUE_SILENCE", "0") == "1"
HOLD_MOTION = os.environ.get("LOCAL_FACE_HOLD_MOTION", "0") == "1"
CENTERING_STRENGTH = float(os.environ.get("LOCAL_FACE_CENTERING_STRENGTH", "0"))
CENTERING_SECONDS = float(os.environ.get("LOCAL_FACE_CENTERING_SECONDS", "1.5"))


class LocalFacePipeline(AvatarPipeline):
    def set_reference(self, image):
        reference = fill_side_padding(image)
        super().set_reference(reference)

    def pixels(self, latent):
        return media.to_uint8(self.decode(latent))


def emit(kind, **fields):
    print(json.dumps({"type": kind, **fields}), flush=True)


commands = queue.Queue(maxsize=48)
cancelled = {}
partner = None


def receive():
    for line in sys.stdin:
        try:
            msg = json.loads(line)
            ident = msg.get("id")
            if msg["type"].startswith("partner_"):
                if partner:
                    partner.receive(msg)
                continue
            if msg["type"] == "cancel":
                cancelled.setdefault(ident, threading.Event()).set()
            commands.put(msg)
        except Exception as error:
            emit("input_error", reason=type(error).__name__)
    commands.put({"type": "shutdown"})


class Reply:
    def __init__(self, pipe, ident, directory, listener=None):
        self.pipe, self.id = pipe, ident
        self.listener = listener
        self.cancel = cancelled.setdefault(ident, threading.Event())
        self.pcm = np.empty(0, dtype=np.int16)
        self.features = np.empty((0, 512), dtype=np.float32)
        self.position = 0
        self.audio_position = 0
        self.latents = None
        self.rng = np.random.default_rng(SEED)
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.output = av.open(str(self.directory / "index.m3u8"), "w", format="hls", options={
            "hls_time": "0.4", "hls_list_size": "0", "hls_playlist_type": "event",
            "hls_flags": "independent_segments+temp_file",
            "hls_segment_filename": str(self.directory / "segment%d.ts"),
        })
        self.video = self.output.add_stream("libx264", rate=25)
        self.video.width = self.video.height = OUTPUT_SIZE
        self.video.pix_fmt = "yuv420p"
        self.video.options = {"preset": "veryfast", "tune": "zerolatency", "crf": CRF, "g": "10", "keyint_min": "10", "sc_threshold": "0", "bf": "0"}
        self.audio = self.output.add_stream("aac", rate=16000)
        self.audio.layout = "mono"
        self.sealed = False
        self.sampler = FlowSamplerMLX(pipe.flow, nfe=NFE, a_cfg_scale=GUIDANCE, u_cfg_scale=PARTNER_SCALE)
        self.sampler.reset(1, with_user=REACTIONS)

    def noise(self, n):
        return mx.array(self.rng.standard_normal((1, n, 512)).astype(np.float32))

    def window(self, lo, length):
        part = self.features[max(0, lo):lo + length]
        if not len(part):
            part = self.features[-1:]
        if len(part) < length:
            part = np.concatenate([part, np.repeat(part[-1:], length - len(part), axis=0)])
        return mx.array(part[None])

    def append(self, raw):
        self.pcm = np.concatenate([self.pcm, np.frombuffer(raw, dtype="<i2")])
        if len(self.pcm) > 16000 * 300:
            raise ValueError("Reply exceeded five-minute media bound")
        # Keep a bounded wav2vec window; include at least two seconds before
        # the next unrendered frame. Past latent history stays in the sampler.
        first = max(0, min(self.position - 50, len(self.pcm) // 640 - 200))
        pcm = self.pcm[first * 640:].astype(np.float32) / 32768
        count = int(np.ceil(len(pcm) / 640))
        feats = self.pipe.audio_features(pcm, count)
        mx.eval(feats)
        self.features = np.concatenate([self.features[:first], np.array(feats)[0]], axis=0)
        self.render(False)

    def render(self, final):
        available = int(np.ceil(len(self.pcm) / 640)) if final else len(self.pcm) // 640
        if not available or (self.listener is None and self.latents is None and available < 50 and not final):
            return
        if self.latents is None and self.listener is None:
            cues = partner.condition(50) if REACTIONS else (None, None)
            self.latents = self.sampler.prime(self.window(0, 50), self.pipe.r_s, self.noise(50), *cues)
            mx.eval(self.latents, self.sampler.kv_cache)
        while self.position < available and not self.cancel.is_set():
            count = min(10, available - self.position)
            if count < 10 and not final:
                break
            if self.listener is not None:
                latent = self.listener.advance(self.window(self.position, 10), mode="speaking")[:, :count]
                self.listener.presented = latent  # The final partial block may display fewer than ten frames.
            elif self.position < 50:
                latent = self.latents[:, self.position:self.position + count]
            else:
                cues = partner.condition(12) if REACTIONS else (None, None)
                self.latents = self.sampler.step(self.window(self.position - 2, 12), self.pipe.r_s,
                    self.latents, self.noise(10), self.position - 2, *cues)
                latent = self.latents[:, -10:][:, :count]
                mx.eval(latent, self.sampler.kv_cache)
            frames = self.pipe.pixels(latent)
            for index, rgb in enumerate(frames):
                frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")
                if OUTPUT_SIZE != 512:
                    frame = frame.reformat(width=OUTPUT_SIZE, height=OUTPUT_SIZE, format="yuv420p", interpolation="LANCZOS")
                frame.pts, frame.time_base = self.position + index, Fraction(1, 25)
                for packet in self.video.encode(frame):
                    self.output.mux(packet)
            self.position += count
            end = min(len(self.pcm), self.position * 640)
            # AAC packets keep the original PCM sample timeline used by the
            # browser's playback receipts. Never re-synthesize or time-stretch.
            while self.audio_position < end:
                stop = min(end, self.audio_position + 1024)
                pcm = self.pcm[self.audio_position:stop].astype(np.float32)[None] / 32768
                frame = av.AudioFrame.from_ndarray(pcm, format="flt", layout="mono")
                frame.sample_rate = 16000
                frame.pts, frame.time_base = self.audio_position, Fraction(1, 16000)
                for packet in self.audio.encode(frame):
                    self.output.mux(packet)
                self.audio_position = stop
            if self.position % 50 == 0:
                emit("progress", id=self.id, frames=self.position)

    def close(self):
        if self.sealed:
            return
        self.sealed = True
        try:
            for stream in (self.video, self.audio):
                for packet in stream.encode():
                    self.output.mux(packet)
        finally:
            self.output.close()


class Listener:
    def __init__(self, pipe):
        self.pipe = pipe
        self.rng = np.random.default_rng(SEED)
        noise = self.rng.standard_normal(80000).astype(np.float32)
        spectrum = np.fft.rfft(noise)
        spectrum /= np.sqrt(np.maximum(1, np.arange(len(spectrum))))
        pcm = np.fft.irfft(spectrum, n=len(noise)).astype(np.float32)
        pcm *= 10 ** (-50 / 20) / max(float(np.sqrt(np.mean(pcm ** 2))), 1e-6)
        if TRUE_SILENCE:
            pcm.fill(0)
        self.quiet = pipe.audio_features(pcm, 125)
        mx.eval(self.quiet)
        self.sampler = FlowSamplerMLX(pipe.flow, nfe=NFE, a_cfg_scale=GUIDANCE, u_cfg_scale=PARTNER_SCALE)
        self.reset()

    def reset(self):
        self.latents = None
        self.position = 50
        self.last_audio = self.quiet[:, :50]
        self.prime_noise = self.noise(50)
        self.presented = None
        self.blend_from = None
        self.blend_frames = self.blend_position = 0
        self.mode = None
        self.motion_scale = 1.0
        self.motion_mean = mx.zeros((1, 1, 512))
        self.reanchors = 0

    def noise(self, length):
        return mx.array(self.rng.standard_normal((1, length, 512)).astype(np.float32))

    def quiet_window(self, length):
        indices = mx.array(np.arange(self.position - length, self.position) % 125)
        return self.quiet[:, indices]

    def advance(self, audio, allow_reanchor=False, mode="listening"):
        """Keep one motion history across listening and spoken PCM timelines."""
        rolling = REANCHOR_FRAMES > 0
        reanchor = self.latents is not None and self.position >= (50 + REANCHOR_FRAMES if rolling else 1100) and (rolling or allow_reanchor)
        changed_mode = self.mode is not None and self.mode != mode
        if self.presented is not None and (reanchor or (changed_mode and HANDOFF_BLEND > 0)):
            self.blend_from = self.presented[:, -1:]
            self.blend_frames = REANCHOR_BLEND if reanchor else HANDOFF_BLEND
            self.blend_position = 0
        self.mode = mode
        if self.latents is None or reanchor:
            self.position = 50
            self.sampler.reset(1, with_user=True)
            # Prime with actual recent avatar audio, rather than inserting quiet
            # features in the middle of a spoken syllable. A stable C primer
            # renews the motion history without picking an unrelated seed.
            history = self.last_audio if rolling else self.quiet_window(50)
            noise = self.prime_noise if rolling or self.latents is None else self.noise(50)
            self.latents = self.sampler.prime(history, self.pipe.r_s, noise, *partner.condition(50))
            if reanchor:
                self.reanchors += 1
        window = mx.concatenate([self.last_audio[:, -2:], audio], axis=1)
        self.latents = self.sampler.step(window, self.pipe.r_s, self.latents,
            self.noise(10), self.position - 2, *partner.condition(12))
        self.position += 10
        self.last_audio = mx.concatenate([self.last_audio, audio], axis=1)[:, -50:]
        mx.eval(self.latents, self.sampler.kv_cache)
        result = self.latents[:, -10:]
        target_scale = LISTENING_SCALE if mode == "listening" else 1.0
        scales = np.linspace(self.motion_scale, target_scale, 11, dtype=np.float32)[1:]
        self.motion_scale = target_scale
        result = result * mx.array(scales[None, :, None])
        if CENTERING_STRENGTH > 0:
            # Remove part of sustained motion toward zero delta (the reference
            # portrait). Fast changes such as syllables and brief glances remain.
            # This is a motion bias, not independent eye tracking or gaze control.
            alpha = 1 - np.exp(-1 / (25 * CENTERING_SECONDS))
            centred = []
            for index in range(10):
                frame = result[:, index:index + 1]
                self.motion_mean = self.motion_mean * (1 - alpha) + frame * alpha
                centred.append(frame - self.motion_mean * CENTERING_STRENGTH)
            result = mx.concatenate(centred, axis=1)
        if self.blend_from is not None and self.blend_frames > 0:
            weights = np.minimum(1, (self.blend_position + np.arange(1, 11)) / self.blend_frames)
            weights = weights * weights * (3 - 2 * weights)
            weights = mx.array(weights.astype(np.float32)[None, :, None])
            result = self.blend_from * (1 - weights) + result * weights
            self.blend_position += 10
            if self.blend_position >= self.blend_frames:
                self.blend_from = None
        self.presented = result
        mx.eval(result)
        return result

    def step(self):
        start = time.perf_counter()
        reanchor = self.latents is None or self.position >= (50 + REANCHOR_FRAMES if REANCHOR_FRAMES else 1100)
        indices = mx.array(np.arange(self.position, self.position + 10) % 125)
        pixels = self.pipe.pixels(self.advance(self.quiet[:, indices], allow_reanchor=True))
        frames = []
        for pixel in pixels:
            stream = io.BytesIO()
            Image.fromarray(pixel).save(stream, format="JPEG", quality=92, subsampling=0)
            frames.append(base64.b64encode(stream.getvalue()).decode())
        emit("listener_frames", frames=frames, transition=reanchor, motion_position=self.position, reanchors=self.reanchors)
        return time.perf_counter() - start


def main():
    global partner
    threading.Thread(target=receive, daemon=True).start()
    mx.set_default_device(mx.gpu)
    mx.set_memory_limit(3 * 1024**3)
    mx.set_cache_limit(128 * 1024**2)
    torch.set_num_threads(4)
    torch.mps.set_per_process_memory_fraction(.40)
    pipe = LocalFacePipeline(nfe=NFE, a_cfg_scale=GUIDANCE)
    pipe.set_reference(media.load_image(os.environ["LOCAL_FACE_PORTRAIT"]))
    partner = PartnerContext(pipe)
    listener = Listener(pipe) if REACTIONS and os.environ.get("LOCAL_FACE_EMIT_LISTENING", "1") == "1" else None
    emit("ready", seed=SEED, guidance=GUIDANCE, nfe=NFE, output_size=OUTPUT_SIZE, crf=CRF, reactions=REACTIONS,
         reanchor_frames=REANCHOR_FRAMES, reanchor_blend_frames=REANCHOR_BLEND, handoff_blend_frames=HANDOFF_BLEND,
         listening_motion_scale=LISTENING_SCALE, true_silence=TRUE_SILENCE, hold_motion=HOLD_MOTION,
         centering_strength=CENTERING_STRENGTH, centering_seconds=CENTERING_SECONDS)
    reply = None
    motion_gate = PlaybackMotionGate()
    idle_deadline = time.monotonic()
    while True:
        try:
            msg = commands.get(timeout=.02)
        except queue.Empty:
            if listener and (reply is None or reply.position == 0) and (not HOLD_MOTION or motion_gate.may_listen) and not partner.playing and time.monotonic() >= idle_deadline:
                try:
                    elapsed = listener.step()
                    idle_deadline = time.monotonic() + max(0, .4 / 1.08 - elapsed)
                except Exception as error:
                    emit("listener_error", reason=str(error)[:180])
                    listener.reset()
                    idle_deadline = time.monotonic() + 1
            continue
        ident = msg.get("id")
        try:
            if msg["type"] == "shutdown":
                if reply:
                    reply.close()
                return
            if msg["type"] == "start":
                if reply:
                    reply.close()
                reply = Reply(pipe, ident, msg["directory"], listener)
            elif msg["type"] == "cancel":
                motion_gate.release(ident)
                if reply and reply.id == ident:
                    reply.close()
                    emit("cancelled", id=ident)
                    reply = None
            elif reply and reply.id == ident:
                if msg["type"] == "audio" and not reply.cancel.is_set():
                    reply.append(base64.b64decode(msg["pcm"], validate=True))
                    if reply.position > 0:
                        motion_gate.rendered(ident)
                elif msg["type"] == "finish":
                    reply.render(True)
                    reply.close()
                    if reply.position > 0:
                        motion_gate.rendered(ident)
                    emit("done", id=ident, frames=reply.position, samples=len(reply.pcm), motion_position=listener.position if listener else None)
                    reply = None
        except Exception as error:
            import traceback
            traceback.print_exc(file=sys.stderr)
            emit("error", id=ident, reason=str(error)[:180])
            if reply:
                reply.close()
            motion_gate.release(ident)
            reply = None


if __name__ == "__main__":
    main()
