"""Process-local startup hook for confined automation, never global site-packages."""
import importlib.machinery
import importlib.util
import os
import sys

try:
    # Prepending our directory must not hide the project's existing startup hook.
    # Execute the next sitecustomize under its usual module identity and paths.
    _own = os.path.normcase(os.path.realpath(os.path.dirname(__file__)))
    _paths = [p for p in sys.path if os.path.normcase(os.path.realpath(p or os.getcwd())) != _own]
    _spec = importlib.machinery.PathFinder.find_spec('sitecustomize', _paths)
    if _spec and _spec.loader:
        _module = importlib.util.module_from_spec(_spec)
        sys.modules['sitecustomize'] = _module
        _spec.loader.exec_module(_module)
finally:
    _compat = importlib.util.spec_from_file_location('_companion_private_dirs', os.path.join(os.path.dirname(__file__), 'companion_private_dirs.py'))
    _compat_module = importlib.util.module_from_spec(_compat)
    _compat.loader.exec_module(_compat_module)
    _compat_module.install()
