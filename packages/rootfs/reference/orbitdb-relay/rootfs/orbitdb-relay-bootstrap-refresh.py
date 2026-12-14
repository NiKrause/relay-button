#!/usr/bin/env python3
import base64
import hashlib
import ipaddress
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    from eth_account import Account
    from eth_account.messages import encode_defunct
except ImportError as error:  # pragma: no cover - runtime dependency
    raise SystemExit(
        "eth-account is required for guest-side bootstrap refresh publishing"
    ) from error


ENV_FILE = os.environ.get("ENV_FILE", "/etc/default/orbitdb-relay")
DESCRIBE_SCRIPT = os.environ.get(
    "DESCRIBE_SCRIPT", "/usr/local/sbin/orbitdb-relay-describe.py"
)
# The initial registration publish (triggered once by configure.sh) must not
# give up before the browser path is dialable: Caddy's ACME can only complete
# after the 2n6 DNS record propagates publicly (observed up to ~6-10 min under
# load), while a single describe run waits at most its own 240 s window. The
# next timer firing is 20 min away, so a one-shot publish leaves a dead zone
# in which the registration advertises no browser-dialable address. Retry
# describe+publish until a secure browser address exists or this deadline
# passes (then publish whatever is available, matching the old behaviour).
PUBLISH_RETRY_TIMEOUT_SECONDS = int(
    os.environ.get("BOOTSTRAP_PUBLISH_RETRY_TIMEOUT_SECONDS", "900")
)
PUBLISH_RETRY_INTERVAL_SECONDS = int(
    os.environ.get("BOOTSTRAP_PUBLISH_RETRY_INTERVAL_SECONDS", "15")
)
DEFAULT_API_HOST = os.environ.get("ALEPH_BOOTSTRAP_API_HOST", "https://api.aleph.im")
DEFAULT_CHANNEL = os.environ.get("ALEPH_BOOTSTRAP_CHANNEL", "simple-todo")
DEFAULT_REF = os.environ.get("ALEPH_BOOTSTRAP_REF", "simple-todo-bootstrap")
POST_TYPE = "relay-bootstrap-v2"
DEFAULT_PROFILE = os.environ.get("ALEPH_BOOTSTRAP_PROFILE", "orbitdb-relay")
MAX_PREVIOUS_PAGES = int(os.environ.get("ALEPH_BOOTSTRAP_MAX_PREVIOUS_PAGES", "5"))
PAGINATION = int(os.environ.get("ALEPH_BOOTSTRAP_PAGINATION", "50"))
COMPACT_MULTIADDR_LIMIT = int(os.environ.get("ALEPH_BOOTSTRAP_COMPACT_MULTIADDR_LIMIT", "3"))
# A browser dials every address a registration lists, so the browser addresses
# are kept to the best few per transport. A server reads the same registration
# and dials by IP; it gets this many addresses of its own, beside the browser
# ones and never in place of one: by default plain TCP and QUIC, which do not
# depend on the same port or protocol. 0 announces none.
SERVER_MULTIADDR_LIMIT = int(os.environ.get("ALEPH_BOOTSTRAP_SERVER_MULTIADDR_LIMIT", "2"))
STALE_RECORD_MAX_AGE_SECONDS = int(
    os.environ.get("ALEPH_BOOTSTRAP_STALE_RECORD_MAX_AGE_SECONDS", str(6 * 60 * 60))
)
# What was last published, so an unchanged registration is not posted again.
# The AutoTLS refresh starts this unit after each of its runs, every 2 min until
# AutoTLS has a certificate; on a relay where it never gets one that meant a new
# Aleph post every 2 min, forever. An unchanged registration is republished only
# once it is this old, which keeps the 6 h timer's refresh (and stays below
# STALE_RECORD_MAX_AGE_SECONDS, after which consumers drop it).
PUBLISHED_STATE_FILE = os.environ.get(
    "BOOTSTRAP_PUBLISHED_STATE_FILE", "/var/lib/orbitdb-relay/bootstrap-published.json"
)
REPUBLISH_UNCHANGED_AFTER_SECONDS = int(
    os.environ.get("BOOTSTRAP_REPUBLISH_UNCHANGED_AFTER_SECONDS", str(5 * 60 * 60))
)


def parse_env_file(path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    if not os.path.exists(path):
        return values

    with open(path, encoding="utf-8") as handle:
        for line in handle:
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or "=" not in stripped:
                continue
            key, value = stripped.split("=", 1)
            values[key.strip()] = value.strip()
    return values


def dedupe(values: list[str]) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for value in values:
        if value and value not in seen:
            seen.add(value)
            result.append(value)
    return result


def split_multiaddr(addr: str) -> list[str]:
    return [part for part in addr.split("/") if part]


def has_peer_id(addr: str) -> bool:
    return "p2p" in split_multiaddr(addr)


def is_browser_dialable(addr: str) -> bool:
    normalized = addr.lower()
    return any(
        token in normalized
        for token in ("/ws", "/wss", "/webtransport", "/webrtc-direct")
    )


def is_secure_browser_dialable(addr: str) -> bool:
    """Mirror of the consumer-side address policy (testkit/app): a secure
    websocket, or webtransport/webrtc-direct carrying a certhash. Plain /ws
    does not count — an HTTPS page cannot dial it."""
    normalized = addr.lower()
    if "/tls/ws" in normalized or "/wss" in normalized:
        return True
    if (
        "/webtransport" in normalized or "/webrtc-direct" in normalized
    ) and "/certhash/" in normalized:
        return True
    return False


def is_public_multiaddr(addr: str) -> bool:
    parts = split_multiaddr(addr)
    if not parts:
        return False

    try:
        for index, token in enumerate(parts[:-1]):
            value = parts[index + 1]
            if token == "ip4" and ipaddress.ip_address(value).is_private:
                return False
            if token == "ip6":
                ip = ipaddress.ip_address(value)
                if ip.is_loopback or ip.is_private or ip.is_link_local:
                    return False
            if token in ("dns", "dns4", "dns6"):
                host = value.strip().lower()
                if host == "localhost" or host.endswith(".localhost") or host.endswith(".local"):
                    return False
    except ValueError:
        return False

    return has_peer_id(addr)


def filter_public_multiaddrs(values: list[str], browser_only: bool = False) -> list[str]:
    filtered: list[str] = []
    for value in values:
        if not isinstance(value, str):
            continue
        candidate = value.strip()
        if not candidate or not is_public_multiaddr(candidate):
            continue
        if browser_only and not is_browser_dialable(candidate):
            continue
        filtered.append(candidate)
    return dedupe(filtered)


def browser_multiaddr_preference(addr: str) -> int:
    normalized = addr.lower()
    if "/tcp/443/tls/ws/" in normalized:
        return 0
    if "/tls/ws/" in normalized:
        return 1
    if "/webtransport/" in normalized:
        return 2
    if "/webrtc-direct/" in normalized:
        return 3
    if "/ws" in normalized:
        return 4
    return 5


def browser_multiaddr_transport(addr: str) -> str:
    normalized = addr.lower()
    if "/webtransport/" in normalized:
        return "webtransport"
    if "/webrtc-direct/" in normalized:
        return "webrtc"
    if "/ws" in normalized or "/wss" in normalized:
        return "websocket"
    return "other"


def select_compact_multiaddrs(values: list[str]) -> list[str]:
    public_browser_addrs = filter_public_multiaddrs(values, browser_only=True)
    per_transport_limit = max(1, COMPACT_MULTIADDR_LIMIT)
    selected_by_transport: dict[str, int] = {}
    result: list[str] = []

    for addr in sorted(public_browser_addrs, key=browser_multiaddr_preference):
        transport = browser_multiaddr_transport(addr)
        selected = selected_by_transport.get(transport, 0)
        if selected >= per_transport_limit:
            continue
        selected_by_transport[transport] = selected + 1
        result.append(addr)

    return result


# What may follow the IP in an address a server dials for a registration, and
# the rank of its kind, best first: plain TCP is the port every deploy checks
# from outside as required, QUIC is the one that does not share TCP's fate,
# then a plain WebSocket, then WebRTC direct with its certhash.
SERVER_MULTIADDR_SHAPES = {
    ("tcp",): 0,
    ("udp", "quic-v1"): 1,
    ("tcp", "ws"): 2,
    ("udp", "webrtc-direct", "certhash"): 3,
    ("udp", "webrtc-direct", "certhash", "certhash"): 3,
}
MULTIADDR_PROTOCOLS_WITHOUT_VALUE = ("ws", "quic-v1", "webrtc-direct")


def server_multiaddr_shape(addr: str) -> tuple[str, ...] | None:
    """The transport of an address a server can dial by IP, or None.

    Mirror of `isPublicDialAddress` in orbitdb-relay, which reads these
    registrations to find other relays: a public IP, one of the transports in
    SERVER_MULTIADDR_SHAPES, the peer ID, and nothing else. No host names and
    no `/tls/`: those addresses are for browsers.
    """
    parts = split_multiaddr(addr)
    if len(parts) < 6 or parts[0] not in ("ip4", "ip6") or parts[-2] != "p2p" or not parts[-1]:
        return None
    try:
        ip = ipaddress.ip_address(parts[1])
    except ValueError:
        return None
    if not ip.is_global or ip.is_multicast or ip.version != (4 if parts[0] == "ip4" else 6):
        return None
    if ip.version == 6 and ip not in ipaddress.ip_network("2000::/3"):
        return None

    names: list[str] = []
    index = 2
    end = len(parts) - 2
    while index < end:
        name = parts[index]
        names.append(name)
        if name in MULTIADDR_PROTOCOLS_WITHOUT_VALUE:
            index += 1
            continue
        if index + 1 >= end:
            return None
        if name in ("tcp", "udp") and not parts[index + 1].isdigit():
            return None
        index += 2

    shape = tuple(names)
    return shape if shape in SERVER_MULTIADDR_SHAPES else None


def select_server_multiaddrs(values: list[str]) -> list[str]:
    """The addresses a server can dial by IP, at most the limit.

    One address of each kind, best kind first, before a second of any kind.
    """
    limit = max(0, SERVER_MULTIADDR_LIMIT)
    seen_of_kind: dict[int, int] = {}
    ranked: list[tuple[int, int, int, str]] = []
    for position, addr in enumerate(filter_public_multiaddrs(values)):
        shape = server_multiaddr_shape(addr)
        if shape is None:
            continue
        kind = SERVER_MULTIADDR_SHAPES[shape]
        nth = seen_of_kind.get(kind, 0)
        seen_of_kind[kind] = nth + 1
        ranked.append((nth, kind, position, addr))
    return [addr for *_, addr in sorted(ranked)[:limit]]


def select_published_multiaddrs(
    multiaddrs: list[str], browser_multiaddrs: list[str]
) -> tuple[list[str], list[str]]:
    """What a registration lists, and the browser part of it.

    The browser addresses come first and are chosen as before. The server
    addresses follow; one that a browser can dial too is listed once.
    """
    browser_selected = select_compact_multiaddrs(browser_multiaddrs or multiaddrs)
    if not browser_selected:
        return [], []
    server_selected = select_server_multiaddrs(multiaddrs + browser_multiaddrs)
    return dedupe(browser_selected + server_selected), browser_selected


def json_dumps(payload: object) -> str:
    return json.dumps(payload, separators=(",", ":"))


def sign_personal_message(private_key: str, payload: str) -> str:
    message = encode_defunct(text=payload)
    signed = Account.sign_message(message, private_key=private_key)
    signature = signed.signature.hex()
    return signature if signature.startswith("0x") else f"0x{signature}"


def address_from_private_key(private_key: str) -> str:
    return Account.from_key(private_key).address


def signature_payload(chain: str, sender: str, message_type: str, item_hash: str) -> str:
    return "\n".join([chain, sender, message_type, item_hash])


def registration_id_instance_item_hash(registration_id: str | None) -> str | None:
    normalized = str(registration_id or "").strip()
    if not normalized:
        return None

    parts = [part.strip() for part in normalized.split(":") if part.strip()]
    if not parts:
        return None

    candidate = parts[-1]
    if len(candidate) == 64 and all(char in "0123456789abcdefABCDEF" for char in candidate):
        return candidate
    return None


def relay_authorization_payload(
    owner_address: str,
    publisher_address: str,
    peer_id: str,
    registration_id: str | None,
    profile: str | None,
    version: str | None,
    instance_item_hash: str | None,
    issued_at: int,
) -> dict[str, object]:
    return {
        "ownerAddress": owner_address,
        "publisherAddress": publisher_address,
        "peerId": peer_id,
        "registrationId": registration_id,
        "profile": profile,
        "version": version,
        "instanceItemHash": instance_item_hash,
        "issuedAt": issued_at,
        "expiresAt": None,
    }


def relay_proof_payload(
    peer_id: str,
    multiaddrs: list[str],
    browser_multiaddrs: list[str],
    registration_id: str | None,
    profile: str | None,
    version: str | None,
    updated_at: int,
) -> dict[str, object]:
    payload: dict[str, object] = {
        "peerId": peer_id,
        "multiaddrs": dedupe(multiaddrs),
        "registrationId": registration_id,
        "profile": profile,
        "version": version,
        "updatedAt": updated_at,
    }
    if browser_multiaddrs:
        payload["browserMultiaddrs"] = dedupe(browser_multiaddrs)
    return payload


def load_owner_authorization(
    env_values: dict[str, str],
    publisher_address: str,
    peer_id: str,
    registration_id: str | None,
    profile: str | None,
    version: str | None,
    issued_at: int,
) -> dict[str, object] | None:
    encoded = env_values.get("ALEPH_BOOTSTRAP_OWNER_AUTHORIZATION_B64", "").strip()
    if encoded:
        decoded = base64.b64decode(encoded).decode("utf-8")
        payload = json.loads(decoded)
        if isinstance(payload, dict):
            return payload

    owner_private_key = env_values.get("ALEPH_BOOTSTRAP_OWNER_PRIVATE_KEY", "").strip()
    if not owner_private_key:
        return None

    owner_address = address_from_private_key(owner_private_key)
    instance_item_hash = registration_id_instance_item_hash(registration_id)
    payload = relay_authorization_payload(
        owner_address,
        publisher_address,
        peer_id,
        registration_id,
        profile,
        version,
        instance_item_hash,
        issued_at,
    )
    return {
        "scheme": "personal_sign",
        "payload": payload,
        "signature": sign_personal_message(owner_private_key, json_dumps(payload)),
    }


def usable_owner_authorization(
    owner_authorization: dict[str, object] | None,
    publisher_address: str,
    peer_id: str,
) -> dict[str, object] | None:
    """The owner authorization, if it is for this publisher and this peer ID.

    One handed over at deploy names the peer ID and publisher of that time; a
    relay that came back with a new identity cannot use it. Apps that trust a
    relay by its owner verify the authorization, so a registration that names
    an owner without one for this relay would only be ignored.
    """
    if not isinstance(owner_authorization, dict):
        return None
    payload = owner_authorization.get("payload")
    if not isinstance(payload, dict):
        return None
    if str(payload.get("peerId") or "") != peer_id:
        return None
    if normalize_address(payload.get("publisherAddress")) != normalize_address(publisher_address):
        return None
    return owner_authorization


def resolve_owner_address(
    env_values: dict[str, str],
    owner_authorization: dict[str, object] | None,
) -> str | None:
    if isinstance(owner_authorization, dict):
        payload = owner_authorization.get("payload")
        if isinstance(payload, dict):
            owner_address = str(payload.get("ownerAddress") or "").strip()
            if owner_address:
                return owner_address

    owner_address = env_values.get("ALEPH_BOOTSTRAP_OWNER_ADDRESS", "").strip()
    if owner_address:
        return owner_address

    owner_private_key = env_values.get("ALEPH_BOOTSTRAP_OWNER_PRIVATE_KEY", "").strip()
    if owner_private_key:
        return address_from_private_key(owner_private_key)

    return None


def owner_fields(
    env_values: dict[str, str],
    owner_authorization: dict[str, object] | None,
    publisher_address: str,
    peer_id: str,
) -> tuple[str | None, dict[str, object] | None]:
    """The owner a registration names, with its authorization: both, or neither."""
    configured_owner = resolve_owner_address(env_values, owner_authorization)
    authorization = usable_owner_authorization(owner_authorization, publisher_address, peer_id)
    if authorization is None:
        if configured_owner:
            print(
                json_dumps(
                    {
                        "status": "warning",
                        "warning": "owner configured but no owner authorization for this peer ID and publisher; the registration names no owner",
                    }
                ),
                file=sys.stderr,
            )
        return None, None
    return configured_owner, authorization


def registration_fingerprint(
    publisher_address: str,
    peer_id: str,
    multiaddrs: list[str],
    registration_id: str | None,
    profile: str,
    version: str | None,
    owner_address: str | None,
    channel: str,
    ref: str,
) -> str:
    """What a registration says, without its timestamps and signatures."""
    return hashlib.sha256(
        json_dumps(
            {
                "publisher": publisher_address.lower(),
                "peerId": peer_id,
                "multiaddrs": sorted(multiaddrs),
                "registrationId": registration_id,
                "profile": profile,
                "version": version,
                "owner": (owner_address or "").lower() or None,
                "channel": channel,
                "ref": ref,
            }
        ).encode("utf-8")
    ).hexdigest()


def recently_published(fingerprint: str, now_seconds: float) -> bool:
    try:
        with open(PUBLISHED_STATE_FILE, encoding="utf-8") as handle:
            state = json.load(handle)
    except (OSError, ValueError):
        return False
    if not isinstance(state, dict) or state.get("fingerprint") != fingerprint:
        return False
    published_at = state.get("publishedAt")
    if not isinstance(published_at, (int, float)):
        return False
    return 0 <= now_seconds - published_at < REPUBLISH_UNCHANGED_AFTER_SECONDS


def remember_published(fingerprint: str, item_hash: str, now_seconds: float) -> None:
    try:
        os.makedirs(os.path.dirname(PUBLISHED_STATE_FILE) or ".", exist_ok=True)
        tmp = f"{PUBLISHED_STATE_FILE}.tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump({"fingerprint": fingerprint, "itemHash": item_hash, "publishedAt": now_seconds}, handle)
        os.replace(tmp, PUBLISHED_STATE_FILE)
    except OSError:
        # Without the state the next run publishes again, as before.
        pass


def post_json(url: str, body: dict[str, object]) -> tuple[int, dict]:
    data = json_dumps(body).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        headers={"content-type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            payload = response.read().decode("utf-8")
            return response.status, json.loads(payload or "{}")
    except urllib.error.HTTPError as error:
        payload = error.read().decode("utf-8")
        try:
            return error.code, json.loads(payload or "{}")
        except json.JSONDecodeError:
            return error.code, {"details": payload}


def get_json(url: str) -> dict:
    with urllib.request.urlopen(url, timeout=30) as response:
        return json.loads(response.read().decode("utf-8") or "{}")


def build_post_content(
    sender: str,
    peer_id: str,
    multiaddrs: list[str],
    browser_multiaddrs: list[str],
    registration_id: str | None,
    profile: str | None,
    version: str | None,
    owner_address: str | None,
    owner_authorization: dict[str, object] | None,
    relay_proof: dict[str, object],
    now_ms: int,
    now_seconds: float,
    ref: str,
    post_type: str,
) -> dict[str, object]:
    content = {
        "peerId": peer_id,
        "multiaddrs": multiaddrs,
        "browserMultiaddrs": browser_multiaddrs if browser_multiaddrs else None,
        "registrationId": registration_id,
        "profile": profile,
        "version": version,
        "ownerAddress": owner_address,
        "publisherAddress": sender,
        "authorization": owner_authorization,
        "relayProof": relay_proof,
        "updatedAt": now_ms,
    }
    if browser_multiaddrs:
        content["browserMultiaddrs"] = browser_multiaddrs
    return {
        "type": post_type,
        "address": sender,
        "ref": ref,
        "content": content,
        "time": now_seconds,
    }


def build_unsigned_message(sender: str, item_content: str, now_seconds: float, channel: str) -> dict[str, object]:
    item_hash = hashlib.sha256(item_content.encode("utf-8")).hexdigest()
    return {
        "channel": channel,
        "sender": sender,
        "chain": "ETH",
        "type": "POST",
        "time": now_seconds,
        "item_type": "inline",
        "item_content": item_content,
        "item_hash": item_hash,
    }


def sign_aleph_message(unsigned_message: dict[str, object], private_key: str) -> dict[str, object]:
    signed = dict(unsigned_message)
    signed["signature"] = sign_personal_message(
        private_key,
        signature_payload(
            str(unsigned_message["chain"]),
            str(unsigned_message["sender"]),
            str(unsigned_message["type"]),
            str(unsigned_message["item_hash"]),
        ),
    )
    return signed


def broadcast_aleph_message(api_host: str, message: dict[str, object]) -> tuple[int, dict]:
    url = urllib.parse.urljoin(api_host.rstrip("/") + "/", "api/v0/messages")
    request_body = {"sync": True, "message": message}
    max_attempts = 3
    last: tuple[int, dict] | None = None
    for index in range(max_attempts):
        last = post_json(url, request_body)
        if 200 <= last[0] < 300:
            return last
        publication_status = last[1].get("publication_status") if isinstance(last[1], dict) else None
        retryable = last[0] >= 500 or (
            isinstance(publication_status, dict)
            and isinstance(publication_status.get("status"), str)
            and publication_status.get("status").strip().lower() == "error"
        )
        if index >= max_attempts - 1 or not retryable:
            raise RuntimeError(f"Aleph broadcast failed: {last[0]} {json_dumps(last[1])}")
    raise RuntimeError("Aleph broadcast failed: retry budget exhausted")


def parse_post_record(entry: object) -> dict[str, object] | None:
    if not isinstance(entry, dict):
        return None
    item_hash = entry.get("item_hash") or entry.get("hash")
    if not isinstance(item_hash, str) or not item_hash:
        return None

    sender = entry.get("address") or entry.get("sender")
    item_content = entry.get("item_content")
    if isinstance(item_content, str):
        try:
            item_content = json.loads(item_content)
        except json.JSONDecodeError:
            item_content = None

    content_source = item_content if isinstance(item_content, dict) else entry
    record_type = content_source.get("type")
    if record_type == "relay-bootstrap":
        raise RuntimeError(
            "Legacy relay-bootstrap record encountered. Only relay-bootstrap-v2 is supported."
        )
    if isinstance(record_type, str) and record_type and record_type != POST_TYPE:
        raise RuntimeError(
            f"Unsupported relay bootstrap post type: {record_type}. Expected {POST_TYPE}."
        )
    content = content_source.get("content")
    if not isinstance(content, dict):
        return None

    return {
        "item_hash": item_hash,
        "sender": sender,
        "publisher_address": content.get("publisherAddress"),
        "registration_id": content.get("registrationId"),
        "peer_id": content.get("peerId"),
        "profile": content.get("profile"),
        "updated_at": content.get("updatedAt"),
    }


def normalize_address(value: object) -> str:
    return str(value or "").strip().lower()


def timestamp_ms(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(value, str):
        stripped = value.strip()
        if stripped.isdigit():
            return int(stripped)
    return None


def fetch_previous_hashes(
    api_host: str,
    channel: str,
    ref: str,
    post_type: str,
    sender: str,
    current_item_hash: str,
    now_ms: int,
    deregister_all: bool = False,
) -> list[str]:
    stale_cutoff_ms = now_ms - (STALE_RECORD_MAX_AGE_SECONDS * 1000)
    normalized_sender = normalize_address(sender)
    found: list[str] = []
    for page in range(1, MAX_PREVIOUS_PAGES + 1):
        url = (
            f"{api_host.rstrip('/')}/api/v0/posts.json?"
            f"channels={urllib.parse.quote(channel)}&"
            f"refs={urllib.parse.quote(ref)}&"
            f"types={urllib.parse.quote(post_type)}&"
            f"pagination={PAGINATION}&page={page}"
        )
        payload = get_json(url)
        posts = payload.get("posts")
        if not isinstance(posts, list):
            break

        for entry in posts:
            parsed = parse_post_record(entry)
            if parsed is None:
                continue
            same_publisher = normalized_sender in {
                normalize_address(parsed["sender"]),
                normalize_address(parsed["publisher_address"]),
            }
            if not same_publisher:
                continue
            if not deregister_all and parsed["item_hash"] == current_item_hash:
                continue
            if deregister_all:
                found.append(str(parsed["item_hash"]))
                continue
            updated_at = timestamp_ms(parsed["updated_at"])
            if updated_at is not None and updated_at < stale_cutoff_ms:
                found.append(str(parsed["item_hash"]))

        if len(posts) < PAGINATION:
            break

    return dedupe(found)


def broadcast_forget(
    api_host: str,
    sender: str,
    private_key: str,
    hashes: list[str],
    channel: str,
) -> tuple[int, dict] | None:
    if not hashes:
        return None

    now_seconds = time.time()
    item_content = json_dumps(
        {
            "address": sender,
            "time": now_seconds,
            "hashes": hashes,
            "aggregates": [],
            "reason": f"Replace older relay bootstrap records for {sender}",
        }
    )
    unsigned = {
        "sender": sender,
        "chain": "ETH",
        "type": "FORGET",
        "item_hash": hashlib.sha256(item_content.encode("utf-8")).hexdigest(),
        "item_type": "inline",
        "item_content": item_content,
        "time": now_seconds,
        "channel": channel,
    }
    return broadcast_aleph_message(api_host, sign_aleph_message(unsigned, private_key))


def main() -> None:
    env_values = parse_env_file(ENV_FILE)
    publisher_private_key = env_values.get("ALEPH_BOOTSTRAP_PUBLISHER_PRIVATE_KEY", "").strip()
    registration_id = env_values.get("ALEPH_BOOTSTRAP_REGISTRATION_ID", "").strip() or None
    if not publisher_private_key:
        print(json_dumps({"status": "skipped", "reason": "missing publisher key"}))
        return

    publisher_address = address_from_private_key(publisher_private_key)
    now_ms = int(time.time() * 1000)
    channel = env_values.get("ALEPH_BOOTSTRAP_CHANNEL", DEFAULT_CHANNEL).strip() or DEFAULT_CHANNEL
    ref = env_values.get("ALEPH_BOOTSTRAP_REF", DEFAULT_REF).strip() or DEFAULT_REF
    post_type = env_values.get("ALEPH_BOOTSTRAP_POST_TYPE", POST_TYPE).strip() or POST_TYPE
    if post_type != POST_TYPE:
        raise RuntimeError(
            f"Unsupported ALEPH_BOOTSTRAP_POST_TYPE: {post_type}. Expected {POST_TYPE}."
        )
    api_host = env_values.get("ALEPH_BOOTSTRAP_API_HOST", DEFAULT_API_HOST).strip() or DEFAULT_API_HOST
    deregister_only = os.environ.get("ALEPH_BOOTSTRAP_DEREGISTER_ONLY", "").strip().lower() in {
        "1",
        "true",
        "yes",
    }
    if deregister_only:
        hashes = fetch_previous_hashes(
            api_host,
            channel,
            ref,
            post_type,
            publisher_address,
            "",
            now_ms,
            deregister_all=True,
        )
        forget_response = broadcast_forget(
            api_host, publisher_address, publisher_private_key, hashes, channel
        )
        print(
            json_dumps(
                {
                    "status": "forgotten" if hashes else "skipped",
                    "reason": None if hashes else "no matching bootstrap records",
                    "sender": publisher_address,
                    "registrationId": registration_id,
                    "forgottenHashes": hashes,
                    "forgetResponse": forget_response,
                }
            )
        )
        return

    deadline = time.monotonic() + PUBLISH_RETRY_TIMEOUT_SECONDS
    result: dict[str, object] | None = None
    while True:
        result = attempt_publish(
            env_values,
            publisher_private_key,
            publisher_address,
            registration_id,
            channel,
            ref,
            post_type,
            api_host,
            require_secure_browser_dialable=True,
        )
        if result is not None:
            break
        if time.monotonic() >= deadline:
            # Deadline passed without a secure browser address — publish what
            # exists anyway (probe addresses still serve the Actions path).
            result = attempt_publish(
                env_values,
                publisher_private_key,
                publisher_address,
                registration_id,
                channel,
                ref,
                post_type,
                api_host,
                require_secure_browser_dialable=False,
            )
            break
        time.sleep(PUBLISH_RETRY_INTERVAL_SECONDS)

    if result is None:
        print(json_dumps({"status": "skipped", "reason": "no public browser multiaddrs"}))
        return
    print(json_dumps(result))


def attempt_publish(
    env_values: dict[str, str],
    publisher_private_key: str,
    publisher_address: str,
    registration_id: str | None,
    channel: str,
    ref: str,
    post_type: str,
    api_host: str,
    require_secure_browser_dialable: bool,
) -> dict[str, object] | None:
    """One describe→publish cycle. Returns the result record when a
    registration was published, or None when the caller should retry (no
    public addresses yet, or — while `require_secure_browser_dialable` — none
    of them is dialable from an HTTPS page). Nothing is published on the
    retry path: an early registration without a browser-dialable address
    makes consumers resolve too soon and fail."""
    describe = subprocess.run([DESCRIBE_SCRIPT], check=True, capture_output=True, text=True)
    metadata = json.loads(describe.stdout.strip() or "{}")
    peer_id = metadata.get("peer_id")
    if not isinstance(peer_id, str) or not peer_id.strip():
        raise SystemExit("unable to discover relay peer ID from describe script")

    multiaddrs = filter_public_multiaddrs(metadata.get("probe_multiaddrs") or [])
    browser_multiaddrs = filter_public_multiaddrs(
        metadata.get("browser_bootstrap_multiaddrs") or [], browser_only=True
    )

    now_ms = int(time.time() * 1000)
    now_seconds = now_ms / 1000
    profile = env_values.get("ALEPH_BOOTSTRAP_PROFILE", DEFAULT_PROFILE).strip() or DEFAULT_PROFILE
    version = env_values.get("ALEPH_BOOTSTRAP_VERSION", "").strip() or None
    # One list for browsers and servers. A reader that wants browser addresses
    # filters content.multiaddrs itself, and a server reads the same field.
    # The relay proof below signs exactly this list.
    published_multiaddrs, browser_selected_multiaddrs = select_published_multiaddrs(
        multiaddrs, browser_multiaddrs
    )
    # Intentionally left empty: consumers read content.multiaddrs (fallback),
    # and the relayProof signature is byte-order-sensitive — populating
    # browserMultiaddrs would change the signed payload shape. Cadence, not
    # wire format, is what this retry loop fixes.
    published_browser_multiaddrs: list[str] = []
    if not published_multiaddrs:
        return None
    if require_secure_browser_dialable and not any(
        is_secure_browser_dialable(addr) for addr in browser_selected_multiaddrs
    ):
        return None

    owner_authorization = load_owner_authorization(
        env_values,
        publisher_address,
        peer_id,
        registration_id,
        profile,
        version,
        now_ms,
    )
    owner_address, owner_authorization = owner_fields(
        env_values, owner_authorization, publisher_address, peer_id
    )

    fingerprint = registration_fingerprint(
        publisher_address,
        peer_id,
        published_multiaddrs,
        registration_id,
        profile,
        version,
        owner_address,
        channel,
        ref,
    )
    if recently_published(fingerprint, now_seconds):
        return {
            "status": "unchanged",
            "sender": publisher_address,
            "peerId": peer_id,
            "publishedMultiaddrs": published_multiaddrs,
            "republishAfterSeconds": REPUBLISH_UNCHANGED_AFTER_SECONDS,
        }

    proof_payload = relay_proof_payload(
        peer_id,
        published_multiaddrs,
        published_browser_multiaddrs,
        registration_id,
        profile,
        version,
        now_ms,
    )
    relay_proof = {
        "scheme": "personal_sign",
        "payload": proof_payload,
        "signature": sign_personal_message(publisher_private_key, json_dumps(proof_payload)),
    }
    post_content = build_post_content(
        publisher_address,
        peer_id,
        published_multiaddrs,
        published_browser_multiaddrs,
        registration_id,
        profile,
        version,
        owner_address,
        owner_authorization,
        relay_proof,
        now_ms,
        now_seconds,
        ref,
        post_type,
    )
    item_content = json_dumps(post_content)
    unsigned_message = build_unsigned_message(
        publisher_address, item_content, now_seconds, channel
    )
    signed_message = sign_aleph_message(unsigned_message, publisher_private_key)
    http_status, response = broadcast_aleph_message(api_host, signed_message)
    if 200 <= http_status < 300:
        remember_published(fingerprint, str(unsigned_message["item_hash"]), now_seconds)

    previous_hashes = fetch_previous_hashes(
        api_host,
        channel,
        ref,
        post_type,
        publisher_address,
        str(unsigned_message["item_hash"]),
        now_ms,
    )
    forget_response = broadcast_forget(
        api_host, publisher_address, publisher_private_key, previous_hashes, channel
    )

    return {
        "status": "published",
        "httpStatus": http_status,
        "itemHash": unsigned_message["item_hash"],
        "sender": publisher_address,
        "peerId": peer_id,
        "publishedMultiaddrs": published_multiaddrs,
        "publishedBrowserMultiaddrs": published_browser_multiaddrs or browser_selected_multiaddrs,
        "forgottenHashes": previous_hashes,
        "forgetStaleOlderThanSeconds": STALE_RECORD_MAX_AGE_SECONDS,
        "ownerAuthorizationPresent": owner_authorization is not None,
        "forgetResponse": forget_response[1] if forget_response else None,
        "response": response,
    }


if __name__ == "__main__":
    try:
        main()
    except Exception as error:  # pragma: no cover - runtime error path
        print(json_dumps({"status": "error", "error": str(error)}), file=sys.stderr)
        raise
