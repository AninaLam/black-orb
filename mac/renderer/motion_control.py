"""A rendered speech tail stays the listening origin until playback releases it."""
class PlaybackMotionGate:
    def __init__(self):
        self.owner = None

    def rendered(self, ident):
        self.owner = ident

    def release(self, ident):
        if self.owner == ident:
            self.owner = None

    @property
    def may_listen(self):
        return self.owner is None
