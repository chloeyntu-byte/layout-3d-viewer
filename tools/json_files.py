#!/usr/bin/env python3
"""Large JSON files and their gzip sidecars, written quickly (Python 3.6, standard library only)."""
from __future__ import print_function

from concurrent.futures import ThreadPoolExecutor
import json
import os
import struct
import zlib

CHUNK_BYTES = 1 << 20
WINDOW_BYTES = 32 * 1024


def encode_json(payload, sort_keys=False, ready=None):
    """UTF-8 JSON. `ready`: {key of the payload: JSON text of its value}, put in as it is."""
    # json.dumps uses the C encoder; json.dump to a file does not and is several times slower.
    marks = dict((key, "\u0001ready-%d\u0001" % index) for index, key in enumerate(sorted(ready or ())))
    text = json.dumps(dict(payload, **marks) if marks else payload, separators=(",", ":"), sort_keys=sort_keys, allow_nan=False)
    for key, mark in marks.items():
        before, after = text.split(json.dumps(mark))
        text = "".join((before, ready[key], after))
    return (text + "\n").encode("utf-8")


def worker_count():
    return max(1, min(8, os.cpu_count() or 1))


def gzip_data(data, level=6, workers=None):
    """One ordinary gzip member, compressed in pieces on several threads (zlib releases the GIL).

    Every piece starts with the 32 KiB before it as its dictionary and ends on a byte boundary, so the
    joined pieces are one deflate stream. Browsers read only the first member of a multi-member file.
    """
    view = memoryview(data)
    starts = list(range(0, len(data), CHUNK_BYTES)) or [0]

    def deflate(start):
        dictionary = view[max(0, start - WINDOW_BYTES):start]
        if len(dictionary):
            compressor = zlib.compressobj(level, zlib.DEFLATED, -15, 9, zlib.Z_DEFAULT_STRATEGY, dictionary)
        else:
            compressor = zlib.compressobj(level, zlib.DEFLATED, -15, 9)
        piece = compressor.compress(view[start:start + CHUNK_BYTES])
        return piece + compressor.flush(zlib.Z_FINISH if start == starts[-1] else zlib.Z_SYNC_FLUSH)

    count = min(workers or worker_count(), len(starts))
    if count > 1:
        with ThreadPoolExecutor(max_workers=count + 1) as pool:
            checksum = pool.submit(zlib.crc32, data)
            pieces = list(pool.map(deflate, starts))
            crc = checksum.result()
    else:
        pieces = [deflate(start) for start in starts]
        crc = zlib.crc32(data)
    return b"".join([b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff"] + pieces
                    + [struct.pack("<II", crc & 0xffffffff, len(data) & 0xffffffff)])
