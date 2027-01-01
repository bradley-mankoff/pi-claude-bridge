#!/usr/bin/env python3
"""Print about 48,000 characters (480 lines of 99 characters plus newline),
with a marker in the middle line, then exit 1.

Used by tests/int-long-failed-result.mjs: the marker sits past the first
5,000 characters and before the last 5,000, so an output cut to its first
and last 5,000 cannot contain it.
"""

import sys

for i in range(480):
    if i == 240:
        line = "L0240-MIDDLEMARKER-" + "x" * 80
    else:
        line = f"L{i:04d}-" + "x" * 93
    print(line)

sys.exit(1)
