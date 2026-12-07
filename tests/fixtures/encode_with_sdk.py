"""Cross-validate the plugin's hand-written pbbp2 codec against the official
`lark_oapi` generated protobuf classes. Prints JSON lines the Node side asserts on.

This is an optional, developer-only check. It needs the official SDK on the path,
which is not a dependency of the plugin: the plugin ships its own codec. Point
`LARK_OAPI_SITE_PACKAGES` at a directory that contains `lark_oapi` to enable it.

Read-only: imports the SDK, writes nothing.
"""
import base64
import json
import os
import sys

# No default path: a clone on another machine must not silently pick up someone's
# local checkout. Without the SDK this script exits with a clear message and the
# committed `pbbp2-frames.json` fixtures keep the codec covered.
_site_packages = os.environ.get("LARK_OAPI_SITE_PACKAGES", "").strip()
if not _site_packages:
    sys.exit(
        "lark_oapi not configured: set LARK_OAPI_SITE_PACKAGES to a directory "
        "containing lark_oapi to regenerate pbbp2-frames.json. The committed "
        "fixtures already cover the codec, so this step is optional."
    )
if not os.path.isdir(_site_packages):
    sys.exit(f"LARK_OAPI_SITE_PACKAGES is not a directory: {_site_packages}")
sys.path.insert(0, _site_packages)

from lark_oapi.ws.pb.pbbp2_pb2 import Frame  # noqa: E402

cases = []

# 1. A control ping frame exactly as the SDK builds it.
ping = Frame()
header = ping.headers.add()
header.key = "type"
header.value = "ping"
ping.service = 12345
ping.method = 0
ping.SeqID = 0
ping.LogID = 0
cases.append(("control_ping", ping))

# 2. A data event frame with several headers and a JSON payload.
data = Frame()
data.SeqID = 7
data.LogID = 99
data.service = 4242
data.method = 1
for key, value in [
    ("type", "event"),
    ("message_id", "om_abc123"),
    ("trace_id", "tr_xyz"),
    ("sum", "1"),
    ("seq", "0"),
]:
    entry = data.headers.add()
    entry.key = key
    entry.value = value
payload = json.dumps(
    {"schema": "2.0", "header": {"event_type": "im.message.receive_v1"}, "event": {"x": "中文"}},
    ensure_ascii=False,
)
data.payload = payload.encode("utf-8")
cases.append(("data_event", data))

# 3. The ACK the SDK echoes back: same frame, payload replaced with the response.
ack = Frame()
ack.ParseFromString(data.SerializeToString())
ack.payload = json.dumps({"code": 200, "headers": [{"biz_rt": "12"}], "data": ""}).encode("utf-8")
cases.append(("ack_response", ack))

out = []
for name, frame in cases:
    out.append({
        "name": name,
        "base64": base64.b64encode(frame.SerializeToString()).decode("ascii"),
        "expect": {
            "seqId": frame.SeqID,
            "logId": frame.LogID,
            "service": frame.service,
            "method": frame.method,
            "headers": {h.key: h.value for h in frame.headers},
            "payload": base64.b64encode(frame.payload).decode("ascii"),
        },
    })

print(json.dumps(out, ensure_ascii=False))
