"""Keep Python's private-directory ACL usable by the current restricted token."""
import ctypes
from ctypes import wintypes
import json
import operator
import os
import sys


def install():
    context = os.environ.get('COMPANION_PYTHON_PRIVATE_DIRS')
    if os.name != 'nt' or not context or getattr(os.mkdir, '_companion_private_directories', False):
        return
    if len(context) > 65536:
        raise RuntimeError('Invalid companion Python directory context')
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    security = ctypes.WinDLL('advapi32', use_last_error=True)

    class Attributes(ctypes.Structure):
        _fields_ = [('length', wintypes.DWORD), ('descriptor', ctypes.c_void_p), ('inherit', wintypes.BOOL)]

    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    kernel.CreateDirectoryW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(Attributes)]
    kernel.CreateDirectoryW.restype = wintypes.BOOL
    security.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    security.OpenProcessToken.restype = wintypes.BOOL
    security.IsTokenRestricted.argtypes = [wintypes.HANDLE]
    security.IsTokenRestricted.restype = wintypes.BOOL
    security.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    security.GetTokenInformation.restype = wintypes.BOOL
    security.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
    security.ConvertSidToStringSidW.restype = wintypes.BOOL
    security.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
    security.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = wintypes.BOOL

    def token_info(token, kind):
        needed = wintypes.DWORD()
        security.GetTokenInformation(token, kind, None, 0, ctypes.byref(needed))
        if not 8 <= needed.value <= 65536:
            raise ctypes.WinError(ctypes.get_last_error())
        buffer = ctypes.create_string_buffer(needed.value)
        if not security.GetTokenInformation(token, kind, buffer, len(buffer), ctypes.byref(needed)):
            raise ctypes.WinError(ctypes.get_last_error())
        return buffer

    def sid_string(pointer):
        string = ctypes.c_void_p()
        if not security.ConvertSidToStringSidW(pointer, ctypes.byref(string)):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            return ctypes.wstring_at(string)
        finally:
            kernel.LocalFree(string)

    token = wintypes.HANDLE()
    if not security.OpenProcessToken(kernel.GetCurrentProcess(), 8, ctypes.byref(token)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if not security.IsTokenRestricted(token):
            return
        user = token_info(token, 1)
        user_sid = sid_string(ctypes.c_void_p.from_buffer(user).value)
        groups = token_info(token, 11)
        class SidAndAttributes(ctypes.Structure):
            _fields_ = [('sid', ctypes.c_void_p), ('attributes', wintypes.DWORD)]
        offset = ctypes.sizeof(ctypes.c_void_p)
        count = wintypes.DWORD.from_buffer(groups).value
        if offset + count * ctypes.sizeof(SidAndAttributes) > len(groups):
            raise RuntimeError('Invalid restricted SID list')
        restricting = {sid_string(SidAndAttributes.from_buffer(groups, offset + index * ctypes.sizeof(SidAndAttributes)).sid) for index in range(count)}
    finally:
        kernel.CloseHandle(token)

    config = json.loads(context)
    if config.get('version') != 1 or not isinstance(config.get('roots'), list) or not 1 <= len(config['roots']) <= 19:
        raise RuntimeError('Invalid companion Python directory roots')
    roots = []
    for item in config['roots']:
        directory, sid = item['path'], item['sid']
        if not isinstance(directory, str) or not os.path.isabs(directory) or sid not in restricting or not sid.startswith('S-1-4-'):
            raise RuntimeError('Python directory capability is not in the actual restricted token')
        roots.append((os.path.normcase(os.path.realpath(directory)), sid))
    roots.sort(key=lambda item: len(item[0]), reverse=True)
    original = os.mkdir

    def mkdir(path, mode=0o777, *, dir_fd=None):
        if operator.index(mode) != 0o700 or dir_fd is not None:
            return original(path, mode, dir_fd=dir_fd)
        value = os.fspath(path)
        physical = os.path.normcase(os.path.realpath(os.path.abspath(os.fsdecode(value))))
        capability = next((sid for root, sid in roots if physical == root or physical.startswith(root.rstrip('\\') + '\\')), None)
        if capability is None:
            return original(path, mode, dir_fd=dir_fd)
        # An explicit protected ACL bypasses both parent inheritance and the
        # token's default DACL. Cover the normal-user and restricting-SID access
        # checks at creation, keeping privacy and excluding ACL/owner management
        # from the capability. The kernel still checks access to the parent.
        sys.audit('os.mkdir', value, mode, -1)
        # OWNER RIGHTS is local to this directory: inheriting that pseudo-SID
        # also restricts assigning a nested private ACL on Windows. Explicit
        # user/capability entries inherit normally. Keep the SDK's directory
        # delete-child guard so a protected child cannot be removed via its parent.
        sddl = f'D:P(D;CI;0x40;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;FA;;;OW)(A;OICI;FA;;;{user_sid})(A;OICI;0x1301bf;;;{capability})'
        descriptor = ctypes.c_void_p()
        if not security.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, ctypes.byref(descriptor), None):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if '\x00' in os.fsdecode(value):
                raise ValueError('embedded null character')
            attributes = Attributes(ctypes.sizeof(Attributes), descriptor, False)
            if not kernel.CreateDirectoryW(os.fsdecode(value), ctypes.byref(attributes)):
                code = ctypes.get_last_error()
                raise OSError(0, ctypes.FormatError(code), value, code)
        finally:
            kernel.LocalFree(descriptor)

    mkdir._companion_private_directories = True
    os.mkdir = mkdir
