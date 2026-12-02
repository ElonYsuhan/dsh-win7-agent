"""One trusted-script execution. This process has the current user's OS access."""
import contextlib
import ctypes
import io
import json
import os
import re
import sys
import time
import traceback


class BoundedText(io.TextIOBase):
    def __init__(self, limit):
        self.limit = limit
        self.parts = []
        self.size = 0

    def write(self, value):
        size = len(value.encode('utf-8'))
        if self.size + size > self.limit:
            raise OverflowError('Python log limit exceeded')
        self.size += size
        self.parts.append(value)
        return len(value)

    def getvalue(self):
        text = ''.join(self.parts)
        return re.sub(r'(?i)(bearer\s+|(?:password|token|api[_-]?key|secret)\s*[:=]\s*)\S+',
                      r'\1[redacted]', text)


def track_process_tree(memory_mb):
    # Job handles close on abrupt termination too, reclaiming spawned descendants.
    # Job objects enforce lifecycle/resource bounds, not filesystem isolation.
    if sys.platform != 'win32':
        raise RuntimeError('Unsupported Python worker platform')
    from ctypes import wintypes

    class Basic(ctypes.Structure):
        _fields_ = [('process_time', ctypes.c_longlong), ('job_time', ctypes.c_longlong),
                    ('flags', wintypes.DWORD), ('min_ws', ctypes.c_size_t),
                    ('max_ws', ctypes.c_size_t), ('active_processes', wintypes.DWORD),
                    ('affinity', ctypes.c_size_t), ('priority', wintypes.DWORD),
                    ('scheduling', wintypes.DWORD)]

    class Counters(ctypes.Structure):
        _fields_ = [(name, ctypes.c_ulonglong) for name in
                    ['read_ops', 'write_ops', 'other_ops', 'read_bytes', 'write_bytes', 'other_bytes']]

    class Extended(ctypes.Structure):
        _fields_ = [('basic', Basic), ('io', Counters), ('process_memory', ctypes.c_size_t),
                    ('job_memory', ctypes.c_size_t), ('peak_process', ctypes.c_size_t),
                    ('peak_job', ctypes.c_size_t)]

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int,
                                               ctypes.c_void_p, wintypes.DWORD]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.QueryInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int,
                                                 ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.CreateJobObjectW(None, None)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    info = Extended()
    info.basic.flags = 0x2000 | 0x200 | 0x8  # KILL_ON_JOB_CLOSE, JOB_MEMORY, ACTIVE_PROCESS
    info.basic.active_processes = 8
    info.job_memory = memory_mb * 1024 * 1024
    if not kernel.SetInformationJobObject(handle, 9, ctypes.byref(info), ctypes.sizeof(info)):
        kernel.CloseHandle(handle)
        raise ctypes.WinError(ctypes.get_last_error())
    if not kernel.AssignProcessToJobObject(handle, kernel.GetCurrentProcess()):
        kernel.CloseHandle(handle)
        raise RuntimeError('Python worker process tracking unavailable')
    # Keep this non-inherited handle open until interpreter exit.
    def metrics():
        counters = Extended()
        if not kernel.QueryInformationJobObject(handle, 9, ctypes.byref(counters),
                                                ctypes.sizeof(counters), None):
            return None
        return counters.peak_job
    return metrics


def validate_json(value, depth=0, budget=None):
    if budget is None:
        budget = [0]
    budget[0] += 1
    if depth > 32 or budget[0] > 20000:
        raise ValueError('Python result structure limit exceeded')
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str):
                raise TypeError('Python result keys must be strings')
            validate_json(item, depth + 1, budget)
    elif isinstance(value, list):
        for item in value:
            validate_json(item, depth + 1, budget)
    elif value is not None and not isinstance(value, (str, int, float, bool)):
        raise TypeError('Python result must be JSON serializable')


def main():
    started = time.monotonic()
    raw = sys.stdin.buffer.read(700001)
    if len(raw) > 700000:
        raise ValueError('Python request limit exceeded')
    request = json.loads(raw.decode('utf-8'))
    execution_id = request.get('executionId')
    result = {'protocolVersion': 1, 'executionId': execution_id, 'status': 'failed', 'output': None,
              'stdout': '', 'stderr': '', 'error': None}
    out = BoundedText(request['limits']['logBytes'])
    err = BoundedText(request['limits']['logBytes'])
    tracked_job = None
    try:
        if request.get('protocolVersion') != 1:
            raise ValueError('Invalid Python protocol version')
        tracked_job = track_process_tree(request['limits']['memoryMb'])
        scope = {'__name__': '__workflow__', '__file__': '<workflow-script>'}
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exec(compile(request['source'], '<workflow-script>', 'exec'), scope)
            function = scope.get(request['entrypoint'])
            if not callable(function):
                raise ValueError('Python entrypoint missing')
            value = function(**request['inputs']) if request['callMode'] == 'kwargs' else function(request['inputs'])
            if not isinstance(value, dict):
                raise TypeError('Python main must return an object')
            validate_json(value)
            encoded = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
            if len(encoded.encode('utf-8')) > request['limits']['outputBytes']:
                raise OverflowError('Python output limit exceeded')
            result.update(status='succeeded', output=value)
    except BaseException as error:
        line = getattr(error, 'lineno', None)
        for frame in traceback.extract_tb(error.__traceback__):
            if frame.filename == '<workflow-script>':
                line = frame.lineno
        result['error'] = {'type': type(error).__name__,
                           'message': 'Python execution raised ' + type(error).__name__, 'line': line}
    result.update(stdout=out.getvalue(), stderr=err.getvalue(),
                  durationMs=int((time.monotonic() - started) * 1000),
                  processTracking=bool(tracked_job), stdoutBytes=out.size, stderrBytes=err.size,
                  peakMemoryBytes=tracked_job() if tracked_job else None)
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False, allow_nan=False).encode('utf-8'))
    sys.stdout.buffer.flush()


if __name__ == '__main__':
    main()
