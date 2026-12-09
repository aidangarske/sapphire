"""Read one numbered Jenkins build through Sapphire's own WebKit sign-in."""
import base64
import binascii
import io
import json
import os
import stat
from pathlib import Path
import re
import subprocess
import xml.etree.ElementTree as ET
import zipfile
import zlib
from urllib.parse import quote, unquote, urlsplit

BROWSER = Path.home() / ".local/share/claude-pr-router" / "jenkins/Sapphire Jenkins.app/Contents/MacOS/SapphireJenkins"
READER = Path.home() / ".local/share/sapphire/jenkins/Sapphire Jenkins Reader.app/Contents/MacOS/ReadJenkins"
ROOT = "https://cloud.wolfssl-test.com/jenkins/"
METADATA = "api/json?tree=number,artifacts%5BrelativePath%5D"
TESTS = "testReport/api/json?tree=suites%5Bcases%5BclassName,name,status,errorDetails%5D%5D"
TEXT = (".xml", ".trx", ".log", ".txt")
LIMIT = 1024 * 1024

def canonical_build(url):
    try:
        parsed = urlsplit(url)
    except (TypeError, ValueError):
        return ""
    if parsed.scheme != "https" or parsed.netloc != "cloud.wolfssl-test.com" or parsed.query or parsed.fragment:
        return ""
    parts = parsed.path.rstrip("/").split("/")
    if parts[-2:] == ["display", "redirect"]: parts = parts[:-2]
    elif parts[-1] in ("console", "consoleFull", "testReport"): parts = parts[:-1]
    if len(parts) < 5 or parts[:2] != ["", "jenkins"] or not re.fullmatch(r"[1-9][0-9]*", parts[-1]):
        return ""
    jobs = parts[2:-1]
    if len(jobs) % 2 or any(j != "job" for j in jobs[::2]):
        return ""
    for i in range(1, len(jobs), 2):
        name = unquote(jobs[i])
        if not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_(). @+-]*", name):
            return ""
        jobs[i] = quote(name, safe="-._")
    return "https://cloud.wolfssl-test.com/jenkins/" + "/".join(jobs) + "/" + parts[-1] + "/"

def eligible(repo, url):
    owner, sep, name = repo.partition("/")
    return owner.casefold() == "wolfssl" and bool(sep) and bool(name) and "/" not in name and bool(canonical_build(url))

def credential_file():
    config = Path(os.getenv("XDG_CONFIG_HOME", Path.home() / ".config"))
    return config / "sapphire/jenkins.netrc"


def sensitive_artifact(name):
    return re.search(r"config|credential|password|secret|token|(?:^|[/_.-])env(?:$|[/_.-])", name, re.I)


def diagnostic_artifact(name):
    return (safe_name(name) and name.lower().endswith(TEXT + (".zip",)) and
            not sensitive_artifact(name) and
            bool(re.search(r"test|fail|junit|console|output|build.?log|diagnostic|\.trx$", name, re.I)))


def resource(build, kind, name=None):
    """Closed set of reads. Callers cannot supply an HTTP verb, body or destination URL."""
    if kind == "identity" and not build and name is None:
        return ROOT + "whoAmI/api/json", 16000
    prefix = canonical_build(build)
    if not prefix or prefix != build:
        raise ValueError("Expected the failing numbered Jenkins build")
    routes = {"console": ("consoleText", 196608), "metadata": (METADATA, 262144), "tests": (TESTS, LIMIT)}
    if kind in routes and name is None:
        suffix, limit = routes[kind]
        return prefix + suffix, limit
    if kind == "artifact" and diagnostic_artifact(name):
        return prefix + "artifact/" + quote(name, safe="/"), LIMIT
    raise ValueError("Jenkins read is outside the allowed evidence routes")


def get(build, kind, name=None):
    url, limit = resource(build, kind, name)
    path = credential_file()
    if not path.is_file():
        if not READER.is_file():
            return b""
        args = [str(READER), kind] + ([build] if build else []) + ([name] if name else [])
        result = subprocess.run(args, capture_output=True, timeout=12)
        return result.stdout if result.returncode == 0 and len(result.stdout) <= limit else b""
    if stat.S_IMODE(path.stat().st_mode) & 0o077:
        return b""
    args = ["curl", "--disable", "--request", "GET", "--silent", "--fail", "--globoff", "--proto", "=https",
            "--max-redirs", "0", "--netrc-file", str(path), "--max-time", "7", "--max-filesize", str(limit)]
    if kind == "console":
        args += ["--range", "-%d" % limit]
    result = subprocess.run([*args, "--write-out", "\n%{http_code}", "--", url], capture_output=True, timeout=9)
    body, _, code = result.stdout.rpartition(b"\n")
    if result.returncode or code not in (b"200", b"206") or len(body) > limit:
        return b""
    return body


def token_json(build, kind):
    try:
        value = json.loads(get(build, kind))
        return value if isinstance(value, dict) else {}
    except (UnicodeError, ValueError):
        return {}


def token_reader(action, build="", diagnose=None):
    prefix = canonical_build(build)
    if action not in ("connect", "probe", "read") or (action == "read" and not prefix):
        return {"state": "unavailable"}
    path = credential_file()
    if path.is_file() and stat.S_IMODE(path.stat().st_mode) & 0o077:
        return {"state": "signin"}
    who = token_json("", "identity")
    if who.get("authenticated") is not True or who.get("anonymous") is True or not who.get("name") or who["name"] == "anonymous":
        return {"state": "signin"}
    if action != "read":
        return {"state": "connected"}
    info = token_json(prefix, "metadata")
    if info.get("number") != int(prefix.rstrip("/").split("/")[-1]):
        return {"state": "unavailable"}
    console = get(prefix, "console").decode(errors="replace")
    tests = token_json(prefix, "tests")
    failures = []
    for suite in tests.get("suites", []):
        for case in suite.get("cases", []):
            if case.get("status") in ("FAILED", "REGRESSION") and len(failures) < 60:
                failures.append("FAIL: %s.%s %s" % (case.get("className", ""), case.get("name", ""), case.get("errorDetails") or ""))
    artifacts = []
    labels = diagnose(console.splitlines())[0] if diagnose else {}
    if not failures and not set(labels).difference({"build command failed", "test failure"}):
        candidates = [a.get("relativePath") for a in info.get("artifacts", []) if isinstance(a, dict)]
        candidates = sorted((n for n in candidates if diagnostic_artifact(n)),
                            key=lambda n: not re.search("fail|junit|lasttest|test.?result", n, re.I))
        for name in candidates[:3]:
            data = get(prefix, "artifact", name)
            if data:
                item = {"path": name, "data": base64.b64encode(data).decode("ascii")}
                artifacts.append(item)
                if diagnose and any(diagnose(lines)[0] for _, lines in artifact_parts(item)):
                    break
    return {"state": "ok", "consoleText": console, "failures": failures, "artifacts": artifacts}


def browser(action, build="", diagnose=None):
    try:
        if action != "connect" or credential_file().is_file() or not BROWSER.is_file():
            return token_reader(action, build, diagnose)
        if not READER.is_file():
            return {"state": "unavailable"}
        # Only the operator's interactive sign-in window runs the legacy WebView.
        p = subprocess.run([str(BROWSER), "connect"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=615)
        if p.returncode == 0:
            data = json.loads(p.stdout)
            if isinstance(data, dict):
                return data
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    return {"state": "unavailable"}


def excerpt(line):
    # CI can echo environment or request headers. Persist only diagnostic lines.
    if re.search(r"authorization\s*[:=]|(?:password|token|secret|api[_-]?key)\s*[:=]|-----BEGIN .*PRIVATE KEY", line, re.I):
        return "[credential-bearing line omitted]"
    line = re.sub(r"https?://\S+@|\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+", "[redacted]", line)
    return re.sub(r"[\x00-\x1f\x7f-\x9f]", " ", line)[:700]

def text_lines(name, data):
    if name.lower().endswith((".xml", ".trx")):
        if b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper() or b"\0" in data:
            return []
        try:
            root = ET.fromstring(data)
        except ET.ParseError:
            return []
        rows = []
        for case in root.iter():
            tag = case.tag.rsplit("}", 1)[-1]
            if tag == "testcase":
                for item in case:
                    if item.tag.rsplit("}", 1)[-1] in ("error","failure"):
                        rows.extend([item.get("message",""), (item.text or "")[:1000],
                                     "FAIL: " + case.get("classname","") + "." + case.get("name","")])
            elif tag == "UnitTestResult" and case.get("outcome") in ("Failed", "Error"):
                rows.extend([(el.text or "")[:1000] for el in case.iter() if el.tag.rsplit("}",1)[-1] == "Message"])
                rows.append("FAIL: " + case.get("testName",""))
        return rows[:1200]
    return data.decode("utf-8", "replace").splitlines() if b"\0" not in data else []

def safe_name(name):
    return isinstance(name, str) and 0 < len(name) <= 400 and all(
        p not in ("", ".", "..") for p in name.split("/")) and not re.search(r"[\\%:?\x00-\x1f]", name)

def artifact_parts(item):
    name = item.get("path", "")
    if not safe_name(name) or not name.lower().endswith(TEXT + (".zip",)):
        return
    try:
        encoded = item["data"]
        if len(encoded) > 4 * (LIMIT + 2) // 3 + 4: return
        data = base64.b64decode(encoded, validate=True)
        if len(data) > LIMIT: return
        if name.lower().endswith(TEXT):
            yield name, text_lines(name, data)
            return
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            remaining, count = 2 * LIMIT, 0
            for f in archive.infolist():
                if (not safe_name(f.filename) or sensitive_artifact(f.filename) or not f.filename.lower().endswith(TEXT) or f.flag_bits & 1
                        or f.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                        or not 0 < f.file_size <= min(LIMIT, remaining)):
                    continue
                with archive.open(f) as stream:
                    chunk = stream.read(f.file_size + 1)
                remaining -= len(chunk)
                yield name + "/" + f.filename, text_lines(f.filename, chunk)
                count += 1
                if count == 6: break
    except (KeyError, TypeError, ValueError, OSError, RuntimeError, EOFError, zipfile.BadZipFile, zlib.error, binascii.Error):
        return

def collect(url, diagnose):
    result = browser("read", url, diagnose)
    state = result.get("state")
    if state != "ok":
        return dict(state="signin" if state == "signin" else "unavailable", evidence=[], sources=[])
    parts = [("Jenkins console", result.get("consoleText","").splitlines()),
             ("Jenkins test report", result.get("failures",[]))]
    for item in result.get("artifacts",[])[:3]:
        parts.extend(artifact_parts(item))
    evidence, sources = [], []
    for source, lines in parts:
        if not lines: continue
        sources.append(excerpt(source))
        # Bound the strings entering the diagnostic regexes, including wide XML output.
        labels, _, primary = diagnose([excerpt(s) for s in lines if isinstance(s,str)][:18000])
        for s in [primary, *labels.values()]:
            if s and all(s != record[0] for record in evidence):
                evidence.append([s, excerpt(source)])
    return dict(state="ok", evidence=evidence[:24], sources=sources)
