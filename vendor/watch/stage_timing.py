"""Measured stage times and known facts for one local run. Never estimates or infers."""
from __future__ import annotations

import time
from contextlib import contextmanager

SCHEMA_VERSION = 1
# Pipeline order. A stage that did not run stays None, which is different from 0 ms.
STAGES = ('metadataCaptions', 'mediaReuse', 'download', 'probe', 'frameExtraction',
          'audioExtraction', 'transcription', 'reportRendering')


class StageRecorder:
    """Collect elapsed time per stage on a monotonic clock. Pass a fake clock (seconds) in tests."""

    def __init__(self, clock=time.monotonic):
        self._clock = clock
        self._started = clock()
        self._elapsed = {}
        self._facts = {}

    def begin(self, name: str):
        """Start a stage and return the function that ends it. Repeated stages add up."""
        if name not in STAGES:
            raise ValueError(f'Unknown stage: {name}')
        started = self._clock()
        finished = False

        def end() -> None:
            nonlocal finished
            if not finished:
                finished = True
                self._elapsed[name] = self._elapsed.get(name, 0.0) + max(0.0, self._clock() - started)
        return end

    @contextmanager
    def stage(self, name: str):
        """Time a block. The time is kept when the block fails, including on SystemExit."""
        end = self.begin(name)
        try:
            yield
        finally:
            end()

    def note(self, **facts) -> None:
        self._facts.update(facts)

    def snapshot(self) -> dict:
        def ms(seconds):
            return None if seconds is None else round(seconds * 1000, 1)
        return {'schemaVersion': SCHEMA_VERSION,
                'totalMs': ms(max(0.0, self._clock() - self._started)),
                'ms': {name: ms(self._elapsed.get(name)) for name in STAGES},
                **self._facts}
