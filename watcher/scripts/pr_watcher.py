#!/usr/bin/env python3
"""Watch explicitly selected pull requests. Use 'sapphire watcher --help'."""
import argparse
from collections import Counter
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import shutil
import zipfile
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import time
from urllib.parse import quote

# Also resolve the installed symlink and the source loader used by the tests.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import jenkins_evidence as jenkins

STATE = Path(os.environ.get("PR_WATCHER_STATE", Path.home() / ".local/state/pr-router"))
SKILL_DIR = Path(__file__).resolve().parent.parent / "skills/pr-ci-watcher"
PROTOCOL = "pr-ci-watcher/v2"
MODELS = {"codex": "gpt-5.6-luna", "claude": "haiku"}
BAD = {"failure", "timed_out", "action_required", "startup_failure", "stale"}
BOTS = {"copilot", "copilot-pull-request-reviewer", "copilot-swe-agent", "wolfssl-fenrir-bot",
        "fenrir", "fenrir-bot", "claude"}
QUERY = """query($cursor:String) {
  viewer { login pullRequests(first:50, after:$cursor, states:OPEN, orderBy:{field:UPDATED_AT,direction:DESC}) {
    pageInfo {hasNextPage endCursor}
    nodes { number repository {nameWithOwner} baseRefName headRefOid updatedAt
      reviews(last:1, states:[APPROVED,CHANGES_REQUESTED,COMMENTED,DISMISSED]) {
        totalCount nodes {databaseId submittedAt state} }
      comments(last:1) { totalCount nodes {databaseId updatedAt} }
      commits(last:1) {nodes {commit {statusCheckRollup {state}}}}
    }
  }}
}"""


def run(args, **options):
    result = subprocess.run(args, capture_output=True, text=True, errors="replace",
                            timeout=options.pop("timeout", 45), **options)
    if result.returncode:
        msg = (result.stderr.strip() or result.stdout.strip() or "command failed").splitlines()[0]
        raise RuntimeError("%s: %s" % (args[0], msg[:280]))
    return result.stdout


def api(path):
    return json.loads(run(["gh", "api", path]))


def pages(path, field=None):
    page = 1
    while True:
        data = api(path + ("&" if "?" in path else "?") + "per_page=100&page=%d" % page)
        rows = data[field] if field else data
        yield from rows
        if len(rows) < 100:
            return
        page += 1


def inventory():
    cursor = None
    prs = {}
    while True:
        args = ["gh", "api", "graphql", "-f", "query=" + QUERY]
        if cursor:
            args += ["-f", "cursor=" + cursor]
        viewer = json.loads(run(args))["data"]["viewer"]
        connection = viewer["pullRequests"]
        for pr in connection["nodes"]:
            repo = pr["repository"]["nameWithOwner"]
            key = ("%s#%d" % (repo, pr["number"])).lower()
            commits = pr["commits"]["nodes"]
            rollup = (commits[-1]["commit"]["statusCheckRollup"] if commits else None) or {}
            prs[key] = dict(repo=repo, number=pr["number"], sha=pr["headRefOid"],
                            base=pr["baseRefName"], ci=rollup.get("state", "NO CHECKS"),
                            marker=json.dumps([pr["updatedAt"], pr["reviews"], pr["comments"]]))
        if not connection["pageInfo"]["hasNextPage"]:
            return viewer["login"], prs
        cursor = connection["pageInfo"]["endCursor"]


CHECK_FIELDS = """commits(last:1) {nodes {commit {oid statusCheckRollup {state contexts(first:1) {
      checkRunCountsByState {state count} statusContextCountsByState {state count}
    }}}}}"""

SELECTED_QUERY = """query($owner:String!, $repo:String!, $number:Int!) {
  viewer { login }
  repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
    number state title headRefOid baseRefName updatedAt
    reviews(last:1, states:[APPROVED,CHANGES_REQUESTED,COMMENTED,DISMISSED]) {
      totalCount nodes {databaseId submittedAt state} }
    comments(last:1) { totalCount nodes {databaseId updatedAt} }
    commits(last:1) {nodes {commit {status {contexts {context state description targetUrl}}}}}
    """ + CHECK_FIELDS + """
  } }
}"""


def ci_summary(rollup):
    if not rollup:
        return "NO CHECKS", 0, 0
    contexts = rollup.get("contexts") or {}
    counts = Counter()
    complete = True
    for field in ("checkRunCountsByState", "statusContextCountsByState"):
        rows = contexts.get(field)
        if rows is None:
            complete = False
            continue
        for row in rows:
            counts[row["state"].lower()] += row["count"]

    running = {"expected", "pending", "queued", "requested", "in_progress", "waiting"}
    failed = sum(counts[state] for state in BAD) + counts["error"]
    pending = sum(counts[state] for state in running)
    known = BAD | running | {"error", "success", "skipped", "neutral", "cancelled"}
    aggregate = rollup.get("state") or "UNKNOWN"
    if not complete or any(n for state, n in counts.items() if state not in known):
        return ("FAILURE" if failed else aggregate), None, None

    # GitHub can roll a cancellation up to FAILURE even while other jobs run.
    if failed:
        state = "FAILURE"
    elif pending:
        state = "PENDING"
    elif counts["cancelled"] and not (counts["success"] and aggregate == "SUCCESS"):
        state = "CANCELLED"
    elif counts["success"]:
        state = "SUCCESS"
    elif counts["skipped"] or counts["neutral"]:
        state = "NEUTRAL"
    else:
        state = "NO CHECKS"
    return state, failed, pending


def selected_pr(key):
    repo, number = parse_pr(key)
    owner, name = repo.split("/")
    observed_at = time.time()
    data = json.loads(run(["gh", "api", "graphql", "-f", "query=" + SELECTED_QUERY,
                           "-f", "owner=" + owner, "-f", "repo=" + name, "-F", "number=%d" % number]))["data"]
    pr = (data.get("repository") or {}).get("pullRequest")
    if not pr:
        raise ValueError("PR unavailable to this GitHub account")
    snapshot = check_snapshot(pr, observed_at)
    nodes = pr["commits"]["nodes"]
    legacy = (nodes[-1]["commit"].get("status") if nodes else None) or {}
    return data["viewer"]["login"], dict(snapshot, repo=repo, number=number, base=pr["baseRefName"],
        external_statuses=legacy.get("contexts", []),
        marker=json.dumps([pr["updatedAt"], pr["reviews"], pr["comments"]]))


def check_snapshot(pr, observed_at):
    commits = pr["commits"]["nodes"]
    commit = commits[-1]["commit"] if commits else {}
    if commit and commit["oid"] != pr["headRefOid"]:
        raise ValueError("PR head changed while reading checks; waiting for next poll")
    rollup = commit.get("statusCheckRollup") or {}
    ci, failed, pending = ci_summary(rollup)
    runs = (rollup.get("contexts") or {}).get("checkRunCountsByState")
    failed_runs = None if failed is None or runs is None else sum(r["count"] for r in runs if r["state"].lower() in BAD)
    return dict(sha=pr["headRefOid"], observed_at=observed_at,
        state=pr["state"], title=pr["title"], ci=ci,
        failed_checks=failed, pending_checks=pending, failed_runs=failed_runs)


def db_open(readonly=False):
    path = STATE / "watcher.sqlite3"
    if readonly and path.is_file():
        db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, isolation_level=None, timeout=30)
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        return db
    if not readonly:
        STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(":memory:" if readonly else str(path), isolation_level=None, timeout=30)
    db.row_factory = sqlite3.Row
    db.executescript("""
        CREATE TABLE IF NOT EXISTS watchlist (pr TEXT PRIMARY KEY, token TEXT NOT NULL, cursor INTEGER NOT NULL,
            title TEXT DEFAULT '', state TEXT DEFAULT 'QUEUED', checked INTEGER, error TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS head_checks (pr TEXT, sha TEXT, failed INTEGER, pending INTEGER,
            last_failure INTEGER, PRIMARY KEY(pr,sha));
        CREATE TABLE IF NOT EXISTS failure_inventory (pr TEXT PRIMARY KEY, sha TEXT, token TEXT,
            sampled REAL, jobs TEXT);
        CREATE TABLE IF NOT EXISTS confirmed_causes (pr TEXT, sha TEXT, job TEXT, cause TEXT,
            verdict TEXT, synopsis TEXT, PRIMARY KEY(pr,sha,job));
        CREATE TABLE IF NOT EXISTS sent_digests (pr TEXT, sha TEXT, cause TEXT, PRIMARY KEY(pr,sha,cause));
        CREATE TABLE IF NOT EXISTS retry_runs (pr TEXT, sha TEXT, job TEXT, run_id INTEGER, attempt INTEGER,
            name TEXT, state TEXT, updated INTEGER, PRIMARY KEY(pr,sha,job));
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS prs (pr TEXT PRIMARY KEY, sha TEXT, ci TEXT, marker TEXT, open INTEGER);
        CREATE TABLE IF NOT EXISTS feedback (pr TEXT, item TEXT, PRIMARY KEY(pr,item));
        CREATE TABLE IF NOT EXISTS notices (id INTEGER PRIMARY KEY, ts INTEGER, pr TEXT, message TEXT);
        CREATE TABLE IF NOT EXISTS triage (pr TEXT, sha TEXT, job TEXT, report TEXT,
            PRIMARY KEY(pr,sha,job));
        CREATE TABLE IF NOT EXISTS jenkins_reads (build TEXT, generation TEXT, checked REAL, payload TEXT,
            PRIMARY KEY(build,generation));
        CREATE TABLE IF NOT EXISTS jenkins_diagnoses (pr TEXT, sha TEXT, job TEXT, build TEXT, generation TEXT,
            checked REAL, state TEXT, name TEXT, signature TEXT, recovered INTEGER DEFAULT 0, PRIMARY KEY(pr,sha,job));
        CREATE TABLE IF NOT EXISTS worker_runs (
            id TEXT PRIMARY KEY, pr TEXT NOT NULL, sha TEXT NOT NULL, job TEXT NOT NULL, backend TEXT NOT NULL,
            model TEXT NOT NULL, started REAL NOT NULL, finished REAL, state TEXT NOT NULL,
            evidence TEXT NOT NULL, verdict TEXT DEFAULT '', reply TEXT DEFAULT '');
        CREATE INDEX IF NOT EXISTS worker_runs_started ON worker_runs(started);
        CREATE TABLE IF NOT EXISTS investigation (
            pr TEXT PRIMARY KEY, sha TEXT NOT NULL, token TEXT NOT NULL, phase TEXT NOT NULL, updated REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS assessments (evidence TEXT PRIMARY KEY, verdict TEXT, reason TEXT);
        CREATE TABLE IF NOT EXISTS retries (pr TEXT, sha TEXT, check_key TEXT, signature TEXT,
            job TEXT, PRIMARY KEY(pr,sha,job));
    """)
    # Older workers may still be publishing into this DB after an update.
    # Enforce merge retirement for those writes too, and apply it to saved merges.
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='retire_merged_watch'").fetchone():
        db.executescript("""
            BEGIN IMMEDIATE;
            CREATE TRIGGER IF NOT EXISTS retire_merged_watch AFTER UPDATE OF state ON watchlist
            WHEN NEW.state='MERGED'
            BEGIN
                DELETE FROM watchlist WHERE pr=NEW.pr;
                UPDATE retry_runs SET state='closed',updated=strftime('%s','now')
                    WHERE pr=NEW.pr AND state IN ('requested','running');
                INSERT INTO notices(ts,pr,message)
                    VALUES (strftime('%s','now'),NEW.pr,'Watch finished · PR merged');
                UPDATE settings SET value='0' WHERE key='enabled' AND NOT EXISTS (SELECT 1 FROM watchlist);
            END;
            UPDATE watchlist SET state='MERGED' WHERE state='MERGED';
            COMMIT;
        """)
    # Retry old label-only diagnoses on current watched Actions jobs once.
    if not setting(db, "actions-log-evidence-v2"):
        with db:
            db.execute("BEGIN IMMEDIATE")
            if not setting(db, "actions-log-evidence-v2"):
                db.execute("""DELETE FROM triage WHERE job NOT GLOB '*[^0-9]*'
                    AND report LIKE '%: uncertain | %'
                    AND EXISTS (SELECT 1 FROM prs JOIN watchlist USING(pr)
                        WHERE prs.pr=triage.pr AND prs.sha=triage.sha AND prs.open=1)""")
                put(db, "actions-log-evidence-v2", 1)
    return db


def setting(db, key, default=""):
    row = db.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return row[0] if row else default


def put(db, key, value):
    db.execute("INSERT OR REPLACE INTO settings VALUES (?,?)", (key, str(value)))


@contextlib.contextmanager
def lock(name, blocking=True):
    with (STATE / name).open("a") as fd:
        fcntl.flock(fd, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        yield


def clean(value):
    # Preserve review Markdown and remove terminal control sequences.
    return re.sub(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]", "", value or "")


def notice(db, pr, message):
    db.execute("INSERT INTO notices(ts,pr,message) VALUES (?,?,?)", (int(time.time()), pr, message))


def review_items(repo, num, login):
    prefix = "repos/%s" % repo
    for kind, path in (("review", "pulls/%s/reviews"), ("inline", "pulls/%s/comments"),
                       ("comment", "issues/%s/comments")):
        for item in pages(prefix + "/" + path % num):
            user = item.get("user") or {}
            author = user.get("login", "")
            if not author or author.lower() == login.lower() or item.get("state") == "PENDING":
                continue
            if user.get("type") == "Bot" or author.lower().endswith("[bot]"):
                if author.lower().removesuffix("[bot]") not in BOTS:
                    continue
            yield kind, author, item


def review_sync(db, key, items, baseline):
    groups = {}
    for kind, author, item in items:
        cursor = db.execute("INSERT OR IGNORE INTO feedback VALUES (?,?)", (key, kind + str(item["id"])))
        if cursor.rowcount and not baseline:
            groups.setdefault(author, []).append(item.get("state") or kind)
    return ["%s: %s" % (who, ", ".join(sorted(set(kinds)))) for who, kinds in groups.items()]


def parse_pr(arg):
    m = re.fullmatch(r"(?:https://github\.com/)?([\w.-]+/[\w.-]+)(?:#|/pull/)([1-9]\d*)/?", arg)
    if m:
        return m.group(1), int(m.group(2))
    if re.fullmatch(r"#?[1-9]\d*", arg):
        repo = run(["gh", "repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).strip()
        return repo, int(arg.lstrip("#"))
    raise ValueError("Use owner/repo#123, a PR URL, or a number in the repository.")


def copy_text(text):
    if sys.platform == "darwin":
        args = ["pbcopy"]
    elif os.getenv("WAYLAND_DISPLAY") and shutil.which("wl-copy"):
        args = ["wl-copy"]
    elif os.getenv("DISPLAY") and shutil.which("xclip"):
        args = ["xclip", "-selection", "clipboard"]
    elif os.getenv("DISPLAY") and shutil.which("xsel"):
        args = ["xsel", "--clipboard", "--input"]
    else:
        raise ValueError("Clipboard unavailable. Run sapphire watcher feedback or report without --copy to print it.")
    # Clipboard helpers may fork a selection owner. Do not give it a captured output pipe.
    subprocess.run(args, input=text, text=True, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def feedback(arg, copy, author_filter=None, latest=False):
    repo, num = parse_pr(arg)
    login = api("user")["login"]
    reviews = list(review_items(repo, num, login))
    text, count = review_text(repo, num, reviews, author_filter, latest)
    if not count:
        print("No review feedback for %s#%d." % (repo, num))
    elif copy:
        copy_text(text)
        print("Copied %d feedback items for %s#%d." % (count, repo, num))
    else:
        print(text, end="")


def review_text(repo, num, reviews, author_filter=None, latest=False):
    items = []
    if author_filter:
        match = author_filter.lower().removesuffix("[bot]")
        if match == "copilot":
            authors = {a for a in BOTS if a.startswith("copilot")}
        elif match == "fenrir":
            authors = {a for a in BOTS if "fenrir" in a}
        else:
            authors = {match}
        reviews = [entry for entry in reviews if entry[1].lower().removesuffix("[bot]") in authors]
    if latest:
        last = max((item for kind, _, item in reviews if kind == "review"),
                   key=lambda r: (r.get("submitted_at") or "", r["id"]), default=None)
        if last:
            reviews = [(kind, author, item) for kind, author, item in reviews
                       if (kind == "review" and item["id"] == last["id"])
                       or (kind == "inline" and item.get("pull_request_review_id") == last["id"])]
        elif reviews:
            reviews = [max(reviews, key=lambda v: v[2].get("created_at") or "")]
    for kind, author, item in reviews:
        where = ""
        if item.get("path"):
            where = "  %s:%s" % (item["path"], item.get("line") or item.get("original_line") or "?")
        items.append((item.get("submitted_at") or item.get("created_at") or "",
                      "%s  %s  %s%s\n%s\n%s" % (author, item.get("state") or kind,
                      item.get("submitted_at") or item.get("created_at", ""), where,
                      item.get("body") or "(no review body)", item.get("html_url", ""))))
    if not items:
        return "", 0
    body = clean("# %s#%d\n\n" % (repo, num) + "\n\n".join(v for _, v in sorted(items)) + "\n")
    return body, len(items)


# Patterns name evidence that can be sent without including raw logs or repository names.
PATTERNS = (
    ("runner lost communication", r"(?:hosted runner|runner) (?:has )?lost communication|lost communication with the server"),
    ("runner provisioning failure", r"failed to (?:acquire|provision) (?:a |the )?(?:hosted )?runner"),
    ("runner disk full", r"no space left on device"),
    ("dependency service unavailable", r"(?:fatal: unable to access|failed to (?:download|fetch)).{0,200}(?:503|502|connection reset|could not resolve host)"),
    ("compiler error", r"\b(?:fatal error|error [A-Z]+[0-9]+):|:\d+(?::\d+)?: error:"),
    ("assertion failure", r"assertion.{0,160}failed|assert(?:ion)?error|assertionfailure"),
    ("test failure", r"(?:^|\s)(?-i:FAILED |FAIL: |FAIL  )\S+|\b[1-9]\d* tests? failed"),
    ("linked image exceeds target memory", r"will not fit in region|region .{1,100}overflowed by|overlaps section"),
    ("linker error", r"undefined (?:reference|symbols?)|unresolved external symbol|multiple definition of"
                     r"|duplicate symbol|ld: symbol"),
    ("missing build input", r"no rule to make target|fatal: .{0,120}not found|fatal error: .{0,180}no such file"),
    ("build command failed", r"collect2: error: ld returned|make(?:\[\d+\])?: \*\*\* .+ Error [1-9]"),
    ("CI account or quota blocked", r"account is locked|spending limit|billing.{0,70}(?:blocked|failed|limit)"),
)
INFRA = {name for name, _ in PATTERNS[:4]}
BASELINE_BUILD = "previously passing test no longer builds"
BASELINE_TEST = "previously passing test now fails"
CODE = {name for name, _ in PATTERNS[4:-1]} | {BASELINE_BUILD, BASELINE_TEST}


def actions_output(line):
    line = re.sub(r"\x1b\[[0-9;]*[a-zA-Z]", "", line)
    return re.sub(r"^\d{4}-\d\d-\d\dT\S+[ \t]?", "", line)


def actions_evidence(lines, hints=()):
    # Run commands, setup environment, checkout credentials and post-job cleanup
    # are not test output. Restrict all excerpts (including regex hits) to output.
    lines = [actions_output(raw) for raw in lines]
    # Combined archive logs also contain successful steps (including negative
    # tests emitting expected errors). Prefer the command that actually exited.
    command = 0
    for i, line in enumerate(lines):
        if line.startswith("##[group]Run "):
            command = i
        elif line.startswith("##[error]Process completed with exit code"):
            lines = lines[command:i]
            break
    output = []
    setup = False
    private_key = False
    for line in lines:
        if line.startswith("Post job cleanup."):
            break
        if line.startswith("##[group]Run "):
            setup = True
        if line.startswith("##[endgroup]"):
            setup = False
            continue
        if "-----BEGIN " in line and "PRIVATE KEY-----" in line:
            private_key = True
        if private_key:
            private_key = "-----END " not in line
            continue
        if setup or line.startswith(("[command]", "##[group]", "##[warning]")):
            continue
        if line.startswith("##[error]Process completed with exit code"):
            break
        if (not line.strip() or line.lstrip().startswith(("echo ", "+ ", "Run "))
                or re.match(r"^\s*(?:export\s+)?[A-Z_][A-Z_0-9]*=(?!=)", line)
                or re.fullmatch(r"\s*[A-Za-z0-9+/=]{48,}\s*", line)
                or re.search(r"(?i)\b(?:bearer|basic)\s+[\w.+/=-]{8,}|://\S+[?@]|\b(?:set-cookie|cookie):|"
                             r"--(?:password|token|api-key)\s+\S+", line)):
            continue
        safe = jenkins.excerpt(line)
        if safe == "[credential-bearing line omitted]":
            continue
        safe = re.sub(r"\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{40,}\b", "[redacted]", safe)
        output.append(safe)
    labels, sig, excerpt = diagnostics(output, [jenkins.excerpt(h) for h in hints])
    # Include neighbours of the first diagnostic and the last output before exit.
    # The latter lets the worker read unfamiliar harness formats without a regex.
    anchor = next((i for i, row in enumerate(output) if excerpt and
                   (row.strip() == excerpt or excerpt.startswith(row.strip() + " · "))), None)
    indices = list(range(max(0, len(output) - 12), len(output)))
    if anchor is not None:
        indices = list(range(max(0, anchor - 2), min(len(output), anchor + 6))) + indices
    context = list(dict.fromkeys(output[i].strip()[:240] for i in dict.fromkeys(indices)))
    return labels, sig, excerpt, context[:16]


def log_evidence(repo, job_id, hints=(), step=None):
    with tempfile.TemporaryFile() as fh:
        proc = subprocess.run(["gh", "api", "repos/%s/actions/jobs/%d/logs" % (repo, job_id)],
                              stdout=fh, stderr=subprocess.DEVNULL, timeout=45)
        if proc.returncode:
            return (*diagnostics([], hints), None)
        # Completed steps have UTC timestamps. Select the failing step even if
        # a long upload or teardown pushed its output outside the job's tail.
        if step and step.get("started_at") and step.get("completed_at"):
            start, end = (step[k][:19].encode() for k in ("started_at", "completed_at"))
            fh.seek(0)
            bounded = bytearray()
            for raw in fh:
                stamp = raw[:19]
                if stamp > end and re.match(rb"\d{4}-\d\d-\d\dT", stamp):
                    break
                if start <= stamp <= end:
                    bounded.extend(raw[-384000:])
                    if len(bounded) > 768000:
                        del bounded[:-384000]
            if bounded:
                return actions_evidence(bounded[-384000:].decode(errors="replace").splitlines(), hints)
        end = fh.seek(0, os.SEEK_END)
        fh.seek(max(0, end - 384000))
        lines = fh.read().decode(errors="replace").splitlines()
    return actions_evidence(lines, hints)


def smoke_baseline(lines):
    # A missing baseline entry names the test that used to pass. Build skips
    # and the separately listed newly passing tests are normal for this harness.
    try:
        start = lines.index("REGRESSION: these built and passed before and do not now:") + 1
    except ValueError:
        return None
    missing = set()
    for line in lines[start:]:
        if not re.fullmatch(r"[ \t]+[\w.-]+", line):
            break
        missing.add(line.strip())
    for index, line in enumerate(lines[:start]):
        marker = re.fullmatch(r"(BUILD FAIL|FAIL) ([\w.-]+)", line)
        if not marker or marker[2] not in missing:
            continue
        # The harness prints only the tail of GCC's diagnostic. Keep the source
        # line and declaration site even if the primary error was truncated.
        context = [line]
        for detail in lines[index + 1:index + 6]:
            if not detail.startswith((" ", "\t")):
                break
            source = re.fullmatch(r"\s*(\d+)\s*\|\s*(\S.*)", detail)
            if source:
                context.append(source[1] + ": " + source[2])
            elif re.search(r":\d+(?::\d+)?: (?:note|(?:fatal )?error):", detail):
                context.append(detail.strip())
        return (BASELINE_BUILD if marker[1] == "BUILD FAIL" else BASELINE_TEST,
                jenkins.excerpt(" · ".join(context))[:480])
    return None


def diagnostics(lines, hints=()):
    found = {}
    # Remove the timestamp separator without discarding the harness indentation.
    lines = [re.sub(r"\x1b\[[0-9;]*[a-zA-Z]", "",
                    re.sub(r"^\d{4}-\d\d-\d\dT\S+[ \t]?", "", line))
             for line in lines]
    for line in lines + list(hints):
        if line.startswith("##[group]") or line.lstrip().startswith(("echo ", "+ echo ")):
            continue
        for label, pattern in PATTERNS:
            if label not in found and re.search(pattern, line, re.I):
                found[label] = clean(line.strip())[:300]
    baseline = smoke_baseline(lines)
    # A harness can also lose its runner or fail to fetch a dependency. In that
    # case a missing baseline entry is a consequence, not a second code signal.
    if baseline and (not INFRA.intersection(found) or CODE.intersection(set(found) - {"build command failed"})):
        found[baseline[0]] = baseline[1]
    if not found:
        candidates = list(hints) + [line.split("##[error]", 1)[1] for line in lines if "##[error]" in line]
        fallback = next((clean(line)[:240] for line in candidates if line and
                         not line.startswith("Process completed with exit code")), "")
        return {}, "", fallback
    # Match a concrete diagnostic, including test/error text, across independent commits.
    strong = [name for name in found if name != "build command failed"]
    if not strong:
        return found, "", found["build command failed"]
    primary = next((name for name in strong if name in CODE), strong[0])
    diagnostic = found[primary]
    normalized = re.sub(r"\b[0-9a-f]{8,40}\b|/home/runner/work/[^ ]+/|\b\d+\.\d+s\b", "", diagnostic)
    if baseline and primary != baseline[0]:
        diagnostic += " · " + baseline[1]
    return found, hashlib.sha256(normalized.encode()).hexdigest(), diagnostic


def analyze(facts, db, key, token, backend, request_id):
    schema_path = SKILL_DIR / "response.schema.json"
    schema = json.loads(schema_path.read_text())
    request = {"protocol": PROTOCOL, "request_id": request_id, "evidence": facts}
    prompt = (SKILL_DIR / "classify.md").read_text() + "\n" + json.dumps(request)
    with tempfile.TemporaryDirectory(prefix="sapphire-ci-") as directory:
        reply = Path(directory) / "reply.json"
        if backend == "codex":
            args = ["codex", "--ask-for-approval", "never", "exec", "--ignore-user-config",
                "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
                "--disable", "shell_tool", "--disable", "apps", "--disable", "plugins",
                "--disable", "hooks", "--disable", "multi_agent", "--enable", "skip_host_skill_discovery",
                "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0",
                "--model", MODELS[backend], "-c", 'model_reasoning_effort="low"',
                "--output-schema", str(schema_path), "--output-last-message", str(reply), "-"]
        else:
            args = ["claude", "-p", "--model", MODELS[backend], "--tools", "", "--strict-mcp-config",
                    "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands", "--setting-sources", "",
                    "--no-session-persistence", "--output-format", "json", "--json-schema", json.dumps(schema)]
        try:
            with lock("watcher-control.lock"):
                if not active(db, key, token):
                    return None
                worker = subprocess.Popen(args, cwd=directory, stdin=subprocess.PIPE, stdout=subprocess.PIPE if backend == "claude" else subprocess.DEVNULL,
                                          stderr=subprocess.PIPE, text=True, errors="replace")
                db.execute("UPDATE worker_runs SET state='running',started=? WHERE id=?", (time.time(), request_id))
            try:
                stdout, stderr = worker.communicate(prompt, timeout=90)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.communicate()
                raise
        except OSError as exc:
            raise RuntimeError("Could not start the %s CI worker: %s" % (backend, exc)) from exc
        if worker.returncode:
            lines = [line.strip() for line in stderr.splitlines() if line.strip()]
            detail = next((line for line in reversed(lines) if "error" in line.lower()), "")
            raise RuntimeError("%s CI worker exited %d. Check %s sign-in. %s" % (backend, worker.returncode, backend, detail[:220]))
        if backend == "claude":
            envelope = json.loads(stdout)
            if not isinstance(envelope, dict) or envelope.get("is_error"):
                raise ValueError("Claude CI worker returned an error")
            answer = envelope.get("structured_output")
        else:
            if not reply.is_file():
                raise ValueError("Codex CI worker returned no report")
            answer = json.loads(reply.read_text())
    if (not isinstance(answer, dict) or set(answer) != set(schema["required"])
            or answer["protocol"] != PROTOCOL or answer["request_id"] != request_id
            or answer["classification"] not in schema["properties"]["classification"]["enum"]
            or not isinstance(answer["report"], str) or not answer["report"].strip()):
        raise ValueError("CI response did not match the watcher request")
    return grounded_answer(facts, answer)


def grounded_answer(facts, answer):
    verdict = answer["classification"]
    reason = textwrap.shorten(jenkins.excerpt(answer["report"]), 240, placeholder="...")
    if "log_excerpt" in facts and verdict in ("regression", "infrastructure"):
        citation = answer.get("evidence_line")
        if (not isinstance(citation, str) or citation not in facts["log_excerpt"] or
                len(citation.strip()) < 6 or re.fullmatch(
                    r"(?:##\[error\])?(?:(?:error|failure|failed)[:. !]*|.*\bexit (?:code|status)\s*[:=]?\s*\d+[. !]*)",
                    citation, re.I)):
            return "uncertain", "The worker could not cite a diagnostic from the failed step."
        # Keep its exact support alongside the synopsis, also on a cache hit.
        reason += " — " + citation
    return verdict, reason.replace(" | ", " │ ")


def failed_step(job):
    return next((step for step in job.get("steps", []) if step["conclusion"] in BAD), {})


def related(repo, pr, peers, workflow_id, name, signature):
    """Compare the base tip first, then recent failures on this repo/base at distinct heads."""
    if not signature:
        return ""
    base = api("repos/%s/branches/%s" % (repo, quote(pr["base"], safe="")))["commit"]["sha"]
    by_sha = {p["sha"]: "another watched PR" for p in peers if p["repo"] == repo
              and p["base"] == pr["base"] and p["ci"] in ("FAILURE", "ERROR")}
    heads = [(base, "base tip")] + list(by_sha.items())[:3]
    root = "repos/%s/actions/workflows/%d/runs" % (repo, workflow_id)
    samples = {}
    for sha, origin in heads:
        if sha == pr["sha"]:
            continue
        for wr in api(root + "?head_sha=%s&status=failure&per_page=2" % sha)["workflow_runs"]:
            samples[wr["id"]] = origin
    # Include sibling PRs opened by other authors, with a verified common base.
    for wr in api(root + "?status=failure&event=pull_request&per_page=8")["workflow_runs"]:
        if (wr["head_sha"] != pr["sha"] and any((p.get("base") or {}).get("ref") == pr["base"]
                and p.get("number") != pr["number"] for p in wr.get("pull_requests", []))):
            samples.setdefault(wr["id"], "another PR")
    for rid, origin in list(samples.items())[:5]:
        for job in pages("repos/%s/actions/runs/%d/jobs?filter=latest" % (repo, rid), "jobs"):
            if job["name"] == name and job["conclusion"] in BAD:
                if log_evidence(repo, job["id"], step=failed_step(job))[1] == signature:
                    return "%s: %s" % (origin, job["html_url"])
    return ""


def recovered_before(repo, workflow_id, job_name, signature):
    # Compare a prior failed attempt with its successful retry on the same historic commit.
    runs = api("repos/%s/actions/workflows/%d/runs?status=success&per_page=8" %
               (repo, workflow_id))["workflow_runs"]
    for item in runs:
        attempt = item["run_attempt"]
        if attempt < 2:
            continue
        prefix = "repos/%s/actions/runs/%d/attempts/" % (repo, item["id"])
        for n, expected in ((attempt, {"success"}), (attempt - 1, BAD)):
            if not any(j["name"] == job_name and j["conclusion"] in expected
                       and (n == attempt or log_evidence(repo, j["id"], step=failed_step(j))[1] == signature)
                       for j in pages(prefix + "%d/jobs" % n, "jobs")):
                break
        else:
            return True
    return False


def active(db, key, token):
    return setting(db, "enabled") == "1" and db.execute(
        "SELECT 1 FROM watchlist WHERE pr=? AND token=?", (key, token)).fetchone() is not None


def transition(db, row, state):
    if state == row["state"]:
        return
    updated = db.execute("UPDATE retry_runs SET state=?,updated=? WHERE pr=? AND sha=? AND job=? AND state=?",
                         (state, int(time.time()), row["pr"], row["sha"], row["job"], row["state"]))
    if not updated.rowcount:
        return
    notice(db, row["pr"], "%s · retry %s on %s (Actions attempt %d)" %
           (row["name"], state, row["sha"][:8], row["attempt"] + 1))


def follow_retries(db, key, pr):
    pending = list(db.execute("SELECT * FROM retry_runs WHERE pr=? AND state IN ('requested','running')", (key,)))
    attempts = {}
    for row in pending:
        if not active(db, key, pr["token"]):
            return
        target = row["attempt"] + 1
        attempt = (row["run_id"], target)
        if attempt not in attempts:
            path = "repos/%s/actions/runs/%d" % (pr["repo"], row["run_id"])
            live = api(path)
            jobs = []
            if live["head_sha"] == row["sha"] and live["run_attempt"] >= target:
                jobs = list(pages(path + "/attempts/%d/jobs" % target, "jobs"))
            attempts[attempt] = live, jobs
        live, jobs = attempts[attempt]
        matches = [j for j in jobs if j["name"] == row["name"] and j.get("head_sha", row["sha"]) == row["sha"]]
        outcome = row["state"]
        if len(matches) == 1:
            job = matches[0]
            if job["status"] == "completed":
                conclusion = job.get("conclusion")
                outcome = ("passed" if conclusion == "success" else "failed" if conclusion in BAD
                           else conclusion or "unknown")
            elif job["status"] == "in_progress":
                outcome = "running"
        elif live["run_attempt"] >= target and live["status"] == "completed":
            outcome = "unknown"
        elif time.time() - row["updated"] > 86400 and live["run_attempt"] < target:
            outcome = "unknown"
        if outcome in ("requested", "running"):
            if row["sha"] != pr["sha"]:
                outcome = "superseded"
            elif pr["state"] != "OPEN":
                outcome = "closed"
        with lock("watcher-control.lock"):
            if active(db, key, pr["token"]):
                transition(db, row, outcome)


def retry(db, key, pr, job, wr, identity, signature):
    progress(db, key, pr, "Checking retry eligibility against the current job and commit")
    repo = pr["repo"]
    if not active(db, key, pr["token"]):
        return "watch stopped"
    prefix = "repos/%s/" % repo
    current = api(prefix + "pulls/%d" % pr["number"])
    if (current["state"] != "open" or current["head"]["sha"] != pr["sha"]
            or current["user"]["login"].lower() != setting(db, "login").lower()):
        return "PR closed, changed head, or not authored by the signed-in user"
    live = api(prefix + "actions/runs/%d" % wr["id"])
    if live.get("event") not in ("push", "pull_request", "pull_request_target"):
        return "workflow trigger requires manual retry"
    links = live.get("pull_requests") or []
    if links and not any(ref.get("number") == pr["number"] for ref in links):
        return "workflow belongs to a different PR"
    if (live["head_sha"] != pr["sha"] or live["run_attempt"] != job["run_attempt"]
            or live["status"] != "completed" or live["conclusion"] not in BAD):
        return "workflow changed or already running"
    with lock("watcher-control.lock"):
        if not active(db, key, pr["token"]):
            return "watch stopped"
        cap = int(setting(db, "limit", "1"))
        previous = list(db.execute("SELECT signature FROM retries WHERE pr=? AND sha=? AND check_key=?",
                                   (key, pr["sha"], identity)))
        if any(row[0] == signature for row in previous):
            return "repeated failure signature; stopped"
        if len(previous) >= cap:
            return "retry limit reached"
        # Reserve durably before the POST. An ambiguous network response must not cause a second POST.
        db.execute("BEGIN IMMEDIATE")
        try:
            claim = db.execute("INSERT OR IGNORE INTO retries VALUES (?,?,?,?,?)",
                               (key, pr["sha"], identity, signature, str(job["id"])))
            if not claim.rowcount:
                db.rollback()
                return "retry already reserved"
            db.execute("INSERT INTO retry_runs VALUES (?,?,?,?,?,?,?,?)",
                       (key, pr["sha"], str(job["id"]), wr["id"], job["run_attempt"], job["name"],
                        "unconfirmed", int(time.time())))
            db.commit()
        except BaseException:
            db.rollback()
            raise
        try:
            run(["gh", "api", "--method", "POST", prefix + "actions/jobs/%d/rerun" % job["id"]])
        except (OSError, RuntimeError, subprocess.TimeoutExpired) as e:
            return "retry unconfirmed; verify Actions (%s)" % str(e)[:150]
        row = db.execute("SELECT * FROM retry_runs WHERE pr=? AND sha=? AND job=?",
                         (key, pr["sha"], str(job["id"]))).fetchone()
        transition(db, row, "requested")
        kick("watcher-ci")
        return "requested job rerun %d/%d" % (len(previous) + 1, cap)


def progress(db, key, pr, phase):
    db.execute("INSERT OR REPLACE INTO investigation VALUES (?,?,?,?,?)",
               (key, pr["sha"], pr["token"], phase, time.time()))


def has_table(db, name):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def recent_workers(db, key=None):
    if not has_table(db, "worker_runs"):
        return []
    where, params = (" WHERE pr=?", (key,)) if key else ("", ())
    where = (where + " AND " if where else " WHERE ") + "started >= ?"
    rows = db.execute("SELECT * FROM worker_runs" + where + " ORDER BY started DESC LIMIT 80",
                      (*params, time.time() - 30 * 86400))
    runs = []
    for row in rows:
        item = dict(row)
        item["evidence"] = json.loads(item["evidence"])
        if item["state"] in ("starting", "running") and time.time() - item["started"] > 100:
            item["state"] = "interrupted"
            item["reply"] = "Worker exceeded its 90-second response window without saving a result."
        runs.append(item)
    return runs


def assess(db, key, pr, facts, budget, job="CI check"):
    cache_facts = {k: v for k, v in facts.items() if k != "group_size"}
    backend = setting(db, "backend", "codex")
    fact_key = hashlib.sha256(json.dumps([PROTOCOL, MODELS[backend], cache_facts], sort_keys=True).encode()).hexdigest()
    cached = db.execute("SELECT verdict,reason FROM assessments WHERE evidence=?", (fact_key,)).fetchone()
    if cached:
        verdict, reason = cached
    else:
        if budget[0] <= 0 or not active(db, key, pr["token"]):
            return None
        budget[0] -= 1
        request_id = os.urandom(8).hex()
        db.execute("INSERT INTO worker_runs(id,pr,sha,job,backend,model,started,state,evidence) "
                   "VALUES(?,?,?,?,?,?,?,'starting',?)", (request_id, key, pr["sha"], clean(job)[:180],
                   backend, MODELS[backend], time.time(), json.dumps(facts, sort_keys=True)))
        db.execute("DELETE FROM worker_runs WHERE started < ?", (time.time() - 30 * 86400,))
        try:
            answer = analyze(facts, db, key, pr["token"], backend, request_id)
        except Exception as exc:
            # Preserve the outcome without storing provider stderr, logs, or credentials.
            error = "Worker timed out after 90 seconds." if isinstance(exc, subprocess.TimeoutExpired) else (
                "Worker returned an invalid response." if isinstance(exc, ValueError) else "Worker failed to complete the request.")
            db.execute("UPDATE worker_runs SET finished=?,state='error',reply=? WHERE id=?", (time.time(), error, request_id))
            raise
        db.execute("UPDATE worker_runs SET finished=?,state=?,verdict=?,reply=? WHERE id=?", (time.time(),
                   "completed" if answer else "cancelled", answer[0] if answer else "",
                   jenkins.excerpt(answer[1]) if answer else "PR monitoring stopped before dispatch.", request_id))
        if answer is None:
            return None
        verdict, reason = answer
        db.execute("INSERT OR REPLACE INTO assessments VALUES (?,?,?)", (fact_key, verdict, reason))
    return verdict, reason


def job_report(db, key, pr, peers, check, budget, signals=None, details=None, group_size=1):
    repo = pr["repo"]
    jid = check["id"]
    wait_key = "actions-log-wait/" + str(jid)
    fetch_attempt, next_fetch = map(int, setting(db, wait_key, "0 0").split())
    if time.time() < next_fetch:
        return None
    job = api("repos/%s/actions/jobs/%d" % (repo, jid))
    wr = api("repos/%s/actions/runs/%d" % (repo, job["run_id"]))
    if (job.get("head_sha") != pr["sha"] or wr["head_sha"] != pr["sha"]
            or job["conclusion"] not in BAD or wr["run_attempt"] != job["run_attempt"]):
        return "stale job; skipped"
    out = check.get("output") or {}
    hints = [v for v in (out.get("title"), out.get("summary")) if v]
    if signals is None and out.get("annotations_count"):
        hints.extend(a.get("message") or "" for a in api(
            "repos/%s/check-runs/%d/annotations?per_page=30" % (repo, jid))
                     if a.get("annotation_level") == "failure")
    failed = failed_step(job)
    if signals is None or len(signals) == 3:
        # Even a recognized check annotation can be just a wrapper. Get one
        # representative job's real log unless the matrix archive supplied it.
        signals = log_evidence(repo, jid, hints, failed)
    labels, signature, excerpt, context = signals
    if context is None and not signature and fetch_attempt < 2:
        delay = (30, 120)[fetch_attempt]
        put(db, wait_key, "%d %d" % (fetch_attempt + 1, time.time() + delay))
        progress(db, key, pr, "Waiting %d seconds to fetch the GitHub job log again" % delay)
        return None
    if wr["status"] != "completed" and not signature and not context:
        progress(db, key, pr, "Waiting for the workflow to finish and publish diagnostics")
        return None
    if fetch_attempt:
        db.execute("DELETE FROM settings WHERE key=?", (wait_key,))
    step = failed.get("name", "")
    progress(db, key, pr, "Comparing this failure with other commits and previous retries")
    shared = related(repo, pr, peers, wr["workflow_id"], job["name"], signature)
    flaky = bool(signature) and not shared and recovered_before(repo, wr["workflow_id"], job["name"], signature)
    # A wrapping make error also appears after a failed fetch or a lost runner.
    # Preserve specific compiler/test errors when distinguishing infrastructure.
    specific = set(labels) - {"build command failed"}
    facts = {"diagnostics": sorted(specific or labels), "same_diagnostic_on_independent_commit": bool(shared),
             "same_diagnostic_previously_passed_on_retry_without_code_changes": flaky,
             "conclusion": job["conclusion"]}
    if signature:
        facts["diagnostic_signature"] = signature
    if context:
        facts["log_excerpt"] = context
    elif context is None:
        facts["log_access"] = "GitHub did not return the job log"
    if group_size > 1:
        facts["group_size"] = group_size
    answer = assess(db, key, pr, facts, budget, job["name"])
    if answer is None:
        return None
    verdict, reason = answer
    if shared:
        verdict, reason = "upstream", "Same job and diagnostic on " + shared
    elif verdict == "regression" and not (context or CODE.intersection(specific)):
        verdict, reason = "uncertain", "The available diagnostic does not establish a code regression."
    elif verdict == "upstream" or (verdict == "flake" and not flaky):
        verdict, reason = "uncertain", "No matching failure on an independent head or successful retry verifies this cause."
    action = ""
    infra = verdict == "infrastructure" and INFRA.intersection(labels) and not CODE.intersection(specific)
    eligible = bool(not shared and signature and (infra or (verdict == "flake" and flaky)))
    if eligible:
        if wr["status"] != "completed":
            progress(db, key, pr, "Waiting for the workflow to finish before requesting a retry")
            return None
        action = retry(db, key, pr, job, wr, str(wr["workflow_id"]) + "/" + job["name"], signature)
    elif verdict == "regression":
        action = "Fix needed · a retry is not recommended"
    elif verdict == "upstream":
        action = "Upstream issue · retest after the shared failure clears"
    elif verdict == "infrastructure" and context and not CODE.intersection(specific):
        action = "Retest recommended · automatic retry requires a verified infrastructure signal"
    elif verdict in ("flake", "infrastructure"):
        action = "retry held: insufficient evidence for a safe rerun"
    elif verdict == "uncertain" and context is None:
        action = "No retest recommendation · GitHub job log unavailable"
    if context and verdict == "regression" and not signature:
        signature = hashlib.sha256(reason.encode()).hexdigest()
    if details is not None:
        validated = bool(signature and (shared or infra or (verdict == "flake" and flaky) or
                          (verdict == "regression" and (context or CODE.intersection(specific)))))
        details.update(signature=signature, excerpt=excerpt, reason=reason, verdict=verdict, retryable=eligible,
                       action=action)
        if validated:
            details["confirmed"] = (signature, verdict, reason + (" · " + excerpt[:160] if excerpt else ""))
    return " | ".join(x for x in (verdict, reason, step, excerpt, action, job.get("html_url")) if x)


JENKINS_RETEST = "Manual Jenkins retest: Jenkins retest this please"


def jenkins_log(url):
    url, _ = jenkins.resource(jenkins.canonical_build(url), "console")
    result = subprocess.run(["curl", "--disable", "--request", "GET", "--globoff", "--max-redirs", "0", "--silent", "--proto", "=https", "--max-time", "8",
        "--max-filesize", "196608", "--range", "-196608", "--write-out", "\n%{http_code}",
        "--", url], capture_output=True, timeout=12)
    body, _, code = result.stdout.rpartition(b"\n")
    if code in (b"401", b"403"):
        return [], "Jenkins log requires sign-in (HTTP %s)" % code.decode()
    if result.returncode or code not in (b"200", b"206") or body.lstrip().startswith(b"<"):
        return [], "Jenkins console log unavailable"
    return body[-196608:].decode(errors="replace").splitlines(), "Jenkins console log checked"


def jenkins_session(db):
    started = float(setting(db, "jenkins_login_started", "0"))
    if time.time() - started < 615:
        return "connecting"
    return setting(db, "jenkins_access", "signin")


def start_jenkins_login(db):
    if jenkins.BROWSER.is_file() and not jenkins.credential_file().is_file() and not jenkins.READER.is_file():
        raise RuntimeError("Install the Mac read-only Jenkins helper with watcher/macos/build-reader.sh.")
    if not jenkins.BROWSER.is_file() or jenkins.credential_file().is_file():
        finish_jenkins_login(db)
        if jenkins_session(db) != "connected":
            raise ValueError("Set your Jenkins login and API token in ~/.config/sapphire/jenkins.netrc (mode 600), then reconnect.")
        return "Jenkins connected."
    with lock("jenkins-connect.lock"):
        if jenkins_session(db) == "connecting":
            return "The wolfSSL Jenkins sign-in window is already open."
        put(db, "jenkins_login_started", time.time())
        try:
            subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "jenkins-login"],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True)
        except OSError:
            put(db, "jenkins_login_started", 0)
            raise
    return "Sign in to wolfSSL Jenkins in the Sapphire window. Choose Remember me if offered."


def finish_jenkins_login(db):
    with lock("jenkins-window.lock", False):
        try:
            result = jenkins.browser("connect")["state"]
            if result == "connected":
                # Verify the background reader can reopen this profile after the window closes.
                result = jenkins.browser("probe").get("state", "unavailable")
            if result == "connected":
                put(db, "jenkins_generation", os.urandom(12).hex())
                put(db, "jenkins_access", "connected")
            elif result != "cancelled":
                put(db, "jenkins_access", "signin" if result == "signin" else "unavailable")
        finally:
            put(db, "jenkins_login_started", 0)
    if result == "connected":
        kick()


def read_jenkins_build(db, url, generation):
    row = db.execute("SELECT checked,payload FROM jenkins_reads WHERE build=? AND generation=?",
                     (url,generation)).fetchone()
    if row:
        cached = json.loads(row["payload"])
        if cached["state"] == "ok" or time.time() - row["checked"] < 600:
            return cached
    result = jenkins.collect(url, diagnostics)
    db.execute("INSERT OR REPLACE INTO jenkins_reads VALUES (?,?,?,?)",
               (url,generation,time.time(),json.dumps(result)))
    if result["state"] == "signin" and setting(db, "jenkins_generation") == generation:
        put(db, "jenkins_access", "signin")
    return result


def observed_jenkins_recovery(db, key, pr):
    for check in pr.get("external_statuses", []):
        new_build = jenkins.canonical_build(check.get("targetUrl") or "").rstrip("/")
        if check.get("state", "").upper() != "SUCCESS" or not jenkins.eligible(pr["repo"], new_build):
            continue
        for row in db.execute("SELECT job,build FROM jenkins_diagnoses WHERE pr=? AND sha=? AND name=? "
                              "AND signature!='' AND recovered=0", (key,pr["sha"],check["context"])):
            previous = row["build"].rstrip("/").rsplit("/",1)
            current = new_build.rsplit("/",1)
            if previous[0] == current[0] and int(current[1]) > int(previous[1]):
                db.execute("UPDATE jenkins_diagnoses SET recovered=1 WHERE pr=? AND sha=? AND job=?",
                           (key, pr["sha"], row["job"]))


def external_failure(db, key, pr, peers, identity, name, url, hints, budget):
    row = db.execute("SELECT report FROM triage WHERE pr=? AND sha=? AND job=?",
                     (key, pr["sha"], identity)).fetchone()
    previous = row[0] if row else None
    build = jenkins.canonical_build(url)
    if build: url = build
    eligible = jenkins.eligible(pr["repo"], url) and jenkins.eligible(key.split("#")[0], url)
    generation = setting(db, "jenkins_generation") if eligible and setting(db, "jenkins_access") == "connected" else ""
    signed = None
    reading = db.execute("SELECT * FROM jenkins_diagnoses WHERE pr=? AND sha=? AND job=?",
                         (key,pr["sha"],identity)).fetchone() if generation else None
    if previous and not previous.startswith((name + ": external CI failed;", name + ": external check:")):
        if not generation or (reading and reading["state"] == "ok" and reading["build"] == url):
            return
        if (reading and reading["generation"] == generation and
                (reading["state"] != "unavailable" or time.time() - reading["checked"] < 600)):
            return
    if min(budget) <= 0 or not active(db, key, pr["token"]):
        return
    is_jenkins = bool(build)
    if generation:
        progress(db, key, pr, "Reading the failed Jenkins build")
        signed = read_jenkins_build(db, url.rstrip("/") + "/", generation)
    if signed and signed["state"] == "ok":
        lines = [record[0] for record in signed["evidence"]]
        source = "Signed-in Jenkins · " + (", ".join(signed["sources"]) or "no diagnostic output available")
    elif is_jenkins:
        lines, source = jenkins_log(url)
    else:
        lines, source = [], "GitHub provider summary checked"
    labels, sig, excerpt = diagnostics(lines, hints)
    recovered = False
    if signed and sig:
        family = url.rstrip("/").rsplit("/",1)[0]
        matches = db.execute("SELECT pr,build FROM jenkins_diagnoses WHERE signature=? AND name=? AND recovered=1",
                             (sig,name))
        recovered = any(r["pr"].split("#")[0] == pr["repo"].lower() and
                        r["build"].rstrip("/").rsplit("/",1)[0] == family for r in matches)
    states = Counter()
    shared = False
    heads = {pr["sha"]}
    for peer in peers:
        if peer["sha"] in heads or peer["repo"] != pr["repo"] or peer["base"] != pr["base"]:
            continue
        heads.add(peer["sha"])
        if signed and sig and peer.get("number"):
            sibling = peer["repo"].lower() + "#" + str(peer["number"])
            shared |= bool(db.execute("SELECT 1 FROM jenkins_diagnoses WHERE pr=? AND sha=? AND name=? AND signature=?",
                                      (sibling,peer["sha"],name,sig)).fetchone())
        for status in peer.get("external_statuses", []):
            if status["context"] != name:
                continue
            state = status["state"].lower()
            states[state] += 1
            if state in ("failure", "error") and sig:
                shared |= diagnostics([], [status.get("description") or ""])[1] == sig
            break
    comparison = ", ".join("%d %s" % (n, st) for st, n in sorted(states.items()))
    facts = dict(provider="Jenkins" if is_jenkins else "external CI", evidence_source=source,
                 diagnostics=sorted(labels), same_diagnostic_on_independent_commit=shared, conclusion="failure")
    if signed:
        facts.update(evidence_source="authenticated Jenkins build " + signed["state"],
                     previously_passed_on_retry=recovered, diagnostic_signature=sig)
    answer = assess(db, key, pr, facts, budget, name)
    if answer is None:
        return
    verdict, reason = answer
    if not labels and verdict != "uncertain":
        verdict, reason = "uncertain", "The provider reported failure without a diagnostic identifying its cause."
    elif shared:
        verdict, reason = "upstream", "The same check and diagnostic failed on another watched commit."
    elif verdict == "upstream" or (verdict == "flake" and not recovered):
        verdict, reason = "uncertain", "The evidence does not establish an upstream failure or a flake."
    if signed and verdict == "regression" and not (CODE - {"build command failed"}).intersection(labels):
        verdict, reason = "uncertain", "The available diagnostic does not identify a code regression."
    if signed and verdict == "infrastructure" and (not INFRA.intersection(labels) or (CODE - {"build command failed"}).intersection(labels)):
        verdict, reason = "uncertain", "The evidence does not isolate an infrastructure failure."
    observation = clean(name) + " · " + (excerpt if labels else source)
    if comparison:
        observation += " · Other watched heads: " + comparison
    decision = JENKINS_RETEST if is_jenkins else "Manual retest at the CI provider"
    details = []
    if signed and signed["state"] == "ok":
        details = ["%s — %s" % (origin,line) for line,origin in signed["evidence"][:4]]
        if sig and excerpt:
            origin = next((origin for line,origin in signed["evidence"] if line == excerpt), None)
            if origin: observation += " · " + origin
        if verdict == "regression":
            step = next((tip for label, tip in (
                ("compiler error", "correct the compiler diagnostic at the reported source location"),
                ("linker error", "check the symbol and link inputs named in the error"),
                ("assertion failure", "check the assertion and the values passed by the failing test"),
                ("test failure", "inspect the named test and its first failing condition")
            ) if label in labels), "inspect the first failing source or test")
            decision = "Fix needed · " + step
        elif verdict in ("infrastructure", "flake"):
            decision = JENKINS_RETEST + " (recommended)"
        elif verdict == "upstream":
            decision = "Upstream issue · retest after the shared failure clears"
        else:
            decision = "Manual investigation · Jenkins evidence is inconclusive"
    fields = (verdict, reason, "Provider evidence: " + observation, *details, decision, url)
    report = " | ".join(" ".join(clean(f).split()).replace(" | ", " / ") for f in fields if f)
    confirmed = None
    if sig and (shared or (verdict == "flake" and recovered) or (verdict == "regression" and (CODE - {"build command failed"}).intersection(labels)) or
                (verdict == "infrastructure" and INFRA.intersection(labels))):
        confirmed = (sig, verdict, reason + " · " + observation[:160])
    save_report(db, key, pr, identity, name, report, previous, confirmed)
    budget[1] -= 1
    if signed and active(db, key, pr["token"]):
        db.execute("INSERT INTO jenkins_diagnoses(pr,sha,job,build,generation,checked,state,name,signature) "
                   "VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(pr,sha,job) DO UPDATE SET generation=excluded.generation, "
                   "checked=excluded.checked,state=excluded.state,signature=excluded.signature,build=excluded.build",
                   (key,pr["sha"],identity,url,generation,time.time(),signed["state"],name,sig))


FAILED_RUNS_QUERY = """query($owner:String!, $repo:String!, $sha:GitObjectID!, $cursor:String) {
  repository(owner:$owner,name:$repo){object(oid:$sha){... on Commit { checkSuites(first:100,after:$cursor){
    pageInfo{hasNextPage endCursor} nodes{app{slug} checkRuns(first:100,filterBy:{checkType:LATEST,
      conclusions:[FAILURE,TIMED_OUT,STALE,ACTION_REQUIRED,STARTUP_FAILURE]}){pageInfo{hasNextPage}
      nodes{id name permalink detailsUrl conclusion title summary}}}}}}}}"""


def filtered_runs(pr):
    owner, repo = pr["repo"].split("/")
    args = ["gh","api","graphql","-f","query=" + FAILED_RUNS_QUERY,"-f","owner=" + owner,
            "-f","repo=" + repo,"-f","sha=" + pr["sha"]]
    cursor, jobs = [], {}
    while True:
        data = json.loads(run(args + cursor))["data"]["repository"]["object"]["checkSuites"]
        for suite in data["nodes"]:
            checks = suite["checkRuns"]
            if checks["pageInfo"]["hasNextPage"]:
                return None  # Large single-suite matrix: use the paginated REST fallback.
            for check in checks["nodes"]:
                url = check.get("detailsUrl") or check["permalink"]
                match = re.search(r"/(?:job|runs)/(\d+)(?:[/?#]|$)", check["permalink"].rstrip("/"))
                action_id = re.search(r"/actions/runs/\d+/job/(\d+)(?:[/?#]|$)", url)
                identity = action_id or match
                if not identity:
                    return None
                jid = identity[1]
                jobs[jid] = dict(id=jid, name=check["name"], node=check["id"],
                    provider=(suite.get("app") or {}).get("slug") or "external", url=url, annotations=True,
                    hints=[str(check[k])[:2048] for k in ("title","summary") if check.get(k)],
                    conclusion=check["conclusion"].lower())
        info = data["pageInfo"]
        if not info["hasNextPage"]:
            return list(jobs.values()) if len(jobs) == pr["failed_runs"] else None
        if len(jobs) == pr["failed_runs"]:
            return list(jobs.values())
        cursor = ["-f", "cursor=" + info["endCursor"]]


def failed_jobs(db, key, pr):
    prefix = "repos/%s/commits/%s/" % (pr["repo"], pr["sha"])
    jobs = filtered_runs(pr) if pr.get("failed_runs") else None
    if jobs is None:
        jobs = []
        checks = pages(prefix + "check-runs?filter=latest", "check_runs") if pr.get("failed_runs") != 0 else ()
    else:
        checks = ()
    for check in checks:
        if check["conclusion"] not in BAD:
            continue
        output = check.get("output") or {}
        jobs.append(dict(id=str(check["id"]), name=check["name"], node=check.get("node_id"),
            provider=(check.get("app") or {}).get("slug") or "external",
            url=check.get("details_url") or check.get("html_url") or "",
            hints=[str(output[k])[:2048] for k in ("title","summary") if output.get(k)],
            annotations=output.get("annotations_count") or 0, conclusion=check["conclusion"]))
    if pr.get("failed_checks") is None or pr.get("failed_runs") != pr["failed_checks"]:
        seen = set()
        for status in pages(prefix + "statuses"):
            name = status["context"]
            if name not in seen and status["state"] in ("failure", "error"):
                jobs.append(dict(id="status/%d" % status["id"], name=name, provider="status",
                                 hints=[status.get("description") or ""], url=status.get("target_url") or ""))
            seen.add(name)
    return sorted(jobs, key=lambda j: j["id"])


def inventory_for_head(db, key, pr):
    """Publish every failed job together before loading logs or starting an AI worker."""
    try:
        with lock("watcher-jobs-" + key.replace("/", "_") + ".lock", False):
            if not active(db, key, pr["token"]):
                return None, False
            old = db.execute("SELECT * FROM failure_inventory WHERE pr=? AND sha=? AND token=?",
                             (key, pr["sha"], pr["token"])).fetchone()
            previous = json.loads(old["jobs"]) if old else []
            age = time.time() - old["sampled"] if old else float("inf")
            ttl = 20 if pr.get("pending_checks") else 90
            if old and (age < 4 or (len(previous) == pr.get("failed_checks") and age < ttl)):
                return previous, False
            started = time.time()
            jobs = failed_jobs(db, key, pr)
            with lock("watcher-control.lock"):
                current = db.execute("SELECT sha,ci FROM prs WHERE pr=?", (key,)).fetchone()
                if not active(db, key, pr["token"]) or (current and
                        (current["sha"] != pr["sha"] or current["ci"] not in ("FAILURE","ERROR"))):
                    return None, False
                db.execute("INSERT OR REPLACE INTO failure_inventory VALUES (?,?,?,?,?)",
                           (key, pr["sha"], pr["token"], started, json.dumps(jobs)))
            return jobs, jobs != previous
    except BlockingIOError:
        return None, False


def sample_failures(db, observed, wake):
    # The summary is already committed for every PR in the batch.
    kicked = wake
    if kicked:
        kick()
    for key, pr in observed:
        if pr["ci"] in ("FAILURE", "ERROR") and pr["state"] == "OPEN":
            jobs, changed = inventory_for_head(db, key, pr)
            wake = wake or changed
            if jobs and not wake:
                known = {r[0] for r in db.execute("SELECT job FROM triage WHERE pr=? AND sha=?", (key, pr["sha"]))}
                if any(j["id"] not in known for j in jobs) and time.time() >= float(setting(db, "next-wake/" + key, "0")):
                    wake = True
            if wake:
                put(db, "next-wake/" + key, int(time.time()) + 15)
    if wake and not kicked:
        kick()


def run_id(job):
    match = re.search(r"/actions/runs/(\d+)(?:/|$)", job["url"])
    return int(match[1]) if match else None


def archive_evidence(repo, sha, rid, jobs):
    """One bounded attempt archive for a failed matrix. Read only unambiguous failed-job logs."""
    wr = api("repos/%s/actions/runs/%d" % (repo, rid))
    if wr.get("head_sha") != sha or wr.get("status") != "completed":
        return {}
    endpoint = "repos/%s/actions/runs/%d/attempts/%d/logs" % (repo, rid, wr["run_attempt"])
    def limit_file():
        resource.setrlimit(resource.RLIMIT_FSIZE, (48 * 1024**2, 48 * 1024**2))
    with tempfile.TemporaryFile() as fh:
        try:
            proc = subprocess.run(["gh", "api", endpoint], stdout=fh, stderr=subprocess.DEVNULL,
                                  timeout=18, preexec_fn=limit_file)
            if proc.returncode:
                return {}
            with zipfile.ZipFile(fh) as archive:
                return archive_diagnostics(archive, jobs)
        except (OSError, RuntimeError, ValueError, zipfile.BadZipFile, subprocess.TimeoutExpired):
            return {}


def archive_diagnostics(archive, jobs):
    # Combined logs use "<ordinal>_<job name>.txt". Do not match ambiguous job names.
    names = Counter(j["name"] for j in jobs)
    members = {}
    for entry in archive.infolist():
        match = re.fullmatch(r"(?:\d+_)?([^/]+)\.txt", entry.filename)
        if match and names[match[1]] == 1:
            members.setdefault(match[1], []).append(entry)
    evidence = {}
    remaining = 32 * 1024**2
    for j in jobs:
        options = members.get(j["name"], [])
        if len(options) != 1 or options[0].file_size > min(remaining, 4 * 1024**2):
            continue
        remaining -= options[0].file_size
        with archive.open(options[0]) as log:
            log.seek(max(0, options[0].file_size - 65536))
            signals = actions_evidence(log.read(65536).decode(errors="replace").splitlines())
        if signals[1] or signals[3]:
            evidence[j["id"]] = signals
    return evidence


def failure_groups(pr, jobs):
    evidence = {}
    missing = {}
    for j in jobs:
        signals = diagnostics([], [line for hint in j["hints"] for line in hint.splitlines()])
        if signals[1]:
            evidence[j["id"]] = signals
        else:
            missing.setdefault(run_id(j), []).append(j)
    for rid, members in missing.items():
        if rid and len(members) >= 3:
            evidence.update(archive_evidence(pr["repo"], pr["sha"], rid, members))
    groups = {}
    for j in jobs:
        signals = evidence.get(j["id"])
        # An unverified workflow bucket is sampled. Its siblings never inherit a verified verdict.
        if signals and signals[1]:
            group = ("diagnostic", signals[1], tuple(sorted(signals[0])), j["conclusion"])
        elif signals:
            # Identical excerpt from two failed jobs needs one AI read even
            # when the harness has no known diagnostic pattern.
            group = ("output", tuple(signals[3]), j["conclusion"])
        else:
            group = ("workflow", run_id(j) or j["id"], j["conclusion"])
        groups.setdefault(group, []).append(j)
    return groups.values(), evidence


def diagnose_actions(db, key, pr, peers, jobs, budget):
    saved = {r[0] for r in db.execute("SELECT job FROM triage WHERE pr=? AND sha=?", (key, pr["sha"]))}
    unresolved = [j for j in jobs if j["id"] not in saved]
    if not unresolved or min(budget) <= 0:
        return
    progress(db, key, pr, "Reading workflow logs and grouping related failures")
    groups, evidence = failure_groups(pr, unresolved)
    for members in groups:
        if min(budget) <= 0 or not active(db, key, pr["token"]):
            return
        first = members[0]
        exact = first["id"] in evidence
        # For an unverified matrix compare the first, middle and last failing jobs.
        samples = members[:1] if exact else [members[i] for i in sorted({0, len(members)//2, len(members)-1})]
        results = []
        for j in samples:
            details = {}
            if not active(db, key, pr["token"]):
                return
            report = job_report(db, key, pr, peers, dict(id=int(j["id"]), output=dict(
                title="\n".join(j["hints"]), annotations_count=j["annotations"])), budget,
                signals=evidence.get(j["id"]), details=details, group_size=len(members))
            if report is None:
                continue
            save_report(db, key, pr, j["id"], j["name"], report, confirmed=details.get("confirmed"))
            results.append((j, report, details))
        if not results:
            continue
        budget[1] -= 1
        if exact:
            j, report, details = results[0]
            grouped_signature = evidence[first["id"]][1]
            if grouped_signature and details.get("signature") != grouped_signature:
                continue
            if len(members) > 1:
                notice(db, key, "%s · %d jobs share a diagnostic · %s" % (
                    pr["sha"][:8], len(members), details.get("excerpt", "")[:200]))
            if details.get("verdict") in ("regression", "upstream", "uncertain", "infrastructure") and not details.get("retryable"):
                records = []
                for other in members[1:]:
                    fields = (details["verdict"], details["reason"], evidence[other["id"]][2],
                              details.get("action", ""), other["url"])
                    records.append((other["id"], other["name"], " | ".join(filter(None, fields)), None,
                                    details.get("confirmed"), False))
                if records:
                    save_reports(db, key, pr, records)
            # Transient cases retain per-job retry authorization. The next pass checks
            # the remaining jobs against their own workflow, attempt and retry ledger.
        elif len(samples) < len(members) and len(results) == len(samples):
            sampled = {j["id"] for j in samples}
            signatures = {d.get("signature") for _, _, d in results}
            if len(signatures) == 1 and None not in signatures and "" not in signatures:
                reason = "%d/%d sampled jobs share a diagnostic; other jobs lack matching evidence." % (
                    len(samples), len(members))
                excerpt = results[0][2].get("excerpt", "")
            else:
                reason, excerpt = "Sampled workflow logs do not establish one shared cause.", ""
            records = [(other["id"], other["name"], " | ".join(filter(None,
                        ("uncertain", reason, excerpt, other["url"]))), None, None, False)
                       for other in members if other["id"] not in sampled]
            save_reports(db, key, pr, records)


def check_failures(db, key, pr, peers, budget):
    progress(db, key, pr, "Reading failing checks and gathering CI evidence")
    jobs, _ = inventory_for_head(db, key, pr)
    if not jobs:
        return
    actions = []
    for job in jobs:
        if job["provider"] == "github-actions":
            actions.append(job)
        else:
            external_failure(db, key, pr, peers, job["id"], job["name"], job["url"], job["hints"], budget)
    diagnose_actions(db, key, pr, peers, actions, budget)
    notify_digest(db, key, pr, jobs)


def desktop_notifications():
    return sys.platform == "darwin" or (shutil.which("notify-send") and
        (os.getenv("DISPLAY") or os.getenv("WAYLAND_DISPLAY")))


def mac_ping(title, synopsis):
    if sys.platform != "darwin":
        subprocess.run(["notify-send", "--", title, synopsis], check=True, timeout=5)
        return
    script = ('on run argv\n'
              'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"\n'
              'end run')
    subprocess.run(["/usr/bin/osascript", "-e", script, title, synopsis], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)


def notify_digest(db, key, pr, jobs):
    if not desktop_notifications() or pr.get("pending_checks") != 0 or len(jobs) != pr.get("failed_checks"):
        return
    ids = {j["id"] for j in jobs}
    args = (key, pr["sha"])
    reports = {}
    for job, report in db.execute("SELECT job,report FROM triage WHERE pr=? AND sha=?", args):
        verdict = re.search(r": (regression|upstream|infrastructure|flake|uncertain) \| ", report)
        if verdict:
            reports[job] = verdict[1]
    if not ids.issubset(reports):
        return
    if db.execute("SELECT 1 FROM retry_runs WHERE pr=? AND sha=? AND state IN ('requested','running','unconfirmed')", args).fetchone():
        return
    completed = {r[0] for r in db.execute("SELECT job FROM retry_runs WHERE pr=? AND sha=? AND state='passed'", args)}
    sent = {r[0] for r in db.execute("SELECT cause FROM sent_digests WHERE pr=? AND sha=?", args)}
    groups = {}
    for job, sig, verdict, synopsis in db.execute(
            "SELECT job,cause,verdict,synopsis FROM confirmed_causes WHERE pr=? AND sha=? ORDER BY job", args):
        cause = verdict + "/" + sig
        if job in ids - completed and cause not in sent:
            label = {"regression":"Code regression", "upstream":"Upstream failure", "flake":"Confirmed flake",
                     "infrastructure":"Infrastructure failure"}[verdict]
            groups.setdefault(cause, [label, synopsis, 0])[2] += 1
    if not groups or not active(db, key, pr["token"]):
        return
    # A long investigation may finish after a push, a rerun or a change of account.
    login, latest = selected_pr(key)
    if (login.lower() != setting(db, "login").lower() or latest["state"] != "OPEN" or latest["sha"] != pr["sha"] or
            latest.get("pending_checks") != 0 or latest.get("failed_checks") != len(ids) or
            {j["id"] for j in failed_jobs(db, key, latest)} != ids):
        return
    title = "Sapphire · " + key + " · " + pr["sha"][:8]
    synopsis = " · ".join("%s (%d): %s" % (label, count, reason) for label, reason, count in groups.values())
    uncertain = sum(reports[j] == "uncertain" for j in ids)
    if uncertain:
        synopsis = "%d additional job(s) uncertain. " % uncertain + synopsis
    with lock("watcher-control.lock"):
        if not active(db, key, pr["token"]):
            return
        current = db.execute("SELECT sha,ci FROM prs WHERE pr=?", (key,)).fetchone()
        if not current or current["sha"] != pr["sha"] or current["ci"] not in ("FAILURE","ERROR"):
            return
        # The poll lock serializes dispatch. Reserve first so a crash cannot repeat an alert.
        db.execute("BEGIN IMMEDIATE")
        try:
            db.executemany("INSERT INTO sent_digests VALUES (?,?,?)", [(*args, cause) for cause in groups])
            db.commit()
        except BaseException:
            db.rollback()
            raise
        try:
            mac_ping(title, textwrap.shorten(" ".join(synopsis.split()), 380, placeholder="…"))
        except (OSError, subprocess.SubprocessError):
            notice(db, key, "Mac notification unconfirmed · " + synopsis)
        else:
            notice(db, key, "CI diagnosis · " + synopsis)


def save_reports(db, key, pr, records):
    with lock("watcher-control.lock"):
        if not active(db, key, pr["token"]):
            return
        db.execute("BEGIN IMMEDIATE")
        try:
            for identity, name, report, previous, confirmed, announce in records:
                text = name + ": " + report
                changed = db.execute("INSERT INTO triage VALUES (?,?,?,?) ON CONFLICT(pr,sha,job) "
                    "DO UPDATE SET report=excluded.report WHERE triage.report=?",
                    (key, pr["sha"], identity, text, previous)).rowcount
                if changed and confirmed:
                    db.execute("INSERT OR REPLACE INTO confirmed_causes VALUES (?,?,?,?,?,?)",
                               (key, pr["sha"], identity, *confirmed))
                elif changed and previous:
                    db.execute("DELETE FROM confirmed_causes WHERE pr=? AND sha=? AND job=?",
                               (key, pr["sha"], identity))
                if changed and announce:
                    notice(db, key, text)
            db.commit()
        except BaseException:
            db.rollback()
            raise


def save_report(db, key, pr, identity, name, report, previous=None, confirmed=None, announce=True):
    save_reports(db, key, pr, [(identity, name, report, previous, confirmed, announce)])


def publish_checks(db, key, pr, observed_at):
    """Inside the control lock and a transaction. A slower request cannot overwrite newer CI."""
    row = db.execute("SELECT w.checked,p.sha,p.ci,p.open,h.failed,h.pending FROM watchlist w "
                     "LEFT JOIN prs p ON w.pr=p.pr LEFT JOIN head_checks h ON h.pr=p.pr AND h.sha=p.sha "
                     "WHERE w.pr=? AND w.token=?", (key, pr["token"])).fetchone()
    if not row or (row["checked"] or 0) > observed_at:
        return False
    failed = pr["ci"] in ("FAILURE", "ERROR")
    changed = not row["open"] or row["sha"] != pr["sha"] or row["ci"] != pr["ci"]
    db.execute("INSERT INTO head_checks VALUES (?,?,?,?,?) ON CONFLICT(pr,sha) DO UPDATE SET "
               "failed=excluded.failed,pending=excluded.pending,"
               "last_failure=COALESCE(excluded.last_failure,head_checks.last_failure)",
               (key, pr["sha"], pr.get("failed_checks"), pr.get("pending_checks"),
                int(observed_at) if failed else None))
    if not failed:
        db.execute("DELETE FROM failure_inventory WHERE pr=?", (key,))
    if pr["state"] == "OPEN" and changed:
        notice(db, key, "CI %s on %s" % (pr["ci"].lower(), pr["sha"][:8]))
    if pr["state"] == "CLOSED" and (row["open"] or row["checked"] is None):
        notice(db, key, "PR " + pr["state"].lower())
    db.execute("INSERT INTO prs VALUES (?,?,?,'',?) ON CONFLICT(pr) DO UPDATE SET "
               "sha=excluded.sha,ci=excluded.ci,open=excluded.open", (key, pr["sha"], pr["ci"], pr["state"] == "OPEN"))
    db.execute("UPDATE watchlist SET title=?,state=?,checked=? WHERE pr=? AND token=?",
               (pr["title"], pr["state"], observed_at, key, pr["token"]))
    return failed and (changed or row["failed"] != pr.get("failed_checks") or
                       (row["pending"] != 0 and pr.get("pending_checks") == 0))


def sample_batch(db, selected, include_closed=False):
    fields = []
    for i, (key, _) in enumerate(selected):
        repo, number = parse_pr(key)
        owner, name = repo.split("/")
        fields.append('r%d:repository(owner:%s,name:%s){pullRequest(number:%d){state title headRefOid %s}}'
                      % (i, json.dumps(owner), json.dumps(name), number, CHECK_FIELDS))
    started = time.time()
    query = "{viewer{login} rateLimit{remaining cost resetAt} " + " ".join(fields) + "}"
    data = json.loads(run(["gh", "api", "graphql", "-f", "query=" + query]))["data"]
    wake = False
    observed = []
    with lock("watcher-control.lock"):
        if setting(db, "enabled") != "1":
            return False, []
        eligible = [(i, key, token) for i, (key, token) in enumerate(selected) if active(db, key, token)]
        if not eligible:
            return False, []
        if data["viewer"]["login"].lower() != setting(db, "login").lower():
            put(db, "enabled", 0)
            put(db, "error", "GitHub account changed; watchlist paused.")
            return False, []
        db.execute("BEGIN IMMEDIATE")
        try:
            rate = data.get("rateLimit")
            if rate:
                reset = datetime.datetime.fromisoformat(rate["resetAt"].replace("Z", "+00:00")).timestamp()
                batches = (db.execute("SELECT COUNT(*) FROM watchlist").fetchone()[0] + 19) // 20
                # Spend at most a fifth of remaining GraphQL points at this pace.
                interval = max(5, min(3600, int((reset-started) * max(1, rate["cost"]) * batches * 5 /
                                                max(1, rate["remaining"])) + 1))
                if setting(db, "fast_interval", "5") != str(interval):
                    put(db, "fast_interval", interval)
            for i, key, token in eligible:
                remote = (data.get("r%d" % i) or {}).get("pullRequest")
                if not remote or (remote["state"] not in ("OPEN", "MERGED") and not include_closed):
                    continue
                snapshot = dict(check_snapshot(remote, started), token=token, repo=parse_pr(key)[0])
                observed.append((key, snapshot))
                if remote["state"] == "OPEN":
                    wake = publish_checks(db, key, snapshot, started) or wake
            db.commit()
        except BaseException:
            db.rollback()
            raise
    for key, pr in observed:
        if pr["state"] == "OPEN":
            continue
        # Record any known retry result before the merge retires the watch.
        # A retry provider outage cannot undo an observed merge.
        try:
            follow_retries(db, key, pr)
        except (KeyError, ValueError, RuntimeError, subprocess.TimeoutExpired):
            if pr["state"] != "MERGED":
                raise
        with lock("watcher-control.lock"), db:
            db.execute("BEGIN IMMEDIATE")
            if active(db, key, pr["token"]):
                publish_checks(db, key, pr, started)
    return wake, observed


def sample(db):
    """Only sample CI counters here. Review fetching and diagnosis have their own schedule and lock."""
    if setting(db, "enabled") != "1" or time.time() < float(setting(db, "sample_resume", "0")):
        return
    try:
        with lock("watcher-sample.lock", False):
            selected = list(db.execute("SELECT pr,token FROM watchlist WHERE state IN ('OPEN','QUEUED') ORDER BY pr"))
            if not selected:
                return
            for i in range(0, len(selected), 20):
                if setting(db, "enabled") != "1":
                    return
                wake, observed = sample_batch(db, selected[i:i+20])
                sample_failures(db, observed, wake)
            if setting(db, "sample_error"):
                put(db, "sample_error", "")
                put(db, "sample_backoff", 0)
            return True
    except BlockingIOError:
        return
    except (ValueError, KeyError, RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
        delay = min(3600, max(40, int(setting(db, "sample_backoff", "0")) * 2))
        put(db, "sample_resume", int(time.time()) + delay)
        put(db, "sample_backoff", delay)
        put(db, "sample_error", "Fast CI check: " + str(exc)[:240])
        raise


def refresh_watchlist(db):
    """One user-requested check of every selected open PR, including settled CI."""
    try:
        with lock("watcher-refresh.lock", False):
            selected = list(db.execute("SELECT pr,token FROM watchlist WHERE state IN ('OPEN','QUEUED') ORDER BY pr"))
            if not selected:
                return "No open watched PRs to refresh."
            if setting(db, "enabled") != "1":
                return "Watcher paused. Press p to resume."
            delay = int(float(setting(db, "sample_resume", "0")) - time.time())
            if delay > 0:
                return "GitHub polling is backed off. Try again in %ds." % (delay + 1)
            count = 0
            for i in range(0, len(selected), 20):
                if setting(db, "enabled") != "1":
                    break
                wake, observed = sample_batch(db, selected[i:i+20], include_closed=True)
                sample_failures(db, observed, wake)
                for key, pr in observed:
                    if pr["state"] == "OPEN":
                        if not active(db, key, pr["token"]):
                            continue
                        follow_retries(db, key, pr)
                    count += 1
            if setting(db, "enabled") != "1" and db.execute("SELECT 1 FROM watchlist LIMIT 1").fetchone():
                return setting(db, "error") or "Watcher paused during refresh."
            return "Refreshed %d of %d watched PRs at %s." % (count, len(selected), time.strftime("%X"))
    except BlockingIOError:
        return "Another watchlist refresh is already running."


def sample_loop(db):
    while True:
        start = time.monotonic()
        if not sample(db):
            return
        time.sleep(max(1, int(setting(db, "fast_interval", "5")) - (time.monotonic() - start)))


def observe_pr(db, key, pr, login, publish=True):
    if not active(db, key, pr["token"]):
        return
    old = db.execute("SELECT * FROM prs WHERE pr=?", (key,)).fetchone()
    marker = old["marker"] if old else ""
    items = []
    review_error = ""
    if pr["state"] == "OPEN" and marker != pr["marker"]:
        try:
            items = list(review_items(pr["repo"], pr["number"], login))
        except (ValueError, RuntimeError, subprocess.TimeoutExpired) as exc:
            review_error = "Reviews: %s" % exc
    with lock("watcher-control.lock"):
        if not active(db, key, pr["token"]):
            return
        db.execute("BEGIN IMMEDIATE")
        try:
            updates = review_sync(db, key, items, not marker)
            observed_jenkins_recovery(db, key, pr)
            if publish:
                publish_checks(db, key, pr, pr.get("observed_at", time.time()))
            db.execute("UPDATE prs SET marker=? WHERE pr=?", (marker if review_error else pr["marker"], key))
            db.execute("UPDATE watchlist SET error=? WHERE pr=? AND token=?", (review_error, key, pr["token"]))
            db.commit()
        except BaseException:
            db.rollback()
            raise
        for update in updates:
            notice(db, key, update)


def tick(db):
    if setting(db, "enabled") != "1":
        return
    try:
        with lock("watcher-poll.lock", False):
            if time.time() < float(setting(db, "resume", "0")):
                return
            selected = list(db.execute("SELECT w.pr,w.token FROM watchlist w LEFT JOIN prs p ON p.pr=w.pr "
                "WHERE w.state IN ('OPEN','QUEUED') ORDER BY CASE WHEN p.ci IN ('FAILURE','ERROR') THEN 0 ELSE 1 END,w.pr"))
            if not selected:
                return
            errors, prs, reviews = [], {}, []
            sampler_started = False
            for key, token in selected:
                if not active(db, key, token):
                    continue
                try:
                    login, pr = selected_pr(key)
                    with lock("watcher-control.lock"):
                        if not active(db, key, token):
                            continue
                        if setting(db, "login").lower() != login.lower():
                            put(db, "enabled", 0)
                            put(db, "error", "GitHub account changed; watchlist paused.")
                            return
                    pr["token"] = token
                    if not active(db, key, token):
                        continue
                    retry_error = ""
                    try:
                        follow_retries(db, key, pr)
                    except (KeyError, ValueError, RuntimeError, subprocess.TimeoutExpired) as exc:
                        retry_error = "Retry status: " + str(exc)[:240]
                    with lock("watcher-control.lock"):
                        db.execute("BEGIN IMMEDIATE")
                        try:
                            publish_checks(db, key, pr, pr.get("observed_at", time.time()))
                            db.commit()
                        except BaseException:
                            db.rollback()
                            raise
                    reviews.append((key, pr, login, retry_error))
                    if not sampler_started and pr["state"] == "OPEN" and active(db, key, token):
                        kick("watcher-ci")
                        sampler_started = True
                    if retry_error:
                        errors.append(key + " " + retry_error)
                        db.execute("UPDATE watchlist SET error=? WHERE pr=? AND token=?", (retry_error, key, token))
                    if pr["state"] == "OPEN":
                        prs[key] = pr
                except (ValueError, KeyError, RuntimeError, subprocess.TimeoutExpired) as exc:
                    errors.append("%s: %s" % (key, exc))
                    db.execute("UPDATE watchlist SET error=? WHERE pr=? AND token=?", (str(exc)[:300], key, token))
            bad = sorted(k for k, v in prs.items() if v["ci"] in ("FAILURE", "ERROR"))
            start = int(setting(db, "start", "0")) % max(1, len(bad))
            budget = [3, 6]
            for index in range(len(bad)):
                key = bad[(index + start) % len(bad)]
                if not active(db, key, prs[key]["token"]):
                    continue
                defer_key = "defer/%s/%s" % (key, prs[key]["sha"])
                if float(setting(db, defer_key, "0")) > time.time():
                    detail = setting(db, defer_key + "/error", "CI diagnosis delayed after a poll error")
                    db.execute("UPDATE watchlist SET error=? WHERE pr=? AND token=?",
                               (detail, key, prs[key]["token"]))
                    continue
                try:
                    check_failures(db, key, prs[key], prs.values(), budget)
                    db.execute("UPDATE investigation SET phase=?,updated=? WHERE pr=? AND sha=? AND phase NOT LIKE 'Waiting%'",
                               ("Waiting for the next check of unresolved jobs", time.time(), key, prs[key]["sha"]))
                except (KeyError, ValueError, RuntimeError, subprocess.TimeoutExpired) as exc:
                    errors.append("%s CI: %s" % (key, exc))
                    db.execute("UPDATE watchlist SET error=? WHERE pr=? AND token=?",
                               ("CI: " + str(exc)[:300], key, prs[key]["token"]))
                    put(db, defer_key + "/error", "CI: " + str(exc)[:300])
                    put(db, defer_key, int(time.time()) + 45)
                if min(budget) <= 0:
                    put(db, "start", start + index + 1)
                    break
            for key, pr, login, retry_error in reviews:
                if not active(db, key, pr["token"]):
                    continue
                old_error = db.execute("SELECT error FROM watchlist WHERE pr=?", (key,)).fetchone()
                observe_pr(db, key, pr, login, publish=False)
                if retry_error or (old_error and old_error[0].startswith("CI: ") and any(e.startswith(key+" CI:") for e in errors)):
                    db.execute("UPDATE watchlist SET error=? WHERE pr=? AND token=?",
                               (retry_error or old_error[0], key, pr["token"]))
            if errors and len(errors) == len(selected) and not prs:
                raise RuntimeError(" / ".join(errors[:3]))
            put(db, "last_poll", int(time.time()))
            put(db, "error", " / ".join(errors[:3]))
            put(db, "backoff", 0)
    except BlockingIOError:
        return


def poll(db):
    try:
        tick(db)
    except (ValueError, KeyError, RuntimeError, subprocess.TimeoutExpired) as e:
        delay = min(3600, max(240, int(setting(db, "backoff", "0")) * 2))
        put(db, "resume", int(time.time()) + delay)
        put(db, "backoff", delay)
        put(db, "error", str(e)[:400])
        raise


def legacy_scheduler():
    return (sys.platform == "darwin" and not os.getenv("PR_WATCHER_STATE") and
            (Path.home() / "Library/LaunchAgents/local.claude-pr-router.watcher.plist").is_file())


def start_daemon():
    try:
        with lock("sapphire-daemon.lock", False):
            subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "serve"],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True)
    except BlockingIOError:
        pass


def kick(service="watcher"):
    if legacy_scheduler():
        subprocess.run(["launchctl", "kickstart", "gui/%d/local.claude-pr-router.%s" % (os.getuid(), service)],
                       stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        return
    (STATE / ("wake-tick" if service == "watcher" else "wake-sample")).touch()
    start_daemon()


def serve(db):
    try:
        with lock("sapphire-daemon.lock", False):
            next_tick = next_sample = 0
            worker = None
            while setting(db, "enabled") == "1" and db.execute("SELECT 1 FROM watchlist LIMIT 1").fetchone():
                now = time.time()
                tick_wake, sample_wake = STATE / "wake-tick", STATE / "wake-sample"
                if (worker is None or worker.poll() is not None) and (now >= next_tick or tick_wake.exists()):
                    tick_wake.unlink(missing_ok=True)
                    worker = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "tick"])
                    next_tick = now + 120
                if now >= next_sample or sample_wake.exists():
                    sample_wake.unlink(missing_ok=True)
                    try:
                        sample(db)
                    except (OSError, RuntimeError, ValueError, KeyError, subprocess.TimeoutExpired):
                        pass  # sample() records the error and its backoff
                    next_sample = max(time.time() + int(setting(db, "fast_interval", "5")),
                                      float(setting(db, "sample_resume", "0")))
                time.sleep(max(1, min(5, next_sample - time.time())))
    except BlockingIOError:
        return


def bind_account(db, existing):
    login = api("user")["login"]
    if existing and setting(db, "login", login).lower() != login.lower():
        raise ValueError("Watchlist belongs to a different GitHub login. Switch accounts or remove its selections first.")
    return login


def configure(db, command, value=None, show_summary=True):
    wake = False
    key = None
    if command in ("watch", "unwatch"):
        repo, num = parse_pr(value)
        key = "%s#%d" % (repo.lower(), num)
    with lock("watcher-control.lock"):
        count = db.execute("SELECT count(*) FROM watchlist").fetchone()[0]
        login = bind_account(db, count) if (command == "on" and count or command == "watch" and not count) else None
        db.execute("BEGIN IMMEDIATE")
        try:
            if command == "limit":
                if value not in (0, 1, 2):
                    raise ValueError("Retry limit is 0, 1, or 2.")
                put(db, "limit", value)
            elif command == "watch":
                cursor = db.execute("SELECT COALESCE(MAX(id),0) FROM notices").fetchone()[0]
                added = db.execute("INSERT OR IGNORE INTO watchlist(pr,token,cursor) VALUES (?,?,?)",
                                   (key, os.urandom(8).hex(), cursor)).rowcount
                if added:
                    db.execute("UPDATE prs SET open=0,marker='' WHERE pr=?", (key,))
                    notice(db, key, "Added to watchlist")
                    if not count:
                        put(db, "enabled", 1)
                        put(db, "login", login)
                        put(db, "last_poll", 0)
                        put(db, "error", "")
                    wake = setting(db, "enabled") == "1"
            elif command == "unwatch":
                if db.execute("DELETE FROM watchlist WHERE pr=?", (key,)).rowcount:
                    db.execute("UPDATE retry_runs SET state='unwatched',updated=? WHERE pr=? AND state IN ('requested','running')",
                               (int(time.time()), key))
                    notice(db, key, "Removed from watchlist")
                    if count == 1:
                        put(db, "enabled", 0)
                        put(db, "error", "")
            elif command == "on":
                if not count:
                    raise ValueError("Watchlist is empty. Add a PR with watch owner/repo#number.")
                put(db, "login", login)
                put(db, "enabled", 1)
                put(db, "error", "")
                wake = True
            elif command == "off":
                put(db, "enabled", 0)
            if wake:
                put(db, "resume", 0)
                put(db, "sample_resume", 0)
            db.commit()
        except BaseException:
            db.rollback()
            raise
    if wake:
        kick()
        kick("watcher-ci")
    if show_summary:
        summary(db)


def grouped_findings(reports):
    """Condense already-saved reports for one PR head, including pre-upgrade records."""
    groups = {}
    for row in reports:
        report = row["report"]
        match = re.search(r": (regression|upstream|infrastructure|flake|uncertain) \| ", report)
        decision = ""
        if match:
            verdict = match[1]
            fields = report[match.end():].split(" | ")
            reason = fields[0]
            guards = ("retry held:", "retry limit reached", "repeated failure signature", "workflow changed",
                      "workflow belongs", "workflow trigger", "PR closed, changed head", "watch stopped", "Manual Jenkins retest:", "Manual retest at", "Fix needed ·", "Manual investigation ·", "Upstream issue ·", "Retest recommended ·", "No retest recommendation ·")
            decision = next((f for f in fields[1:] if f.startswith(guards)), "")
            # The worker's reason is followed by optional job step, diagnostic, action and URL.
            # Prefer the concrete diagnostic when several jobs failed on the same line.
            evidence = next((f for f in fields[1:] if f.startswith(("BUILD FAIL ", "FAIL ")) or any(re.search(pattern, f, re.I)
                             for _, pattern in PATTERNS)), "")
            provider = next((f for f in fields[1:] if f.startswith("Provider evidence: ")), "")
            if provider:
                evidence = provider[len("Provider evidence: "):]
        elif ": external check:" in report or ": external CI failed;" in report:
            verdict, reason, evidence = "manual", report.split(": external", 1)[0], ""
        else:
            continue
        # Matrix builds can report the same source location from a subdirectory.
        canonical = re.sub(r"^(?:\.\.?/)+(?=[^ :]+:\d+:)", "", evidence)
        key = (verdict, canonical or reason, decision)
        if key not in groups:
            groups[key] = dict(verdict=verdict, reason=reason, evidence=canonical, count=0)
            if decision:
                groups[key]["decision"] = decision
        groups[key]["count"] += 1
    order = ("regression", "upstream", "uncertain", "manual", "infrastructure", "flake")
    return sorted(groups.values(), key=lambda g: (order.index(g["verdict"]), -g["count"]))


def findings_for(db, key, sha):
    return grouped_findings(db.execute("SELECT report FROM triage WHERE pr=? AND sha=? ORDER BY rowid DESC",
                                       (key, sha)))


def previous_failure(db, key, sha, has_checks):
    # Existing installations have per-job reports from before head counts were collected.
    previous = None
    if has_checks:
        previous = db.execute("SELECT sha FROM head_checks WHERE pr=? AND sha<>? AND last_failure IS NOT NULL "
                              "ORDER BY last_failure DESC,rowid DESC LIMIT 1", (key, sha)).fetchone()
    if not previous:
        previous = db.execute("SELECT sha FROM triage WHERE pr=? AND sha<>? ORDER BY rowid DESC LIMIT 1",
                              (key, sha)).fetchone()
    if previous:
        return {"sha": previous[0], "findings": findings_for(db, key, previous[0])}


def activity_findings(db, events):
    # Legacy notices stored the exact job report, but not its SHA. Attribute a
    # notice only when that report belongs to a single commit of the same PR.
    by_pr = {}
    for event in events:
        if " | " in event["message"]:
            by_pr.setdefault(event["pr"], {}).setdefault(event["message"], []).append(event)
    for pr, messages in by_pr.items():
        marks = ",".join("?" for _ in messages)
        query = ("SELECT report, MIN(sha) AS sha FROM triage WHERE pr=? AND report IN (" + marks +
                 ") GROUP BY report HAVING MIN(sha)=MAX(sha)")
        for row in db.execute(query, (pr, *messages)):
            findings = grouped_findings([row])
            for event in messages[row["report"]]:
                event["sha"] = row["sha"]
                if findings and findings[0]["evidence"]:
                    event["finding"] = findings[0]


def app_status(db):
    # Read-only clients can open the legacy DB before the first upgraded LaunchAgent tick.
    ready = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='watchlist'").fetchone()
    prs, runs, events, totals = [], [], [], {}
    if ready:
        totals = dict(db.execute("SELECT state,COUNT(*) FROM retry_runs GROUP BY state"))
        prs = [dict(r) for r in db.execute(
            "SELECT w.pr,w.title,w.state,w.checked,w.error,CASE WHEN w.state='QUEUED' THEN '' ELSE COALESCE(p.sha,'') END AS sha,"
            "CASE WHEN w.state='QUEUED' THEN 'QUEUED' ELSE COALESCE(p.ci,'UNKNOWN') END AS ci FROM watchlist w "
            "LEFT JOIN prs p ON p.pr=w.pr WHERE w.state!='MERGED' ORDER BY w.pr")]
        has_checks = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='head_checks'").fetchone()
        has_jobs = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='failure_inventory'").fetchone()
        for pr in prs:
            key, sha = pr["pr"], pr["sha"]
            pr["findings"] = findings_for(db, key, sha)
            if not sha:
                continue
            if pr["ci"] in ("FAILURE", "ERROR"):
                inv = db.execute("SELECT i.jobs FROM failure_inventory i JOIN watchlist w ON w.pr=i.pr AND w.token=i.token "
                                 "WHERE i.pr=? AND i.sha=?", (key, sha)).fetchone() if has_jobs else None
                if inv:
                    live = json.loads(inv["jobs"])
                    pr["failing_jobs"] = [dict(id=j["id"], name=j["name"], url=j.get("url", "")) for j in live]
                    ids = {j["id"] for j in live}
                    pr["findings"] = grouped_findings(r for r in db.execute(
                        "SELECT job,report FROM triage WHERE pr=? AND sha=? ORDER BY rowid DESC", (key, sha)) if r["job"] in ids)
                observed = json.loads(setting(db, "failed_check/" + key, "null"))
                if not inv and observed and observed[0] == sha:
                    pr["observed_failure"] = observed[1]
            if has_checks:
                counts = db.execute("SELECT failed AS failed_checks,pending AS pending_checks FROM head_checks "
                                    "WHERE pr=? AND sha=?", (key, sha)).fetchone()
                if counts:
                    pr.update(dict(counts))
            pr["previous_failure"] = previous_failure(db, key, sha, has_checks)
        runs = [dict(r) for r in db.execute(
            "SELECT r.* FROM retry_runs r JOIN watchlist w ON w.pr=r.pr ORDER BY r.updated DESC,r.rowid DESC")]
        events = [dict(r) for r in db.execute(
            "SELECT n.* FROM notices n LEFT JOIN watchlist w ON w.pr=n.pr "
            "WHERE n.id>w.cursor OR (w.pr IS NULL AND n.message LIKE 'Watch finished · %') "
            "ORDER BY n.id DESC LIMIT 100")]
        activity_findings(db, events)
    workers = recent_workers(db)
    if prs and has_table(db, "investigation"):
        stages = {r["pr"]: r for r in db.execute(
            "SELECT i.* FROM investigation i JOIN watchlist w ON i.pr=w.pr AND i.token=w.token")}
        for pr in prs:
            stage = stages.get(pr["pr"])
            if stage and stage["sha"] == pr["sha"]:
                pr["progress"] = {"phase": stage["phase"], "updated": stage["updated"]}
            pr["retry_after"] = max(float(setting(db, "resume", "0")),
                                    float(setting(db, "defer/%s/%s" % (pr["pr"], pr["sha"]), "0")))
    return {"worker_runs": workers, "jenkins_connection": jenkins_session(db), "protocol": PROTOCOL, "backend": setting(db, "backend", "codex"), "model": MODELS[setting(db, "backend", "codex")], "scope": "selected",
            "enabled": bool(prs) and setting(db, "enabled") == "1", "retry_limit": int(setting(db, "limit", "1")),
            "last_poll": int(setting(db, "last_poll", "0")) or None, "error": (setting(db, "error") or None) if prs else None,
            "sample_error": setting(db, "sample_error") if prs else "",
            "prs": prs, "retries": runs, "retry_totals": totals, "activity": events,
            "latest_cursor": db.execute("SELECT COALESCE(MAX(id),0) FROM notices").fetchone()[0]}


def summary(db):
    snapshot = app_status(db)
    print("%s PR watcher | %d selected | %s | retry limit %d" % (snapshot["backend"].title(), len(snapshot["prs"]),
          "watching" if snapshot["enabled"] else "paused" if snapshot["prs"] else "idle", snapshot["retry_limit"]))
    if snapshot["error"]:
        print("Watcher error: " + clean(snapshot["error"]))


def inbox(db, after, limit):
    if after is None:
        rows = list(reversed(list(db.execute("SELECT id,ts,pr,message FROM notices ORDER BY id DESC LIMIT ?",
                                             (limit,)))))
        more = False
    else:
        rows = list(db.execute("SELECT id,ts,pr,message FROM notices WHERE id>? ORDER BY id LIMIT ?",
                               (after, limit + 1)))
        more = len(rows) > limit
        rows = rows[:limit]
    return {"protocol": PROTOCOL, "events": [dict(row) for row in rows], "has_more": more,
            "next_cursor": rows[-1]["id"] if rows else (after or 0)}


def reports_for_head(db, key):
    return list(db.execute("SELECT t.report FROM triage t JOIN prs p ON t.pr=p.pr AND t.sha=p.sha "
                           "WHERE p.pr=? ORDER BY t.rowid", (key,)))


def ci_context(db, key, selected_sha=None):
    """Format the selected commit from one local SQLite snapshot, without polling CI."""
    repo, number = key.split("#")
    url = "https://github.com/%s/pull/%s" % (repo, number)
    head = db.execute("SELECT sha,ci FROM prs WHERE pr=?", (key,)).fetchone()
    watched = db.execute("SELECT title,state,token,checked FROM watchlist WHERE pr=?", (key,)).fetchone() if has_table(db, "watchlist") else None
    if watched and watched["state"] == "QUEUED":
        head = None
    lines = [key + (" · " + watched["title"] if watched and watched["title"] else ""), url]
    sha = selected_sha or (head and head["sha"])
    if not sha:
        return clean("\n".join(lines + ["No CI snapshot saved yet."]))
    current = head and head["sha"] == sha
    state = head["ci"] if current else "historical snapshot"
    counts = db.execute("SELECT failed,pending FROM head_checks WHERE pr=? AND sha=?", (key, sha)).fetchone() if has_table(db, "head_checks") else None
    status = ["CI " + state]
    if counts:
        status.extend("%d %s" % (counts[k], k) for k in ("failed", "pending") if counts[k] is not None)
    if current and watched and watched["checked"]:
        checked = datetime.datetime.fromtimestamp(watched["checked"], datetime.timezone.utc)
        status.append("checked " + checked.strftime("%Y-%m-%d %H:%M UTC"))
    lines.extend(["Commit " + sha, " · ".join(status), url + "/checks"])
    if current and state in ("FAILURE", "ERROR"):
        lines.append("Identify the cause of the CI failure and fix any regression in this PR.")

    inventory = None
    if current and state in ("FAILURE", "ERROR") and watched and has_table(db, "failure_inventory"):
        inventory = db.execute("SELECT jobs FROM failure_inventory WHERE pr=? AND sha=? AND token=?",
                               (key, sha, watched["token"])).fetchone()
    reports = dict(db.execute("SELECT job,report FROM triage WHERE pr=? AND sha=? ORDER BY rowid", (key, sha)))
    if inventory:
        # Group identical matrix diagnostics while retaining each job's name and link.
        groups = {}
        for job in json.loads(inventory["jobs"]):
            name, link = job["name"], job.get("url") or ""
            report = reports.get(job["id"], "").removeprefix(name + ": ")
            if link:
                report = report.removesuffix(" | " + link)
            if not report:
                hints = [jenkins.excerpt(line) for hint in job.get("hints", []) for line in hint.splitlines()[:3] if line.strip()]
                report = "\n".join(["Diagnosis pending.", *hints])
            groups.setdefault(report, []).append(name + (" · " + link if link else ""))
        for report, jobs in groups.items():
            lines.extend(["", *("- " + job for job in jobs), report])
        if not groups:
            lines.append("Failing job details have not been saved yet.")
    elif reports:
        lines.extend(["", "Saved failure evidence for this commit", *reports.values()])
    elif current and state in ("FAILURE", "ERROR"):
        lines.append("Failure observed. Diagnosis pending.")
    if has_table(db, "retry_runs"):
        retries = list(db.execute("SELECT name,state,run_id,attempt FROM retry_runs WHERE pr=? AND sha=? ORDER BY updated", (key, sha)))
        lines.extend(["", "Watcher retries for this commit: %d" % len(retries)])
        for retry in retries:
            lines.append("- %s · %s · https://github.com/%s/actions/runs/%d/attempts/%d" %
                         (retry["name"], retry["state"], repo, retry["run_id"], retry["attempt"] + 1))
    return clean("\n".join(lines))


def status(db):
    summary(db)
    snapshot = app_status(db)
    for row in snapshot["prs"]:
        print("  %-38s %-10s %s %s" % (row["pr"], row["sha"][:10], row["state"], row["ci"]))
    for row in snapshot["activity"][:15]:
        stamp = datetime.datetime.fromtimestamp(row["ts"]).strftime("%m-%d %H:%M")
        print("  %s  %s  %s" % (stamp, row["pr"], clean(row["message"])))


def menu(db):
    if not sys.stdin.isatty():
        return status(db)
    while True:
        status(db)
        print("\n[w] Watch PR   [u] Unwatch PR   [t] Pause/resume list   [l] Retry limit   [c] Copy feedback   [q] Quit")
        choice = input("> ").strip().lower()
        if choice in ("q", ""):
            return
        if choice in ("t", " "):
            configure(db, "off" if setting(db, "enabled") == "1" else "on")
        elif choice in ("w", "u"):
            pr = input("PR URL or owner/repo#number: ").strip()
            if pr:
                configure(db, "watch" if choice == "w" else "unwatch", pr)
        elif choice == "l":
            value = input("Retries per check and head [0-2]: ").strip()
            if value in ("0", "1", "2"):
                configure(db, "limit", int(value))
        elif choice == "c":
            keys = [row["pr"] for row in app_status(db)["prs"]]
            for i, key in enumerate(keys, 1):
                print("%2d  %s" % (i, key))
            pr = input("List index, PR URL, or owner/repo#number: ").strip()
            if pr:
                if pr.isdigit() and 1 <= int(pr) <= len(keys):
                    pr = keys[int(pr)-1]
                author = input("Reviewer login, copilot, fenrir, or Enter for all: ").strip()
                feedback(pr, True, author or None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command")
    backend = sub.add_parser("backend", help="show or select the AI used for future CI diagnoses")
    backend.add_argument("name", nargs="?", choices=tuple(MODELS))
    sub.add_parser("serve", help="monitor selected PRs until paused or finished")
    for name in ("menu", "on", "off", "summary", "tick", "sample", "sample-loop", "refresh", "jenkins-connect", "jenkins-login"):
        sub.add_parser(name)
    for name in ("watch", "unwatch"):
        sub.add_parser(name).add_argument("pr")
    sessions = sub.add_parser("sessions", help="inspect recent CI worker requests and replies")
    sessions.add_argument("pr", nargs="?", help="limit to owner/repo#123")
    sessions.add_argument("--json", action="store_true")
    status_parser = sub.add_parser("status")
    status_parser.add_argument("--json", action="store_true")
    inbox_parser = sub.add_parser("inbox", help="read saved watcher events as JSON")
    inbox_parser.add_argument("--after", type=int, help="continue after a previous event ID (default: latest page)")
    inbox_parser.add_argument("--limit", type=int, default=25)
    report = sub.add_parser("report", help="saved findings for the last observed PR head")
    report.add_argument("pr")
    report.add_argument("--copy", action="store_true")
    report.add_argument("--sha", help="select a saved commit from the activity or worker history")
    limit = sub.add_parser("limit")
    limit.add_argument("value", choices=(0, 1, 2), type=int)
    fb = sub.add_parser("feedback")
    fb.add_argument("pr")
    fb.add_argument("--copy", action="store_true")
    fb.add_argument("--author", help="GitHub login, copilot, or fenrir")
    fb.add_argument("--latest", action="store_true", help="latest review and its inline comments")
    opt = parser.parse_args()
    if opt.command == "feedback":
        return feedback(opt.pr, opt.copy, opt.author, opt.latest)
    readonly = opt.command in ("report", "status", "summary", "inbox", "sessions") or (opt.command == "backend" and not opt.name)
    with contextlib.closing(db_open(readonly=readonly)) as db:
        if opt.command == "sessions":
            key = "%s#%d" % parse_pr(opt.pr.lower()) if opt.pr else None
            runs = recent_workers(db, key)
            if opt.json:
                return print(json.dumps(runs))
            for w in runs:
                print("%s  %s  %s  %s  %s  %s" % (w["id"], w["pr"], w["sha"][:8], w["backend"], w["state"], w["job"]))
                print("Evidence:", json.dumps(w["evidence"], ensure_ascii=True))
                if w["reply"]:
                    print(w["verdict"], w["reply"])
            if not runs:
                print("No recorded worker sessions yet.")
            return
        if opt.command == "serve":
            return serve(db)
        if opt.command == "backend":
            if opt.name:
                put(db, "backend", opt.name)
            return print(setting(db, "backend", "codex"))
        if opt.command == "status" and opt.json:
            snapshot = app_status(db)
            if snapshot["enabled"] and snapshot["prs"] and not legacy_scheduler():
                start_daemon()
            return print(json.dumps(snapshot))
        if opt.command == "inbox":
            if not 1 <= opt.limit <= 100 or (opt.after is not None and opt.after < 0):
                parser.error("inbox requires a nonnegative cursor and a limit of 1 to 100")
            return print(json.dumps(inbox(db, opt.after, opt.limit)))
        if opt.command == "jenkins-connect":
            return print(start_jenkins_login(db))
        if opt.command == "jenkins-login":
            return finish_jenkins_login(db)
        if opt.command == "refresh":
            return print(refresh_watchlist(db))
        if opt.command == "report":
            repo, num = parse_pr(opt.pr)
            key = "%s#%d" % (repo.lower(), num)
            if opt.copy:
                copy_text(ci_context(db, key, opt.sha))
                return print("Copied CI details for " + key)
            if opt.sha:
                return print(ci_context(db, key, opt.sha))
            rows = reports_for_head(db, key)
            for row in rows:
                print(clean(row[0]))
            if not rows:
                print("No saved findings for " + key)
            return
        if opt.command in ("watch", "unwatch"):
            return configure(db, opt.command, opt.pr)
        if opt.command in ("on", "off", "limit"):
            return configure(db, opt.command, getattr(opt, "value", None))
        return {"status": status, "summary": summary, "tick": poll, "sample": sample, "sample-loop": sample_loop, None: menu, "menu": menu}[opt.command](db)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (ValueError, KeyError, RuntimeError, OSError, subprocess.SubprocessError, sqlite3.Error) as exc:
        sys.exit("sapphire watcher: %s" % exc)
    except (KeyboardInterrupt, EOFError):
        sys.exit(0)
