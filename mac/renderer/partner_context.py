"""Bounded, ephemeral partner cues for AvatarForcing's third CFG branch."""
import base64
import io
import threading
import time
from collections import deque
import mlx.core as mx
import numpy as np
from PIL import Image

class PartnerContext:
    def __init__(self, pipe, clock=time.monotonic):
        self.pipe = pipe
        self.clock = clock
        self.lock = threading.Lock()
        self.audio = deque()
        self.audio_bytes = 0
        self.image = None
        self.voice_enabled = True
        self.camera_enabled = False
        self.last_encoded = 0
        self.audio_features = None
        self.image_encoded = None
        self.motion = None
        self.playing = False
        self.audio_at = 0

    def receive(self, message):
        kind = message["type"]
        with self.lock:
            if kind == "partner_playback":
                self.playing = message.get("playing") is True
            elif kind == "partner_enabled":
                self.voice_enabled = message.get("voice") is True
                self.camera_enabled = message.get("camera") is True
                if not self.voice_enabled:
                    self.audio.clear()
                    self.audio_bytes = 0
                if not self.camera_enabled:
                    self.image = None
            elif kind == "partner_audio":
                if not self.voice_enabled:
                    return
                data = base64.b64decode(message["pcm"], validate=True)
                if not data or len(data) > 4096 or len(data) % 2:
                    return
                self.audio.append(data)
                self.audio_at = self.clock()
                self.audio_bytes += len(data)
                while self.audio_bytes > 32000 * 4:
                    self.audio_bytes -= len(self.audio.popleft())
            elif kind == "partner_frame" and self.camera_enabled:
                if len(message.get("image", "")) <= 150000:
                    self.image = message["image"]

    def condition(self, length):
        now = self.clock()
        with self.lock:
            voice, camera = self.voice_enabled, self.camera_enabled
            if not voice or now - self.audio_at > 1.5:
                self.audio.clear()
                self.audio_bytes = 0
            raw = b"".join(self.audio) if voice else b""
            encoded = self.image if camera else None
        if not raw:
            self.audio_features = None
        if not encoded:
            self.image_encoded = None
            self.motion = None
        if voice and raw and (self.audio_features is None or now - self.last_encoded > .45):
            pcm = np.frombuffer(raw, dtype="<i2").astype(np.float32)[-38400:] / 32768
            pcm = np.pad(pcm, (max(0, 38400 - len(pcm)), 0))
            self.audio_features = self.pipe.audio_features(pcm, 60)
            mx.eval(self.audio_features)
            self.last_encoded = now
        if encoded and encoded != self.image_encoded:
            data = base64.b64decode(encoded, validate=True)
            image = Image.open(io.BytesIO(data))
            if image.size != (512, 512):
                raise ValueError("Camera cue must be a 512px crop")
            self.motion = self.pipe.user_motion(np.array(image.convert("RGB"))[None])
            mx.eval(self.motion)
            self.image_encoded = encoded
        null = mx.zeros((1, length, 512), dtype=mx.float32)
        audio = self.audio_features[:, -length:] if voice and self.audio_features is not None else null
        motion = mx.repeat(self.motion, length, axis=1) if encoded and self.motion is not None else null
        return audio, motion
