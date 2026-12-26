"""Run Pocket in its own process, with bounded logs that outlive the backend."""
import argparse
import io
import json
import os
from pathlib import Path
import re
import runpy
import sys
import threading
from urllib.parse import urlsplit, urlunsplit


def redact(text):
    text = re.sub(r"(?i)\bBearer\s+[^\s\"',}]+", "Bearer [redacted]", text)
    text = re.sub(r"(?i)((?:authorization|x-app-token|api[_-]?key|access[_-]?token|password|secret)[\"']?\s*[:=]\s*[\"']?)[^\s\"',}\r\n]+", r"\1[redacted]", text)
    text = re.sub(r"\b(?:sk-|hf_)[a-zA-Z0-9_-]{8,}", "[redacted]", text)

    def url(match):
        try:
            value = urlsplit(match.group(0))
            return urlunsplit((value.scheme, value.netloc.rsplit('@', 1)[-1], value.path,
                               '[redacted]' if value.query else '', value.fragment))
        except ValueError:
            return '[invalid URL]'
    return re.sub(r"https?://[^\s\"'<>]+", url, text)


class RollingOutput(io.TextIOBase):
    # Pocket owns this writer directly. No pipe-draining Node helper/service is
    # required, so stopping the companion backend cannot break voice stdout.
    def __init__(self, file, limit=5 * 1024 * 1024):
        self.file = Path(file)
        self.limit = limit
        self.pending = ''
        self.lock = threading.RLock()

    @property
    def encoding(self):
        return 'utf-8'

    def writable(self):
        return True

    def isatty(self):
        return False

    def _append(self, text):
        data = redact(text).encode('utf-8', errors='replace')
        if len(data) > self.limit:
            data = b'[Oversized diagnostic line truncated]\n' + data[-max(0, self.limit - 100):]
        if self.file.exists() and self.file.stat().st_size + len(data) > self.limit:
            for index in range(3, 0, -1):
                old = self.file if index == 1 else Path(str(self.file) + '.' + str(index - 1))
                new = Path(str(self.file) + '.' + str(index))
                new.unlink(missing_ok=True)
                if old.exists():
                    old.replace(new)
        with self.file.open('ab') as stream:
            stream.write(data)

    def write(self, text):
        with self.lock:
            self.pending += str(text)
            while '\n' in self.pending:
                line, self.pending = self.pending.split('\n', 1)
                self._append(line + '\n')
            if len(self.pending) > 65536:
                self._append('[Oversized unterminated diagnostic line omitted]\n')
                self.pending = ''
        return len(text)

    def flush(self):
        with self.lock:
            if self.pending:
                self._append(self.pending + '\n')
                self.pending = ''


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--companion-pocket-tts-serve', action='store_true', required=True)
    parser.add_argument('--log-root', required=True)
    parser.add_argument('--log-file', required=True)
    parser.add_argument('--bootstrap-log', required=True)
    options, rest = parser.parse_known_args()
    root = Path(options.log_root).resolve()
    file = Path(options.log_file).resolve()
    bootstrap = Path(options.bootstrap_log).resolve()
    if file.parent != root / 'Voice' or bootstrap.parent != root / 'Voice':
        raise ValueError('Voice diagnostics must stay inside the selected log root.')
    file.parent.mkdir(parents=True, exist_ok=True)
    active = root / '.active'
    active.mkdir(exist_ok=True)
    marker = active / (str(os.getpid()) + '-voice.json')
    files = [file, *(Path(str(file) + '.' + str(n)) for n in range(1, 4)), bootstrap]
    marker.write_text(json.dumps({'pid': os.getpid(), 'files': [str(p.relative_to(root)) for p in files]}), encoding='utf-8')
    output = RollingOutput(file)
    previous = sys.stdout, sys.stderr
    sys.stdout = sys.stderr = output
    try:
        output.write('Pocket TTS PID: ' + str(os.getpid()) + '\nPython: ' + sys.executable + '\n')
        # Preserve the actual Pocket CLI contract, config/voice paths and precision.
        sys.argv = ['pocket-tts', 'serve', *(rest[1:] if rest[:1] == ['--'] else rest)]
        runpy.run_module('pocket_tts', run_name='__main__')
    except BaseException as error:
        if isinstance(error, SystemExit) and error.code in (None, 0):
            return 0
        import traceback
        traceback.print_exc(file=output)
        return error.code if isinstance(error, SystemExit) and isinstance(error.code, int) else 1
    finally:
        output.flush()
        sys.stdout, sys.stderr = previous
        marker.unlink(missing_ok=True)


if __name__ == '__main__':
    sys.exit(main())
