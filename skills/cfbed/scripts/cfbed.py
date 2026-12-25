#!/usr/bin/env python3
"""cfbed — zero-dependency Python 3 fallback CLI (stdlib only).

Shares ~/.config/cfbed/config.json (0600) and the JSON contract with the primary
Node.js CLI (`cfbed` / `scripts/cfbed.mjs`). Works across local, SSH/VPS, and
container environments with no pip packages required.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import mimetypes
import os
from pathlib import Path
import re
import socket
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

VERSION = "0.2.0"

EXTRA_MIMES = {
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".apng": "image/apng",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".svg": "image/svg+xml",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".md": "text/markdown; charset=utf-8",
}

EXT_BY_MIME = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/avif": "avif",
    "image/gif": "gif",
    "image/svg+xml": "svg",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
}

VALUE_FLAGS = {
    "profile", "p", "via", "group", "g", "prefix", "key", "k", "ext", "filename",
    "format", "f", "slug", "limit", "n", "cursor", "search", "q", "ttl", "to",
    "mode", "status", "note", "referers", "allow-empty-referer", "private-prefixes",
    "public-access", "cache-max-age", "default-group", "public-url", "short-prefix",
    "github-login", "member-quota-mb", "member-max-links", "url", "token", "password",
    "signing-secret", "code", "secret", "timeout", "username", "quota", "name",
}


class CliError(Exception):
    def __init__(self, message: str, exit_code: int = 1, details: dict | None = None):
        super().__init__(message)
        self.exit_code = exit_code
        self.details = details or {}


def detect_mime(name: str) -> str:
    ext = Path(name).suffix.lower()
    if ext in EXTRA_MIMES:
        return EXTRA_MIMES[ext]
    guess, _ = mimetypes.guess_type(name)
    return guess or "application/octet-stream"


def encode_path_segments(key: str) -> str:
    return "/".join(urllib.parse.quote(seg, safe="") for seg in key.lstrip("/").split("/"))


def get_config_path() -> Path:
    env_cfg = os.environ.get("CFBED_CONFIG", "").strip()
    if env_cfg:
        return Path(env_cfg).expanduser().resolve()
    xdg = os.environ.get("XDG_CONFIG_HOME", "").strip()
    base = Path(xdg) if xdg else Path.home() / ".config"
    return base / "cfbed" / "config.json"


def write_file_atomically(path: Path, content: str, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def load_config() -> dict:
    cfg_path = get_config_path()
    if not cfg_path.exists():
        return {"version": 1, "profiles": {}}
    try:
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return {"version": 1, "profiles": {}}
        profiles = raw.get("profiles")
        return {
            "version": 1,
            "defaultProfile": raw.get("defaultProfile"),
            "profiles": profiles if isinstance(profiles, dict) else {},
        }
    except Exception as exc:
        raise CliError(f"Failed to read config at {cfg_path}: {exc}", 2)


def save_config(cfg: dict) -> None:
    write_file_atomically(get_config_path(), json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", 0o600)


def upsert_profile(profile: dict, set_default: bool = False) -> dict:
    cfg = load_config()
    name = profile["name"]
    merged = dict(cfg["profiles"].get(name, {}))
    merged.update(profile)
    merged["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    cfg["profiles"][name] = merged
    if set_default or not cfg.get("defaultProfile") or len(cfg["profiles"]) == 1:
        cfg["defaultProfile"] = name
    save_config(cfg)
    return cfg


def resolve_profile(requested: str | None = None) -> dict:
    env_url = os.environ.get("CFBED_URL", "").strip()
    env_tok = os.environ.get("CFBED_TOKEN", "").strip()
    if not requested and not os.environ.get("CFBED_PROFILE") and env_url and env_tok:
        prof = {
            "name": "env",
            "mode": "worker",
            "endpoint": env_url.rstrip("/"),
            "token": env_tok,
        }
        if os.environ.get("CFBED_SIGNING_SECRET", "").strip():
            prof["signingSecret"] = os.environ["CFBED_SIGNING_SECRET"].strip()
        if os.environ.get("CFBED_PUBLIC_URL", "").strip():
            prof["publicBaseUrl"] = os.environ["CFBED_PUBLIC_URL"].strip().rstrip("/")
        if os.environ.get("CFBED_GROUP", "").strip():
            prof["defaultGroup"] = os.environ["CFBED_GROUP"].strip()
        return prof

    cfg = load_config()
    name = (requested or os.environ.get("CFBED_PROFILE") or cfg.get("defaultProfile") or "").strip()
    if not name:
        raise CliError(
            "Not logged in (no cfbed profile configured). Run `cfbed login <url>` (or set CFBED_URL + CFBED_TOKEN).",
            2,
            {"code": "AUTH_REQUIRED"},
        )
    prof = cfg["profiles"].get(name)
    if not prof:
        avail = ", ".join(cfg["profiles"].keys())
        hint = f" Available profiles: {avail}" if avail else ""
        raise CliError(
            f'Profile "{name}" not found.{hint}',
            2,
            {"code": "AUTH_REQUIRED" if not cfg["profiles"] else "PROFILE_NOT_FOUND"},
        )
    return prof


def mask_secret(val: str | None) -> str | None:
    if not val:
        return None
    if len(val) <= 8:
        return "****"
    return f"{val[:4]}...{val[-4:]}"


def redact_profile(p: dict) -> dict:
    r2 = p.get("r2")
    return {
        "name": p.get("name"),
        "mode": p.get("mode", "worker"),
        "endpoint": p.get("endpoint"),
        "token": mask_secret(p.get("token")),
        "signingSecret": mask_secret(p.get("signingSecret")),
        "publicBaseUrl": p.get("publicBaseUrl"),
        "defaultGroup": p.get("defaultGroup"),
        "r2": {
            "accountId": r2.get("accountId"),
            "bucket": r2.get("bucket"),
            "accessKeyId": mask_secret(r2.get("accessKeyId")),
            "secretAccessKey": mask_secret(r2.get("secretAccessKey")),
        } if isinstance(r2, dict) else None,
        "updatedAt": p.get("updatedAt"),
    }


def parse_argv(argv: list[str]) -> tuple[list[str], dict]:
    pos: list[str] = []
    flags: dict = {}
    i = 0
    stop = False

    def set_flag(name: str, value) -> None:
        if name not in flags:
            flags[name] = value
        elif isinstance(flags[name], list):
            flags[name].append(str(value))
        else:
            flags[name] = [str(flags[name]), str(value)]

    while i < len(argv):
        arg = argv[i]
        if stop:
            pos.append(arg)
            i += 1
            continue
        if arg == "--":
            stop = True
            i += 1
            continue
        if arg.startswith("--"):
            if "=" in arg:
                name, val = arg[2:].split("=", 1)
                set_flag(name, val)
                i += 1
            else:
                name = arg[2:]
                if name in VALUE_FLAGS and i + 1 < len(argv) and not argv[i + 1].startswith("--"):
                    set_flag(name, argv[i + 1])
                    i += 2
                else:
                    set_flag(name, True)
                    i += 1
            continue
        if arg.startswith("-") and len(arg) == 2:
            short = arg[1]
            if short in VALUE_FLAGS and i + 1 < len(argv):
                set_flag(short, argv[i + 1])
                i += 2
            else:
                set_flag(short, True)
                i += 1
            continue
        pos.append(arg)
        i += 1
    return pos, flags


def get_str(flags: dict, *names: str) -> str | None:
    for n in names:
        val = flags.get(n)
        if isinstance(val, str):
            return val
        if isinstance(val, list) and val:
            return val[-1]
    return None


def get_bool(flags: dict, *names: str) -> bool:
    for n in names:
        val = flags.get(n)
        if val is True:
            return True
        if isinstance(val, str):
            return val.lower() in ("1", "true", "yes", "on")
    return False


def parse_opt_bool(raw: str | None) -> bool | None:
    if raw is None:
        return None
    low = raw.strip().lower()
    if low in ("1", "true", "yes", "on"):
        return True
    if low in ("0", "false", "no", "off"):
        return False
    raise CliError(f'Expected boolean (true/false), got "{raw}"', 2)


def normalize_endpoint(raw: str) -> str:
    parsed = urllib.parse.urlparse(raw.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise CliError(f'Invalid URL: "{raw}". Example: https://img.example.com', 2)
    return f"{parsed.scheme}://{parsed.netloc}"


def derive_profile_name(endpoint_url: str, requested: str | None = None) -> str:
    if requested and re.fullmatch(r"[a-zA-Z0-9._-]{1,40}", requested.strip()):
        return requested.strip()
    host = (urllib.parse.urlparse(endpoint_url).hostname or "default").lower()
    clean = re.sub(r"[^a-z0-9._-]+", "-", host)[:32]
    return clean or "default"


def parse_duration_seconds(raw: str) -> int:
    m = re.fullmatch(r"(\d+)([smhd]?)", raw.strip().lower())
    if not m:
        raise CliError(f'Invalid duration "{raw}". Use formats like 30m, 1h, 7d, or seconds.', 2)
    mult = {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2)]
    val = int(m.group(1)) * mult
    if val <= 0:
        raise CliError(f'Duration must be positive: "{raw}"', 2)
    return val


def sign_object_offline(base_url: str, key: str, ttl_sec: int, secret: str) -> dict:
    clean_key = key.lstrip("/")
    exp = int(time.time()) + ttl_sec
    payload = f"cfbed:v1:{clean_key}:{exp}".encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).digest()
    sig = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    url = f"{base_url.rstrip('/')}/{encode_path_segments(clean_key)}?exp={exp}&sig={urllib.parse.quote(sig, safe='')}"
    return {
        "key": clean_key,
        "url": url,
        "expiresAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(exp)),
        "ttlSeconds": ttl_sec,
        "offline": True,
    }


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise CliError(f"Unexpected HTTP redirect ({code}) from API endpoint", 3)


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def api_request(
    endpoint: str,
    method: str,
    api_path: str,
    *,
    token: str | None = None,
    query: dict | None = None,
    json_body: dict | None = None,
    raw_body: bytes | None = None,
    content_type: str | None = None,
    extra_headers: dict | None = None,
    timeout: int = 60,
) -> dict:
    url = endpoint.rstrip("/") + api_path
    if query:
        filtered = {k: str(v) for k, v in query.items() if v is not None and v != ""}
        if filtered:
            url += "?" + urllib.parse.urlencode(filtered)

    headers = {"User-Agent": f"cfbed-py/{VERSION}"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if extra_headers:
        headers.update(extra_headers)

    data: bytes | None = None
    if raw_body is not None:
        headers["Content-Type"] = content_type or "application/octet-stream"
        data = raw_body
    elif json_body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(json_body).encode("utf-8")

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with _NO_REDIRECT_OPENER.open(req, timeout=timeout) as resp:
            text = resp.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(text) if text else None
            except Exception:
                parsed = None
            if not isinstance(parsed, dict) or parsed.get("ok") is not True:
                msg = parsed.get("error") if isinstance(parsed, dict) else ""
                raise CliError(f"Invalid API response from {endpoint}: {msg or text[:200] or 'empty body'}", 3)
            return parsed
    except CliError:
        raise
    except urllib.error.HTTPError as exc:
        body_text = exc.read().decode("utf-8", errors="replace")
        err_code = None
        try:
            parsed = json.loads(body_text)
            msg = parsed.get("error") if isinstance(parsed, dict) else ""
            if isinstance(parsed, dict) and isinstance(parsed.get("code"), str):
                err_code = parsed["code"]
        except Exception:
            msg = ""
        if not err_code and exc.code == 401:
            err_code = "UNAUTHORIZED"
        details = {"status": exc.code}
        if err_code:
            details["code"] = err_code
        raise CliError(f"API error ({exc.code}): {msg or body_text[:200] or f'HTTP {exc.code}'}", 3, details)
    except urllib.error.URLError as exc:
        raise CliError(f"Failed to reach {endpoint}: {exc.reason}", 3)


def print_json(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, indent=2, ensure_ascii=False) + "\n")


def format_bytes(n: int) -> str:
    if n < 1000:
        return f"{n} B"
    if n < 1_000_000:
        return f"{n / 1000:.1f} KB"
    if n < 1_000_000_000:
        return f"{n / 1_000_000:.2f} MB"
    return f"{n / 1_000_000_000:.2f} GB"


def format_mib(n: int) -> str:
    if n >= 1024 * 1024 * 1024:
        return f"{n / (1024 * 1024 * 1024):.2f} GB"
    if n >= 1024 * 1024:
        return f"{n / (1024 * 1024):.1f} MB"
    if n >= 1024:
        return f"{n / 1024:.1f} KB"
    return f"{n} B"


def format_snippet(obj: dict, fmt: str) -> str:
    url = obj["url"]
    key = obj["key"]
    label = key.rsplit("/", 1)[-1]
    is_video = str(obj.get("contentType", "")).startswith("video/")
    if fmt in ("markdown", "md"):
        return f'<video src="{url}" controls playsinline></video>' if is_video else f"![{label}]({url})"
    if fmt == "html":
        return f'<video src="{url}" controls playsinline></video>' if is_video else f'<img src="{url}" alt="{label}" />'
    return url


def load_input_asset(source: str, flags: dict) -> tuple[bytes, str, str]:
    if get_bool(flags, "stdin") or source == "-":
        data = sys.stdin.buffer.read()
        if not data:
            raise CliError("No data received from stdin", 2)
        ext = (get_str(flags, "ext") or "png").lstrip(".")
        filename = get_str(flags, "filename") or f"stdin.{ext}"
        return data, filename, detect_mime(filename)

    if re.match(r"^https?://", source, re.I):
        req = urllib.request.Request(source, headers={"User-Agent": f"cfbed-py/{VERSION}"})
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                data = resp.read()
                ct = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        except Exception as exc:
            raise CliError(f"Failed to download {source}: {exc}", 3)
        base = Path(urllib.parse.urlparse(source).path).name or f"remote.{EXT_BY_MIME.get(ct, 'bin')}"
        if "." not in base:
            base = f"{base}.{EXT_BY_MIME.get(ct, 'bin')}"
        filename = get_str(flags, "filename") or base
        return data, filename, ct or detect_mime(filename)

    file_path = Path(source).expanduser().resolve()
    if not file_path.is_file():
        raise CliError(f"File not found: {file_path}", 2)
    filename = get_str(flags, "filename") or file_path.name
    return file_path.read_bytes(), filename, detect_mime(filename)


def verify_and_save_login(endpoint_url: str, token: str, requested_profile: str | None) -> tuple[str, dict]:
    info = api_request(endpoint_url, "GET", "/api/whoami", token=token)
    actor = info.get("actor")
    if not isinstance(actor, dict) or actor.get("role") not in ("admin", "member"):
        raise CliError("Invalid /api/whoami response from target endpoint.", 3)
    profile_name = derive_profile_name(endpoint_url, requested_profile)
    upsert_profile(
        {
            "name": profile_name,
            "mode": "worker",
            "endpoint": endpoint_url,
            "token": token,
            "publicBaseUrl": info.get("publicBaseUrl") or endpoint_url,
        },
        set_default=True,
    )
    return profile_name, info


def handle_login(args: list[str], flags: dict, as_json: bool) -> None:
    raw_url = (args[0] if args else None) or get_str(flags, "url")
    if not raw_url:
        raise CliError("Usage: cfbed.py login <url> [--token <pass>] [--start | --complete --code <c> --secret <s>]", 2)
    endpoint_url = normalize_endpoint(raw_url)
    requested_profile = get_str(flags, "profile", "p", "name")
    direct_token = get_str(flags, "token", "password")

    if direct_token:
        pname, info = verify_and_save_login(endpoint_url, direct_token.strip(), requested_profile)
        actor = info.get("actor", {})
        if as_json:
            print_json({
                "ok": True,
                "status": "logged_in",
                "profile": pname,
                "url": info.get("publicBaseUrl") or endpoint_url,
                "role": actor.get("role"),
                "name": actor.get("name"),
                "displayName": actor.get("displayName") or actor.get("name"),
                "allowedPrefix": actor.get("allowedPrefix"),
                "configPath": str(get_config_path()),
            })
        else:
            print(f'登录成功！已保存默认配置 "{pname}" ({get_config_path()})')
            print(f"  身份: {actor.get('displayName') or actor.get('name')} ({actor.get('role')})")
        return

    if get_bool(flags, "start"):
        started = api_request(endpoint_url, "POST", "/api/auth/cli/start", json_body={"label": socket.gethostname()[:48]})
        p_flag = f" -p {requested_profile}" if requested_profile else ""
        next_cmd = f"python3 scripts/cfbed.py login {endpoint_url} --complete --code {started['code']} --secret {started['secret']}{p_flag} --json"
        if as_json:
            print_json({
                "ok": True,
                "status": "pending",
                "url": endpoint_url,
                "code": started["code"],
                "secret": started["secret"],
                "loginUrl": started["loginUrl"],
                "githubOAuth": bool(started.get("githubOAuth")),
                "expiresAt": started["expiresAt"],
                "nextCommand": next_cmd,
            })
        else:
            print(f"请在任意设备浏览器打开以下链接，登录并点击「确认授权终端」:\n  {started['loginUrl']}")
            print(f"\n授权完成后运行:\n  {next_cmd}")
        return

    if get_bool(flags, "complete"):
        code = get_str(flags, "code")
        secret = get_str(flags, "secret")
        if not code or not secret:
            raise CliError("Usage: cfbed.py login <url> --complete --code <code> --secret <secret>", 2)
        polled = api_request(endpoint_url, "POST", "/api/auth/cli/poll", json_body={"code": code, "secret": secret})
        if polled.get("status") == "pending":
            if as_json:
                print_json({"ok": True, "status": "pending", "expiresAt": polled.get("expiresAt")})
            else:
                print("尚未完成网页授权，请在浏览器确认后再重试。")
            return
        pname, info = verify_and_save_login(endpoint_url, polled["token"], requested_profile)
        actor = info.get("actor", {})
        if as_json:
            print_json({
                "ok": True,
                "status": "approved",
                "profile": pname,
                "url": info.get("publicBaseUrl") or endpoint_url,
                "role": actor.get("role"),
                "name": actor.get("name"),
                "displayName": actor.get("displayName") or actor.get("name"),
                "allowedPrefix": actor.get("allowedPrefix"),
                "configPath": str(get_config_path()),
            })
        else:
            print(f'授权成功！已保存默认配置 "{pname}" ({get_config_path()})')
        return

    started = api_request(endpoint_url, "POST", "/api/auth/cli/start", json_body={"label": socket.gethostname()[:48]})
    timeout_sec = max(15, min(600, int(get_str(flags, "timeout") or "300")))
    if not as_json:
        sys.stderr.write(f"请在任意设备浏览器打开以下链接，登录并点击「确认授权终端」:\n  {started['loginUrl']}\n")
        sys.stderr.write(f"\n(已有密码/密钥？也可直接运行: python3 scripts/cfbed.py login {endpoint_url} --token '<密码或密钥>')\n")
        sys.stderr.write("正在等待网页端确认…\n")
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        time.sleep(2)
        polled = api_request(endpoint_url, "POST", "/api/auth/cli/poll", json_body={"code": started["code"], "secret": started["secret"]})
        if polled.get("status") == "approved":
            pname, info = verify_and_save_login(endpoint_url, polled["token"], requested_profile)
            actor = info.get("actor", {})
            if as_json:
                print_json({
                    "ok": True,
                    "status": "approved",
                    "profile": pname,
                    "url": info.get("publicBaseUrl") or endpoint_url,
                    "role": actor.get("role"),
                    "name": actor.get("name"),
                    "displayName": actor.get("displayName") or actor.get("name"),
                    "allowedPrefix": actor.get("allowedPrefix"),
                    "configPath": str(get_config_path()),
                })
            else:
                print(f'登录成功！已保存默认配置 "{pname}" ({get_config_path()})')
            return
    raise CliError("登录超时，未收到网页端授权确认，请重试。", 3)


def handle_profile(args: list[str], flags: dict, as_json: bool) -> None:
    sub = args[0] if args else "list"
    if sub in ("list", "ls"):
        cfg = load_config()
        items = [
            {**redact_profile(p), "isDefault": name == cfg.get("defaultProfile")}
            for name, p in cfg["profiles"].items()
        ]
        if as_json:
            print_json({"ok": True, "configPath": str(get_config_path()), "defaultProfile": cfg.get("defaultProfile"), "profiles": items})
        elif not items:
            print("尚未配置任何本地账户。可运行 `python3 scripts/cfbed.py login <url>`。")
        else:
            for p in items:
                mark = "*" if p["isDefault"] else " "
                print(f"{mark} {p['name']}  [{p['mode']}]  {p.get('endpoint') or p.get('publicBaseUrl') or '-'}")
        return
    if sub in ("add", "set"):
        if len(args) < 2:
            raise CliError("Usage: cfbed.py profile add <name> --url <url> --token <token> [--default]", 2)
        name = args[1].strip()
        if not re.fullmatch(r"[a-zA-Z0-9._-]{1,40}", name):
            raise CliError("Invalid profile name", 2)
        url = get_str(flags, "url")
        tok = get_str(flags, "token", "password")
        if not url or not tok:
            raise CliError("Worker mode requires --url and --token", 2)
        prof = {
            "name": name,
            "mode": "worker",
            "endpoint": normalize_endpoint(url),
            "token": tok,
        }
        if get_str(flags, "public-url"):
            prof["publicBaseUrl"] = normalize_endpoint(get_str(flags, "public-url") or "")
        if get_str(flags, "default-group", "group", "g"):
            prof["defaultGroup"] = get_str(flags, "default-group", "group", "g")
        if get_str(flags, "signing-secret"):
            prof["signingSecret"] = get_str(flags, "signing-secret")
        cfg = upsert_profile(prof, set_default=get_bool(flags, "default"))
        if as_json:
            print_json({"ok": True, "profile": redact_profile(prof), "isDefault": cfg.get("defaultProfile") == name, "configPath": str(get_config_path())})
        else:
            print(f'已保存配置 "{name}" (worker)')
        return
    if sub == "use":
        if len(args) < 2:
            raise CliError("Usage: cfbed.py profile use <name>", 2)
        cfg = load_config()
        if args[1] not in cfg["profiles"]:
            raise CliError(f'Profile "{args[1]}" does not exist.', 2)
        cfg["defaultProfile"] = args[1]
        save_config(cfg)
        if as_json:
            print_json({"ok": True, "defaultProfile": args[1]})
        else:
            print(f'已切换默认账户为 "{args[1]}"')
        return
    if sub == "show":
        prof = resolve_profile(args[1] if len(args) > 1 else None)
        red = redact_profile(prof)
        if as_json:
            print_json({"ok": True, "profile": red})
        else:
            print_json(red)
        return
    if sub in ("remove", "rm"):
        if len(args) < 2:
            raise CliError("Usage: cfbed.py profile remove <name>", 2)
        cfg = load_config()
        if args[1] not in cfg["profiles"]:
            raise CliError(f'Profile "{args[1]}" does not exist.', 2)
        del cfg["profiles"][args[1]]
        if cfg.get("defaultProfile") == args[1]:
            cfg["defaultProfile"] = next(iter(cfg["profiles"].keys()), None)
        save_config(cfg)
        if as_json:
            print_json({"ok": True, "removed": args[1], "defaultProfile": cfg.get("defaultProfile")})
        else:
            print(f'已移除账户配置 "{args[1]}"')
        return
    if sub == "test":
        prof = resolve_profile((args[1] if len(args) > 1 else None) or get_str(flags, "profile", "p"))
        endpoint, token = require_worker_creds(prof)
        info = api_request(endpoint, "GET", "/api/whoami", token=token)
        actor = info.get("actor", {})
        out = {
            "ok": True,
            "profile": prof.get("name"),
            "transport": "worker",
            "endpoint": endpoint,
            "account": info.get("account"),
            "bucket": info.get("bucket"),
            "role": actor.get("role"),
            "actorName": actor.get("name"),
            "displayName": actor.get("displayName") or actor.get("name"),
            "source": actor.get("source") or ("admin" if actor.get("role") == "admin" else "token"),
            "allowedPrefix": actor.get("allowedPrefix"),
            "quotaMb": actor.get("quotaMb"),
            "maxLinks": actor.get("maxLinks"),
            "publicBaseUrl": info.get("publicBaseUrl"),
        }
        if as_json:
            print_json(out)
        else:
            pfx = f"  prefix={out['allowedPrefix']}" if out["allowedPrefix"] else ""
            print(f"连接正常 [worker]  profile={out['profile']}  role={out['role']}{pfx}  url={out['publicBaseUrl']}")
        return
    raise CliError(f'Unknown profile subcommand "{sub}"', 2)


def require_worker_creds(prof: dict) -> tuple[str, str]:
    endpoint = (prof.get("endpoint") or "").rstrip("/")
    token = (prof.get("token") or "").strip()
    if not endpoint or not token:
        raise CliError(
            f'Profile "{prof.get("name")}" is missing endpoint/token for Worker mode (Python fallback supports Worker mode; use Node.js CLI for --via r2).',
            2,
        )
    return endpoint, token


ROOT_HELP = f"""cfbed v{VERSION} (Python 3 stdlib fallback CLI)

用法:
  python3 scripts/cfbed.py <command> [options]

核心命令:
  login <url>               一键登录（支持 --token、--start/--complete 或交互轮询）
  whoami                    验证当前配置连通性与身份权限
  up, upload <file...>      上传单个或多个图片/GIF/MP4（支持 URL 与 stdin）
  ls, list                  按分组或前缀列举文件
  rm, delete <key...>       删除一个或多个文件
  mv <key>                  移动文件到其他路径分组或重命名
  access <key>              单文件外链开关（--public / --private / --disable / --enable）
  sign <key>                生成带过期时间的临时签名外链
  link, ln <subcommand>     短链映射（create / list / get / update / delete）
  stats                     查看容量配额与路径分组统计
  policy <get|set>          外链与协作者策略（仅管理员）
  user <subcommand>         协作者管理（list / create / secret / reset / disable / enable / remove）
  profile <subcommand>      本地多账户管理（add / list / use / show / remove / test）

全局选项:
  -p, --profile <name>      指定本地账户配置
  --json                    输出严格 JSON
  -h, --help                显示帮助
"""


def main(argv: list[str]) -> None:
    pos, flags = parse_argv(argv)
    as_json = get_bool(flags, "json")
    cmd = pos[0] if pos else None

    if get_bool(flags, "version", "v") and not cmd:
        if as_json:
            print_json({"version": VERSION, "runtime": "python3"})
        else:
            print(VERSION)
        return

    if not cmd or cmd == "help" or get_bool(flags, "help", "h"):
        sys.stdout.write(ROOT_HELP)
        return

    if get_str(flags, "via") == "r2":
        raise CliError("Direct R2 mode (--via r2) requires the Node.js CLI (`cfbed` or `node scripts/cfbed.mjs`).", 2)

    canonical = {"up": "upload", "ls": "list", "rm": "delete", "ln": "link", "users": "user"}.get(cmd, cmd)

    if canonical == "login":
        handle_login(pos[1:], flags, as_json)
        return
    if canonical == "profile":
        handle_profile(pos[1:], flags, as_json)
        return
    if canonical == "whoami":
        handle_profile(["test", *pos[1:]], flags, as_json)
        return

    prof = resolve_profile(get_str(flags, "profile", "p"))
    endpoint, token = require_worker_creds(prof)

    if canonical == "upload":
        if get_bool(flags, "webp") or get_bool(flags, "avif") or get_str(flags, "max-width"):
            raise CliError("Local image conversion (--webp/--avif/--max-width) requires Node.js CLI with sharp; omit those flags to upload originals via Python.", 2)
        sources = ["-"] if get_bool(flags, "stdin") else pos[1:]
        if not sources:
            raise CliError("Missing input file, URL, or '-' for stdin.", 2)
        explicit_key = get_str(flags, "key", "k")
        slug = get_str(flags, "slug")
        if len(sources) > 1 and (explicit_key or slug):
            raise CliError("Cannot use --key or --slug when uploading multiple files.", 2)
        group = get_str(flags, "group", "g") or prof.get("defaultGroup")
        visibility = "private" if get_bool(flags, "private") else "public"
        shorten = get_bool(flags, "shorten") or bool(slug)
        out_fmt = get_str(flags, "format", "f")

        results = []
        for src in sources:
            data, filename, ct = load_input_asset(src, flags)
            res = api_request(
                endpoint,
                "POST",
                "/api/upload",
                token=token,
                raw_body=data,
                content_type=ct,
                extra_headers={"X-Filename": urllib.parse.quote(filename, safe="")},
                query={
                    "key": explicit_key,
                    "group": group,
                    "prefix": get_str(flags, "prefix"),
                    "filename": filename,
                    "flat": "1" if get_bool(flags, "flat") else None,
                    "visibility": visibility,
                    "shorten": "1" if shorten else None,
                    "slug": slug,
                },
                timeout=180,
            )
            entry = {
                "object": res["object"],
                "transform": {"transformed": False, "originalBytes": len(data), "finalBytes": len(data)},
            }
            if res.get("shortUrl"):
                entry["shortUrl"] = res["shortUrl"]
                entry["slug"] = res.get("slug")
            results.append(entry)

        if as_json or out_fmt == "json":
            if len(results) == 1:
                single = results[0]
                out = {"ok": True, "transport": "worker", "object": single["object"], "transform": single["transform"]}
                if single.get("shortUrl"):
                    out["shortUrl"] = single["shortUrl"]
                    out["slug"] = single.get("slug")
                print_json(out)
            else:
                print_json({"ok": True, "transport": "worker", "count": len(results), "items": results})
            return
        if out_fmt:
            for r in results:
                print(format_snippet(r["object"], out_fmt))
            return
        for r in results:
            obj = r["object"]
            print(obj["url"])
            if r.get("shortUrl"):
                print(f"短链: {r['shortUrl']}")
            sys.stderr.write(f"key={obj['key']}  group={obj['group']}  size={format_bytes(obj['size'])}\n")
        return

    if canonical == "list":
        res = api_request(
            endpoint,
            "GET",
            "/api/objects",
            token=token,
            query={
                "group": get_str(flags, "group", "g"),
                "prefix": get_str(flags, "prefix"),
                "q": get_str(flags, "search", "q"),
                "limit": get_str(flags, "limit", "n") or "50",
                "cursor": get_str(flags, "cursor"),
            },
        )
        if as_json:
            print_json({"ok": True, "count": len(res.get("items", [])), "nextCursor": res.get("nextCursor"), "items": res.get("items", [])})
            return
        items = res.get("items", [])
        if not items:
            print("(当前页无匹配结果)" if res.get("nextCursor") else "(无文件)")
        for item in items:
            tag = "私有" if item.get("effectiveVisibility") == "private" else "公开"
            if item.get("disabled"):
                tag += ",已禁用"
            print(f"{item['key']}  {format_bytes(item['size']):>9}  [{tag}]  {item['url']}")
        if res.get("nextCursor"):
            sys.stderr.write(f"下一页: --cursor {res['nextCursor']}\n")
        return

    if canonical == "delete":
        keys = pos[1:]
        if not keys:
            raise CliError("Usage: cfbed.py rm <key...>", 2)
        if len(keys) == 1:
            api_request(endpoint, "DELETE", f"/api/objects/{encode_path_segments(keys[0])}", token=token)
            res = {"deleted": keys, "count": 1}
        else:
            res = api_request(endpoint, "POST", "/api/objects/batch-delete", token=token, json_body={"keys": keys})
        if as_json:
            print_json({"ok": True, "deleted": res.get("deleted", keys), "count": res.get("count", len(keys))})
        else:
            print(f"已删除 {res.get('count', len(keys))} 个文件: {', '.join(res.get('deleted', keys))}")
        return

    if canonical == "mv":
        if len(pos) < 2:
            raise CliError("Usage: cfbed.py mv <key> (--group <group> | --to <newKey>)", 2)
        patch = {}
        if get_str(flags, "group", "g"):
            patch["moveToGroup"] = get_str(flags, "group", "g")
        if get_str(flags, "to"):
            patch["moveToKey"] = get_str(flags, "to")
        if not patch:
            raise CliError("Specify --group or --to", 2)
        res = api_request(endpoint, "PATCH", f"/api/objects/{encode_path_segments(pos[1])}", token=token, json_body=patch)
        if as_json:
            print_json(res)
        else:
            print(f"{pos[1]} -> {res['object']['key']}\n{res['object']['url']}")
        return

    if canonical == "access":
        if len(pos) < 2:
            raise CliError("Usage: cfbed.py access <key> [--public|--private] [--disable|--enable]", 2)
        patch = {}
        if get_bool(flags, "public"):
            patch["visibility"] = "public"
        if get_bool(flags, "private"):
            patch["visibility"] = "private"
        if get_bool(flags, "disable"):
            patch["disabled"] = True
        if get_bool(flags, "enable"):
            patch["disabled"] = False
        if not patch:
            raise CliError("Specify at least one of --public, --private, --disable, --enable", 2)
        res = api_request(endpoint, "PATCH", f"/api/objects/{encode_path_segments(pos[1])}", token=token, json_body=patch)
        if as_json:
            print_json(res)
        else:
            obj = res["object"]
            print(f"{obj['key']}  visibility={obj['effectiveVisibility']}  disabled={obj['disabled']}")
        return

    if canonical == "sign":
        if len(pos) < 2:
            raise CliError("Usage: cfbed.py sign <key> [--ttl 1h]", 2)
        ttl = get_str(flags, "ttl") or "1h"
        signing_secret = (prof.get("signingSecret") or "").strip()
        is_member = token.startswith("cfbu_") or token.startswith("cfbs_")
        base_url = (prof.get("publicBaseUrl") or endpoint).rstrip("/")
        if not get_bool(flags, "remote") and signing_secret and base_url and not is_member:
            res = sign_object_offline(base_url, pos[1], parse_duration_seconds(ttl), signing_secret)
            if as_json:
                print_json({"ok": True, **res})
            else:
                print(res["url"])
                sys.stderr.write(f"expires={res['expiresAt']}  mode=offline\n")
            return
        res = api_request(endpoint, "POST", "/api/sign", token=token, json_body={"key": pos[1], "ttl": ttl})
        if as_json:
            print_json({**res, "offline": False})
        else:
            print(res["url"])
            sys.stderr.write(f"expires={res['expiresAt']}  mode=remote\n")
        return

    if canonical == "stats":
        res = api_request(endpoint, "GET", "/api/stats", token=token, query={"fresh": "1" if get_bool(flags, "fresh") else None})
        if as_json:
            print_json(res)
            return
        st = res["stats"]
        if "memberQuotaBytes" in st:
            q_label = f"{format_mib(st['totalBytes'])} / {format_mib(st['memberQuotaBytes'])} ({st['usedPercent']}%)" if st["memberQuotaBytes"] > 0 else f"{format_mib(st['totalBytes'])} (不限)"
            print(f"个人空间: {q_label}  文件: {st['totalObjects']}  短链: {st['totalLinks']}")
        else:
            print(f"容量: {st['usedGb']:.2f} GB / {st['quotaGb']} GB ({st['usedPercent']}%)  文件: {st['totalObjects']}  短链: {st['totalLinks']}")
        for g in st.get("groups", []):
            priv = "  [私有]" if g.get("isPrivate") else ""
            print(f"  {g['name']:<20} {g['count']:>5} 个   {format_bytes(g['bytes']):>10}{priv}")
        return

    if canonical == "link":
        sub = pos[1] if len(pos) > 1 else "list"
        if sub in ("list", "ls"):
            res = api_request(endpoint, "GET", "/api/links", token=token, query={"q": get_str(flags, "search", "q")})
            if as_json:
                print_json(res)
            elif not res.get("items"):
                print("(无短链)")
            else:
                for l in res["items"]:
                    print(f"{l['shortUrl']}  ->  {l['target']}  [{l.get('owner')}]")
            return
        if sub in ("create", "add"):
            if len(pos) < 3:
                raise CliError("Usage: cfbed.py link create <url|key> [--slug s] [--ttl 7d] [--note '...']", 2)
            body: dict = {"target": pos[2]}
            for flag_k, api_k in (("slug", "slug"), ("mode", "mode"), ("ttl", "ttl"), ("note", "note")):
                val = get_str(flags, flag_k)
                if val is not None:
                    body[api_k] = val
            if get_str(flags, "status"):
                body["statusCode"] = int(get_str(flags, "status") or "302")
            res = api_request(endpoint, "POST", "/api/links", token=token, json_body=body)
            if as_json:
                print_json(res)
            else:
                print(res["link"]["shortUrl"])
            return
        if sub == "get":
            if len(pos) < 3:
                raise CliError("Usage: cfbed.py link get <slug>", 2)
            res = api_request(endpoint, "GET", f"/api/links/{urllib.parse.quote(pos[2], safe='')}", token=token)
            print_json(res if as_json else res["link"])
            return
        if sub in ("update", "set"):
            if len(pos) < 3:
                raise CliError("Usage: cfbed.py link update <slug> [--to ...] [--disable|--enable]", 2)
            body = {}
            if get_str(flags, "to", "url"):
                body["target"] = get_str(flags, "to", "url")
            if get_str(flags, "mode"):
                body["mode"] = get_str(flags, "mode")
            ttl_raw = get_str(flags, "ttl")
            if ttl_raw == "none":
                body["ttl"] = None
            elif ttl_raw:
                body["ttl"] = ttl_raw
            if get_bool(flags, "disable"):
                body["disabled"] = True
            elif get_bool(flags, "enable"):
                body["disabled"] = False
            if get_str(flags, "note") is not None:
                body["note"] = get_str(flags, "note")
            res = api_request(endpoint, "PATCH", f"/api/links/{urllib.parse.quote(pos[2], safe='')}", token=token, json_body=body)
            if as_json:
                print_json(res)
            else:
                print(f"{res['link']['shortUrl']} -> {res['link']['target']}")
            return
        if sub in ("delete", "rm"):
            if len(pos) < 3:
                raise CliError("Usage: cfbed.py link delete <slug>", 2)
            res = api_request(endpoint, "DELETE", f"/api/links/{urllib.parse.quote(pos[2], safe='')}", token=token)
            if as_json:
                print_json(res)
            else:
                print(f"已删除短链: {res['deleted']}")
            return
        raise CliError(f'Unknown link subcommand "{sub}"', 2)

    if canonical == "policy":
        sub = pos[1] if len(pos) > 1 else "get"
        if sub == "get":
            res = api_request(endpoint, "GET", "/api/policy", token=token)
            print_json(res if as_json else res["policy"])
            return
        if sub == "set":
            patch: dict = {}
            if get_str(flags, "referers") is not None:
                raw = (get_str(flags, "referers") or "").strip()
                patch["allowedReferers"] = [s.strip() for s in raw.split(",") if s.strip()] if raw else []
            for f_k, p_k in (
                ("allow-empty-referer", "allowEmptyReferer"),
                ("public-access", "publicAccess"),
                ("github-login", "githubLoginEnabled"),
            ):
                b = parse_opt_bool(get_str(flags, f_k))
                if b is not None:
                    patch[p_k] = b
            if get_str(flags, "private-prefixes") is not None:
                raw = (get_str(flags, "private-prefixes") or "").strip()
                patch["privatePrefixes"] = [s.strip() for s in raw.split(",") if s.strip()] if raw else []
            for f_k, p_k in (("cache-max-age", "cacheMaxAge"), ("member-quota-mb", "memberQuotaMb"), ("member-max-links", "memberMaxLinks")):
                if get_str(flags, f_k) is not None:
                    patch[p_k] = int(get_str(flags, f_k) or "0")
            for f_k, p_k in (("default-group", "defaultGroup"), ("public-url", "publicBaseUrl"), ("short-prefix", "shortLinkPrefix")):
                if get_str(flags, f_k) is not None:
                    patch[p_k] = get_str(flags, f_k)
            res = api_request(endpoint, "PUT", "/api/policy", token=token, json_body=patch)
            print_json(res if as_json else res["policy"])
            return
        raise CliError(f'Unknown policy subcommand "{sub}"', 2)

    if canonical == "user":
        sub = pos[1] if len(pos) > 1 else "list"
        if sub in ("list", "ls"):
            res = api_request(endpoint, "GET", "/api/users", token=token)
            if as_json:
                print_json(res)
            elif not res.get("users"):
                print("(无协作者)")
            else:
                for u in res["users"]:
                    q_str = f"{u['effectiveQuotaMb']}MB" if u.get("effectiveQuotaMb", 0) > 0 else "不限"
                    state = "[已禁用]" if u.get("disabled") else "[正常]"
                    print(f"{u['id']:<14} {u['displayName']:<14} [{u['source']}]  {u['allowedPrefix']:<18} {u['objectCount']:>4} 个  {format_mib(u['totalBytes']):>8} / {q_str}  {state}")
            return
        if sub in ("create", "add"):
            if len(pos) < 3:
                raise CliError("Usage: cfbed.py user create <displayName> [--username alice] [--quota 1024]", 2)
            body = {"displayName": pos[2]}
            if get_str(flags, "username"):
                body["username"] = get_str(flags, "username")
            if get_str(flags, "quota") is not None:
                body["quotaMb"] = int(get_str(flags, "quota") or "0")
            res = api_request(endpoint, "POST", "/api/users", token=token, json_body=body)
            if as_json:
                print_json(res)
            else:
                print(f"已创建协作者 ({res['user']['displayName']}): {res['user']['allowedPrefix']}")
                print(f"  密钥: {res['token']}")
            return
        if sub == "secret":
            if len(pos) < 3:
                raise CliError("Usage: cfbed.py user secret <userId>", 2)
            res = api_request(endpoint, "GET", f"/api/users/{urllib.parse.quote(pos[2], safe='')}/secret", token=token)
            if as_json:
                print_json(res)
            else:
                print(f"密钥 ({res['displayName']}): {res['token']}")
            return
        if sub in ("reset", "rotate"):
            if len(pos) < 3:
                raise CliError("Usage: cfbed.py user reset <userId>", 2)
            res = api_request(endpoint, "POST", f"/api/users/{urllib.parse.quote(pos[2], safe='')}/rotate", token=token)
            if as_json:
                print_json(res)
            else:
                print(f"已重置密钥 ({res['user']['displayName']}): {res['token']}")
            return
        if sub in ("disable", "enable"):
            if len(pos) < 3:
                raise CliError(f"Usage: cfbed.py user {sub} <userId>", 2)
            res = api_request(endpoint, "PATCH", f"/api/users/{urllib.parse.quote(pos[2], safe='')}", token=token, json_body={"disabled": sub == "disable"})
            if as_json:
                print_json(res)
            else:
                print(f"协作者 {pos[2]} 已{'禁用' if sub == 'disable' else '启用'}")
            return
        if sub in ("remove", "delete", "rm"):
            if len(pos) < 3:
                raise CliError("Usage: cfbed.py user remove <userId> [--purge-files]", 2)
            res = api_request(
                endpoint,
                "DELETE",
                f"/api/users/{urllib.parse.quote(pos[2], safe='')}",
                token=token,
                query={"purgeFiles": "1" if get_bool(flags, "purge-files") else None},
            )
            if as_json:
                print_json(res)
            else:
                print(f"已删除协作者 {res['deleted']}")
            return
        raise CliError(f'Unknown user subcommand "{sub}"', 2)

    raise CliError(f'Unknown command "{cmd}". Run `--help` for usage.', 2)


if __name__ == "__main__":
    as_json_flag = "--json" in sys.argv[1:]
    try:
        main(sys.argv[1:])
    except CliError as err:
        if as_json_flag:
            payload = {"ok": False, "error": str(err), "exitCode": err.exit_code}
            if err.details:
                payload.update(err.details)
            sys.stderr.write(json.dumps(payload, ensure_ascii=False) + "\n")
        else:
            sys.stderr.write(f"error: {err}\n")
        sys.exit(err.exit_code)
    except KeyboardInterrupt:
        sys.exit(130)
