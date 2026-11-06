---
name: Invisible UTF-8 markers
description: Avoid falsely diagnosing missing CSV byte-order markers from displayed source.
---

Check escaped code points or raw bytes before concluding a UTF-8 marker is missing.

**Why:** A literal BOM can be invisible in tool-rendered source, and Node's Blob.text() strips a leading UTF-8 BOM. Both can make a correct export appear to lack the marker.

**How to apply:** Inspect source with an escaped representation and downloaded Blob.arrayBuffer() bytes. Verify EF BB BF at the start and compare the remaining payload independently.
