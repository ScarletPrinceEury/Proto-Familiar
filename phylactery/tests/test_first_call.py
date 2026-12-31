"""The first thing I'm asked after a start gets its answer without a second ask.

On Windows, numpy asks the system about stdin while it loads, and that question
waits for as long as something is already waiting to read from it. The MCP
server always is. So the first call that touched the store hung until the next
request happened to come in (0.14.192). These run the real service over a real
pipe and send exactly one thing at a time.
"""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading

import pytest

ANSWER_IN = 40  # seconds; a slow machine loads numpy in a few


class Service:
    def __init__(self, tmp_path):
        env = {**os.environ, "PHYLACTERY_DB_PATH": str(tmp_path / "p.db"), "PROTO_FAMILIAR_CONSOLIDATE_DISABLED": "1"}
        self.proc = subprocess.Popen(
            [sys.executable, "-m", "phylactery"], env=env, cwd=tmp_path,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        self.lines: queue.Queue = queue.Queue()
        threading.Thread(target=lambda: [self.lines.put(l) for l in self.proc.stdout], daemon=True).start()
        self.send({"id": 1, "method": "initialize", "params": {
            "protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}})
        self.answer(1)
        self.send({"method": "notifications/initialized"})

    def send(self, msg):
        self.proc.stdin.write((json.dumps({"jsonrpc": "2.0", **msg}, ensure_ascii=False) + "\n").encode("utf-8"))
        self.proc.stdin.flush()

    def answer(self, id_):
        while True:
            try:
                msg = json.loads(self.lines.get(timeout=ANSWER_IN))
            except queue.Empty:
                pytest.fail(f"no answer to request {id_} in {ANSWER_IN}s")
            if msg.get("id") == id_:
                return msg["result"]

    def call(self, id_, name, **arguments):
        self.send({"id": id_, "method": "tools/call", "params": {"name": name, "arguments": arguments}})
        return json.loads(self.answer(id_)["content"][0]["text"])


@pytest.fixture
def service(tmp_path):
    s = Service(tmp_path)
    yield s
    if s.proc.poll() is None:
        s.proc.kill()
    s.proc.wait(timeout=10)


def test_the_first_call_is_answered_on_its_own(service):
    assert "error" not in service.call(2, "identity_get_all")


def test_words_arrive_whole_and_closing_the_pipe_ends_it(service):
    text = "Tschüss, Möwe 🐦 – " + "ä" * 70_000
    service.call(2, "identity_set_file", category="custom", filename="gulls.md", content=text)
    assert text in json.dumps(service.call(3, "identity_read_file", category="custom", filename="gulls.md"), ensure_ascii=False)
    service.proc.stdin.close()
    assert service.proc.wait(timeout=20) == 0


def test_if_it_cannot_be_moved_stdin_stays_as_it_was(monkeypatch, capsys):
    from phylactery import stdin_pipe

    def no(*_a):
        raise OSError("nope")

    before = sys.stdin
    monkeypatch.setattr(stdin_pipe.sys, "platform", "win32")
    monkeypatch.setattr(stdin_pipe.os, "dup", no)
    stdin_pipe.move_stdin_out_of_the_way()
    assert sys.stdin is before
    assert "nope" in capsys.readouterr().err
