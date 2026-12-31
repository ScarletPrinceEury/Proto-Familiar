"""Keep the request pipe out of other libraries' way (0.14.192).

On Windows, some native libraries (numpy, onnxruntime) ask the system about
stdin while they load. That question waits for as long as somebody is already
waiting to read from the same pipe, and the MCP server always is. The store
loads numpy on its first use (through sqlite-vec), so the first call after a
start hung until the next request happened to come in.

So the server reads its requests from a handle of its own, and what everybody
else sees as stdin is empty. That holds for any library loaded later, costs no
start-up time, and unlike loading the embedding model up front it can't make a
start wait for a download.
"""

from __future__ import annotations

import os
import sys


def move_stdin_out_of_the_way() -> None:
    """Call once, before anything reads stdin. Does nothing off Windows. If it
    can't be done, stdin stays as it was: slower on the first call, not broken."""
    if sys.platform != "win32":
        return
    try:
        own = os.dup(0)
        try:
            nothing = os.open(os.devnull, os.O_RDONLY)
            try:
                os.dup2(nothing, 0)
            finally:
                os.close(nothing)
        except OSError:
            os.close(own)
            raise
        sys.stdin = os.fdopen(own, "r", encoding="utf-8")
    except OSError as err:
        print(f"[phylactery] couldn't move stdin out of the way ({err}); the first call may be slow", file=sys.stderr)
