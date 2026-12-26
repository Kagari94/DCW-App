"""Fixed, bounded directory verifier; does not run user/model commands."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

private = Path(sys.argv[1], 'private')
private.mkdir(mode=0o700)
with tempfile.TemporaryDirectory(dir=private) as directory:
    child = subprocess.run([sys.executable, '-c', 'import pathlib,sys;pathlib.Path(sys.argv[1],"child.txt").write_text("nested-child")', directory], capture_output=True, text=True, timeout=20)
    if child.returncode:
        raise RuntimeError(child.stderr)
    if Path(directory, 'child.txt').read_text() != 'nested-child':
        raise RuntimeError('Nested Python readback mismatch')
    os.chmod(directory, 0o700)
with tempfile.TemporaryDirectory() as default_directory:
    Path(default_directory, 'temp.txt').write_text('private-temp')
Path(private, 'host.txt').write_text('normal-host-proof')
print(json.dumps({'nestedChild': True, 'privateCleanup': not os.path.exists(directory), 'defaultTempCleanup': not os.path.exists(default_directory)}))
