"""Offline regression tests for watcher selection, retry authorization and outcomes."""
import importlib.machinery
import importlib.util
from pathlib import Path
import base64
import io
import zipfile
import tempfile
import unittest
from unittest.mock import ANY, patch

loader = importlib.machinery.SourceFileLoader("watcher", str(Path(__file__).resolve().parents[1] / "scripts/pr_watcher.py"))
watcher = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(watcher)
KEY = "wolfssl/demo#7"
REAL_SELECTED_PR = watcher.selected_pr
REAL_CHECK_FAILURES = watcher.check_failures


class WatchlistTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.use("STATE", Path(temp.name))
        self.use("kick")
        self.use("inventory", side_effect=AssertionError("background poll enumerated unselected PRs"))
        self.use("api", return_value={"login": "alice"})
        self.use("review_items", return_value=[])
        self.use("analyze", side_effect=AssertionError("unexpected Codex call"))
        self.db = watcher.db_open()
        self.addCleanup(self.db.close)
        self.pr = dict(repo="wolfssl/demo", number=7, sha="sha1", base="main", state="OPEN",
                       title="Repair CI", ci="FAILURE", marker="a")
        self.fetch = self.use("selected_pr", side_effect=lambda key: ("alice", self.pr.copy()))
        self.check = self.use("check_failures")

    def use(self, name, *args, **kwargs):
        p = patch.object(watcher, name, *args, **kwargs)
        obj = p.start()
        self.addCleanup(p.stop)
        return obj

    def configure(self, cmd, value=None):
        watcher.configure(self.db, cmd, value, show_summary=False)

    def select(self):
        self.configure("watch", KEY.upper())
        return self.db.execute("SELECT token FROM watchlist WHERE pr=?", (KEY,)).fetchone()[0]

    def status(self):
        return watcher.app_status(self.db)

    def test_copy_ci_context_scopes_jobs_diagnostics_and_retries_to_selection(self):
        token = self.select()
        watcher.publish_checks(self.db, KEY, dict(self.pr, token=token, failed_checks=3, pending_checks=1), 100)
        jobs = [dict(id=str(i), name="build %d" % i, url="https://ci.test/%d" % i) for i in range(3)]
        jobs[2]["hints"] = ["worker lost connection"]
        self.db.execute("INSERT INTO failure_inventory VALUES(?,?,?,?,?)", (KEY, "sha1", token, 100, watcher.json.dumps(jobs)))
        for j in jobs[:2]:
            report = j["name"] + ": regression | compiler error | lib.c:7: error: unknown type | " + j["url"]
            self.db.execute("INSERT INTO triage VALUES(?,?,?,?)", (KEY, "sha1", j["id"], report))
        self.db.execute("INSERT INTO triage VALUES(?,?,?,?)", (KEY, "sha1", "obsolete", "superseded job"))
        self.db.execute("INSERT INTO triage VALUES(?,?,?,?)", (KEY, "older", "old", "older build log"))
        self.db.execute("INSERT INTO retry_runs VALUES(?,?,?,?,?,?,?,?)", (KEY, "sha1", "2", 42, 1, "build 2", "running", 100))
        text = watcher.ci_context(self.db, KEY)
        for part in ("https://github.com/wolfssl/demo/pull/7", "Commit sha1", "3 failed", "1 pending",
                     "https://ci.test/0", "https://ci.test/1", "Diagnosis pending.", "worker lost connection",
                     "running", "/actions/runs/42/attempts/2"):
            self.assertIn(part, text)
        self.assertEqual(text.count("lib.c:7: error"), 1)
        self.assertNotIn("older build log", text)
        self.assertNotIn("superseded job", text)
        older = watcher.ci_context(self.db, KEY, "older")
        self.assertIn("older build log", older)
        self.assertNotIn("sha1", older)
        self.assertNotIn("lib.c:7", older)
        self.assertIn("No CI snapshot", watcher.ci_context(self.db, "owner/new#11"))

    def test_backend_persists_without_enabling_watches_and_separates_assessments(self):
        self.assertEqual(self.status()["backend"], "codex")
        watcher.put(self.db, "backend", "claude")
        self.assertEqual(self.status()["backend"], "claude")
        self.assertFalse(self.status()["enabled"])
        token = self.select()
        pr = dict(self.pr, token=token)
        facts = {"group_size": 4}
        watcher.analyze.side_effect = None
        watcher.analyze.return_value = ("uncertain", "No diagnostic.")
        watcher.assess(self.db, KEY, pr, facts, [1])
        watcher.analyze.assert_called_once_with(facts, self.db, KEY, token, "claude", ANY)
        watcher.put(self.db, "backend", "codex")
        watcher.assess(self.db, KEY, pr, facts, [1])
        watcher.analyze.assert_called_with(facts, self.db, KEY, token, "codex", ANY)
        watcher.assess(self.db, KEY, pr, facts, [0])
        self.assertEqual(watcher.analyze.call_count, 2)

    def test_worker_lifecycle_is_visible_from_another_connection(self):
        token = self.select()
        pr = dict(self.pr, token=token, sha="run-head")
        def worker(facts, db, key, token, backend, run_id):
            with watcher.contextlib.closing(watcher.db_open(readonly=True)) as reader:
                run = watcher.recent_workers(reader)[0]
                self.assertEqual((run["id"], run["state"], run["job"]), (run_id, "starting", "build"))
                self.assertEqual(run["evidence"], facts)
            return "uncertain", "No matching diagnostic."
        watcher.analyze.side_effect = worker
        watcher.assess(self.db, KEY, pr, {"group_size": 3}, [1], "build")
        run = watcher.recent_workers(self.db, KEY)[0]
        self.assertEqual((run["sha"], run["state"], run["verdict"]), ("run-head", "completed", "uncertain"))
        watcher.assess(self.db, KEY, pr, {"group_size": 3}, [1], "build")
        self.assertEqual(len(watcher.recent_workers(self.db)), 1)
        watcher.analyze.side_effect = RuntimeError("private provider error")
        with self.assertRaises(RuntimeError):
            watcher.assess(self.db, KEY, pr, {"diagnostics": ["compiler error"]}, [1], "compile")
        run = watcher.recent_workers(self.db)[0]
        self.assertEqual(run["state"], "error")
        self.assertNotIn("private", run["reply"])
        self.configure("unwatch", KEY)
        self.assertEqual(len(watcher.recent_workers(self.db)), 2)

    def test_jenkins_transport_permits_only_scoped_gets(self):
        j = watcher.jenkins
        build = "https://cloud.wolfssl-test.com/jenkins/job/CI/7/"
        path = watcher.STATE / "token"
        path.write_text("fixture")
        path.chmod(0o600)
        with patch.object(j, "credential_file", return_value=path), patch.object(j.subprocess, "run") as run:
            for scope, kind, name in [(build, "delete", None), (build, "build", None),
                      (build, "artifact", "../results.log"), (build, "artifact", "secret-test.log"),
                      (build, "artifact", "other.zip"), ("https://example.org/job/CI/7/", "console", None)]:
                with self.assertRaises(ValueError):
                    j.get(scope, kind, name)
            run.assert_not_called()
            run.return_value.returncode, run.return_value.stdout = 0, b"log\n200"
            self.assertEqual(j.get(build, "artifact", "junit/test.xml"), b"log")
            args = run.call_args.args[0]
            self.assertEqual(args[args.index("--request")+1], "GET")
            self.assertEqual(args[args.index("--max-redirs")+1], "0")
            self.assertEqual(args[-1], build + "artifact/junit/test.xml")
            run.return_value.stdout = b"redirect\n302"
            self.assertEqual(j.get(build, "console"), b"")

    def test_jenkins_skips_artifacts_when_the_test_report_identifies_a_failure(self):
        j = watcher.jenkins
        info = {"number": 7, "artifacts":[{"relativePath":"junit/test.xml"}]}
        tests = {"suites":[{"cases":[{"name":"case", "status":"FAILED","errorDetails":"assertion failed"}]}]}
        with patch.object(j, "token_json", side_effect=[{"authenticated":True,"name":"fixture"},info,tests]), patch.object(j, "get", return_value=b"") as get:
            build = "https://cloud.wolfssl-test.com/jenkins/job/CI/7/"
            result = j.token_reader("read", build, watcher.diagnostics)
            self.assertEqual(result["artifacts"], [])
            self.assertIn("assertion failed", result["failures"][0])
            get.assert_called_once_with(build, "console")

    def test_token_reader_accepts_only_verified_identity_and_canonical_builds(self):
        j = watcher.jenkins
        path = watcher.STATE / "jenkins.netrc"
        path.write_text("test")
        path.chmod(0o600)
        with patch.object(j, "credential_file", return_value=path), patch.object(j, "token_json") as read:
            read.return_value = {"authenticated": False, "name": "guest"}
            self.assertEqual(j.token_reader("probe")["state"], "signin")
            read.return_value = {"authenticated": True, "name": "demo"}
            self.assertEqual(j.token_reader("probe")["state"], "connected")
            self.assertEqual(j.token_reader("read", "https://example.org/job/demo/1/")["state"], "unavailable")
            self.assertTrue(all(c.args == ("", "identity") for c in read.call_args_list))
            path.chmod(0o644)
            read.reset_mock()
            self.assertEqual(j.token_reader("probe")["state"], "signin")
            read.assert_not_called()

    def test_activity_is_recorded_locally_without_desktop_banners(self):
        self.select()
        with patch.object(watcher.sys, "platform", "darwin"), patch.object(watcher.subprocess, "run") as run:
            watcher.notice(self.db, KEY, "CI green")
            run.assert_not_called()
        self.assertEqual(self.status()["activity"][0]["message"], "CI green")

    def test_summary_groups_shared_diagnostics_only_for_observed_head(self):
        self.select()
        watcher.tick(self.db)
        for i, name in enumerate(("package", "compat", "check: compiler")):
            self.db.execute("INSERT INTO triage VALUES (?,?,?,?)", (KEY, "sha1", str(i),
                name + ": regression | Compile failed | Build | tests/foo.c:12: error: shadowed variable | https://example.test/job"))
        self.db.execute("INSERT INTO triage VALUES (?,?,?,?)", (KEY, "older", "old", "lint: flake | Old reason"))
        self.assertEqual(self.status()["prs"][0]["findings"], [
            dict(verdict="regression", count=3, reason="Compile failed", evidence="tests/foo.c:12: error: shadowed variable")])

    def test_early_failure_with_pending_jobs_and_previous_head_history(self):
        rollup = {"state": "PENDING", "contexts": {
            "checkRunCountsByState": [{"state": "FAILURE", "count": 2}, {"state": "IN_PROGRESS", "count": 5}],
            "statusContextCountsByState": [{"state": "ERROR", "count": 1}]}}
        api_pr = dict(headRefOid="sha1", state="OPEN", title="CI", baseRefName="main", updatedAt="t",
                      reviews={}, comments={}, commits={"nodes": [{"commit": {"oid":"sha1", "statusCheckRollup":rollup}}]})
        # selected_pr normally runs gh. Invoke the original reader with a recorded response.
        with patch.object(watcher, "run", return_value=watcher.json.dumps({"data": {
                "viewer":{"login":"alice"}, "repository":{"pullRequest":api_pr}}})):
            login, observed = REAL_SELECTED_PR(KEY)
        self.assertEqual((observed["ci"], observed["failed_checks"], observed["pending_checks"]), ("FAILURE", 3, 5))
        self.select()
        self.pr.update(observed)
        watcher.tick(self.db)
        self.check.assert_called_once()
        self.pr.update(sha="sha2", ci="PENDING", failed_checks=0)
        watcher.tick(self.db)
        current = self.status()["prs"][0]
        self.assertEqual(current["previous_failure"], {"sha":"sha1", "findings":[]})
        self.assertEqual(current["findings"], [])
        self.assertEqual(current["pending_checks"], 5)

    def test_refresh_replaces_false_failure_with_pending_without_requesting_diagnosis(self):
        self.select()
        watcher.tick(self.db)  # Prior watcher stored the aggregate as a failure on sha1.
        watcher.kick.reset_mock()
        self.check.reset_mock()
        run_counts = [{"state": "IN_PROGRESS", "count": 32}, {"state": "CANCELLED", "count": 1},
                      {"state": "SUCCESS", "count": 419}, {"state": "SKIPPED", "count": 184}]
        rollup = {"state": "FAILURE", "contexts": {"checkRunCountsByState": run_counts,
                  "statusContextCountsByState": [{"state": "PENDING", "count": 1}]}}
        remote = dict(headRefOid="sha1", state="OPEN", title="CI",
                      commits={"nodes": [{"commit": {"oid": "sha1", "statusCheckRollup": rollup}}]})
        self.use("run", return_value=watcher.json.dumps({"data": {
            "viewer": {"login": "alice"}, "r0": {"pullRequest": remote}}}))
        self.assertIn("Refreshed 1 of 1", watcher.refresh_watchlist(self.db))
        current = self.status()["prs"][0]
        self.assertEqual((current["ci"], current["failed_checks"], current["pending_checks"]), ("PENDING", 0, 33))
        self.assertEqual(self.status()["activity"][0]["message"], "CI pending on sha1")
        watcher.kick.assert_not_called()
        self.pr.update(watcher.check_snapshot(remote, watcher.time.time()))
        watcher.tick(self.db)
        self.check.assert_not_called()
        watcher.analyze.assert_not_called()
        self.assertFalse(self.status()["retries"])

    def test_settled_check_counts_and_missing_details(self):
        for aggregate, states, expected in [
            ("FAILURE", ["CANCELLED", "SUCCESS"], "CANCELLED"),
            ("SUCCESS", ["CANCELLED", "SUCCESS"], "SUCCESS"),
            ("FAILURE", ["CANCELLED", "TIMED_OUT"], "FAILURE"),
            ("FAILURE", ["SUCCESS", "SKIPPED"], "SUCCESS"),
            ("SUCCESS", ["SKIPPED", "NEUTRAL"], "NEUTRAL"),
            ("SUCCESS", [], "NO CHECKS"),
        ]:
            with self.subTest(aggregate=aggregate, states=states):
                rollup = {"state": aggregate, "contexts": {"statusContextCountsByState": [],
                          "checkRunCountsByState": [{"state": s, "count": 1} for s in states]}}
                self.assertEqual(watcher.ci_summary(rollup), (expected, int("TIMED_OUT" in states), 0))
        self.assertEqual(watcher.ci_summary(None), ("NO CHECKS", 0, 0))
        self.assertEqual(watcher.ci_summary({"state": "ERROR"}), ("ERROR", None, None))
        self.assertEqual(watcher.ci_summary({"state": "FAILURE", "contexts": {
            "checkRunCountsByState": [], "statusContextCountsByState": [{"state": "UNKNOWN", "count": 1}]}}),
            ("FAILURE", None, None))

    def test_external_status_upgrades_to_one_agent_report_and_skips_actions_scan(self):
        self.pr.update(token=self.select(), failed_runs=0)
        name = "Visual Studio Build Test"
        url = "https://cloud.wolfssl-test.com/jenkins/job/PRB-windows-test-v2/17/"
        old = name + ": external CI failed; inspect provider: " + url
        self.db.execute("INSERT INTO triage VALUES (?,?,?,?)", (KEY, "sha1", "status/9", old))
        statuses = [{"id": 9, "context": name, "state": "failure", "target_url": url, "description": "Failed"},
                    {"id": 8, "context": name, "state": "failure"}]
        def pages(path):
            self.assertTrue(path.endswith("/sha1/statuses"), path)
            return statuses
        self.use("pages", side_effect=pages)
        fetch = self.use("jenkins_log", return_value=([], "Jenkins log requires sign-in (HTTP 403)"))
        self.use("retry", side_effect=AssertionError("external re-run attempted"))
        peer = dict(self.pr, sha="independent", external_statuses=[dict(context=name, state="SUCCESS")])
        peers = [self.pr, peer, peer, dict(peer, sha="unrelated", base="other")]
        watcher.analyze.side_effect = None
        watcher.analyze.return_value = ("uncertain", "Jenkins requires sign-in to identify the failed step.")
        budget = [3, 6]
        for _ in range(2):
            REAL_CHECK_FAILURES(self.db, KEY, self.pr, peers, budget)
        fetch.assert_called_once_with(url)
        watcher.analyze.assert_called_once()
        self.assertNotIn(url, str(watcher.analyze.call_args.args[0]))
        self.assertEqual(budget, [2, 5])
        findings = watcher.findings_for(self.db, KEY, "sha1")
        self.assertEqual(len(findings), 1)
        self.assertEqual(findings[0]["verdict"], "uncertain")
        self.assertIn("HTTP 403", findings[0]["evidence"])
        self.assertIn("Other watched heads: 1 success", findings[0]["evidence"])
        self.assertEqual(findings[0]["decision"], "Manual Jenkins retest: Jenkins retest this please")
        self.assertEqual(len(self.db.execute("SELECT * FROM retry_runs").fetchall()), 0)

    def test_external_check_classifies_local_signals_without_fetching_an_untrusted_url(self):
        self.pr["token"] = self.select()
        fetch = self.use("jenkins_log", side_effect=AssertionError("unexpected provider fetch"))
        watcher.analyze.side_effect = None
        watcher.analyze.return_value = ("regression", "Compiler error stopped the build.")
        peer = dict(self.pr, sha="sibling", external_statuses=[dict(context="build", state="FAILURE",
                        description="test.c:2: error: invalid type")])
        budget = [3, 6]
        for identity, url in enumerate(("https://untrusted.test/jenkins/job/build/1/",
                        "https://cloud.wolfssl-test.com/jenkins/job/../1/")):
            watcher.external_failure(self.db, KEY, self.pr, [peer], str(identity), "build", url,
                                     ["test.c:2: error: invalid type"], budget)
        fetch.assert_not_called()
        watcher.analyze.assert_called_once()
        facts = watcher.analyze.call_args.args[0]
        self.assertTrue(facts["same_diagnostic_on_independent_commit"])
        self.assertNotIn("test.c", str(facts))
        self.assertEqual(watcher.findings_for(self.db, KEY, "sha1")[0]["verdict"], "upstream")
        self.configure("unwatch", KEY)
        watcher.external_failure(self.db, KEY, self.pr, [], "new", "build", "", [], budget)
        self.assertEqual(watcher.analyze.call_count, 1)

    def test_jenkins_connection_is_org_wide_and_only_reads_watched_trusted_builds(self):
        url = "https://cloud.wolfssl-test.com/jenkins/job/folder/job/CI/99/"
        self.assertEqual(watcher.jenkins.canonical_build(url.replace("CI/", "CI%20test/") + "display/redirect"),url.replace("CI/", "CI%20test/"))
        for repo in ("wolfSSL/wolfssl", "WOLFssl/wolfBoot", "wolfSSL/a-new-repo"):
            self.assertTrue(watcher.jenkins.eligible(repo, url))
        for repo in ("someone/wolfssl", "wolfSSL-fork/wolfssl", "wolfSSL", "wolfssl/a/b"):
            self.assertFalse(watcher.jenkins.eligible(repo, url))
        for unsafe in (url.replace(".com/", ".com.bad/"), url.replace("/job/CI", "/job/.."),
                       url + "artifact/x", url.replace("/CI/", "/%2e%2e/"), url + "?elsewhere"):
            self.assertFalse(watcher.jenkins.eligible("wolfSSL/repo", unsafe))

        self.pr.update(token=self.select())
        watcher.put(self.db, "jenkins_generation", "one")
        watcher.put(self.db, "jenkins_access", "connected")
        self.db.execute("INSERT INTO triage VALUES(?,?,?,?)", (KEY, "sha1", "status/3", "CI: uncertain | Login required"))
        self.use("jenkins_log", side_effect=AssertionError("unexpected anonymous fetch"))
        self.use("retry", side_effect=AssertionError("unexpected external retry"))
        self.analyze = watcher.analyze
        self.analyze.side_effect = None
        self.analyze.return_value = ("regression", "Compiler error in the test build.")
        line = "src/t.c:14: error: incompatible types"
        signed = dict(state="ok", evidence=[[line, "logs/build.txt"]], sources=["logs/build.txt"])
        with patch.object(watcher.jenkins, "collect", return_value=signed) as fetch:
            for job in ("status/3", "status/3", "status/4"):
                watcher.external_failure(self.db, KEY, self.pr, [], job, "CI", url, [], [3,6])
            self.assertEqual(fetch.call_count, 1)
            self.assertEqual(self.analyze.call_count, 1)
            report = self.db.execute("SELECT report FROM triage WHERE job='status/3'").fetchone()[0]
            self.assertIn(line, report)
            self.assertIn("logs/build.txt", report)
            self.assertIn("Fix needed", report)
            self.assertNotIn("src/t.c",str(self.analyze.call_args))
            self.configure("unwatch", KEY)
            watcher.external_failure(self.db, KEY, self.pr, [], "status/5", "CI", url.replace("99","100"), [], [3,6])
            self.assertEqual(fetch.call_count, 1)

    def test_signed_artifacts_extract_diagnostics_from_zip_without_unpacking(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf,"w") as z:
            z.writestr("../secret.txt", "foo.c:15: error: should not appear")
            z.writestr("results/secrets.log", "src/private.c:17: error: should not appear")
            z.writestr("test.xml", '<testsuite><testcase name="key" classname="suite"><failure message="Assertion failed">wrong value</failure></testcase></testsuite>')
            z.writestr("logs/build.log", "src/a.c:12: error: wrong type\npassword=hunter2 src/b.c:10: error: redacted")
        data = dict(state="ok", artifacts=[dict(path="results/tests.zip", data=base64.b64encode(buf.getvalue()).decode())])
        with patch.object(watcher.jenkins, "browser", return_value=data):
            result = watcher.jenkins.collect("ignored", watcher.diagnostics)
        self.assertIn(["src/a.c:12: error: wrong type","results/tests.zip/logs/build.log"], result["evidence"])
        self.assertIn(["Assertion failed", "results/tests.zip/test.xml"], result["evidence"])
        self.assertNotIn("hunter2", str(result))
        self.assertNotIn("secret.txt", str(result))
        self.assertNotIn("src/private.c", str(result))

    def test_manual_same_head_recovery_and_expired_login(self):
        build = "https://cloud.wolfssl-test.com/jenkins/job/tests/7"
        self.pr.update(token=self.select())
        watcher.put(self.db, "jenkins_generation", "2")
        watcher.put(self.db, "jenkins_access", "connected")
        self.db.execute("INSERT INTO jenkins_diagnoses VALUES (?,?,?,?,?,?,?,?,?,0)",
                        (KEY,"sha1","status/1",build,"1",123,"ok","CI","diagnostic"))
        for number, sha, recovered in [(6,"sha1",0),(8,"sha2",0),(8,"sha1",1)]:
            pr = dict(self.pr, sha=sha, external_statuses=[dict(context="CI",state="SUCCESS",targetUrl=build[:-1]+str(number))])
            watcher.observed_jenkins_recovery(self.db, KEY, pr)
            self.assertEqual(self.db.execute("SELECT recovered FROM jenkins_diagnoses").fetchone()[0], recovered)
        with patch.object(watcher.jenkins, "collect", return_value=dict(state="signin", evidence=[], sources=[])):
            watcher.read_jenkins_build(self.db,build,"2")
        self.assertEqual(watcher.app_status(self.db)["jenkins_connection"], "signin")

    def test_matrix_archive_groups_130_jobs_before_codex_and_sends_one_verified_digest(self):
        import io
        import zipfile
        token = self.select()
        pr = dict(self.pr, token=token, failed_checks=130, pending_checks=0)
        watcher.publish_checks(self.db, KEY, pr, 1)
        jobs = [dict(id=str(i + 1), name="matrix %d" % i, url="https://github.com/x/y/actions/runs/9/job/%d" % (i + 1),
                     hints=[], provider="github-actions", conclusion="failure", annotations=0) for i in range(130)]
        content = io.BytesIO()
        with zipfile.ZipFile(content, "w", zipfile.ZIP_DEFLATED) as z:
            for i, j in enumerate(jobs):
                z.writestr("%d_%s.txt" % (i, j["name"]), "src/example.c:18: error: unexpected expression")
        with zipfile.ZipFile(content) as z:
            evidence = watcher.archive_diagnostics(z, jobs)
        self.assertEqual(len(evidence), 130)
        archive = self.use("archive_evidence", return_value=evidence)
        self.use("related", return_value="")
        self.use("recovered_before", return_value=False)
        self.use("log_evidence", side_effect=AssertionError("downloaded individual logs"))
        watcher.api.side_effect = lambda path: (dict(head_sha="sha1", run_attempt=1, id=1, name="matrix 0",
            run_id=9, conclusion="failure") if "/jobs/" in path else dict(head_sha="sha1", run_attempt=1,
            id=9, workflow_id=4, status="completed"))
        watcher.analyze.side_effect = None
        watcher.analyze.return_value = ("regression", "A compiler error stopped the matrix.")
        watcher.diagnose_actions(self.db, KEY, pr, [], jobs, [3, 6])
        archive.assert_called_once()
        watcher.analyze.assert_called_once()
        self.assertEqual(watcher.analyze.call_args.args[0]["group_size"], 130)
        self.assertEqual(watcher.findings_for(self.db, KEY, "sha1")[0]["count"], 130)
        ping = self.use("mac_ping")
        self.use("failed_jobs", return_value=jobs)
        self.pr.update(failed_checks=130, pending_checks=0)
        watcher.notify_digest(self.db, KEY, dict(pr, pending_checks=1), jobs)
        watcher.notify_digest(self.db, KEY, pr, jobs[:-1])
        ping.assert_not_called()
        self.db.execute("INSERT INTO retry_runs VALUES (?,?,?,?,?,?,?,?)", (KEY,"sha1","1",9,1,"test","running",10))
        watcher.notify_digest(self.db, KEY, pr, jobs)
        ping.assert_not_called()
        self.db.execute("UPDATE retry_runs SET state='failed'")
        with patch.object(watcher.sys, "platform", "darwin"):
            watcher.notify_digest(self.db, KEY, pr, jobs)
            watcher.notify_digest(self.db, KEY, pr, jobs)
        ping.assert_called_once()
        self.assertIn("Code regression (130)", ping.call_args.args[1])
        self.assertIn("src/example.c:18", ping.call_args.args[1])

    def test_truncated_smoke_failure_reaches_classifier_and_copy_report(self):
        lines = [
            "BUILD FAIL test_example", "      231 |     example(ssl, &ca);",
            "          |     ^~~~~~~", "    ./src/example.c:42:12: note: declared here",
            "       42 | static int example(SSL* ssl, Buffer* ca, byte flags)",
            "white-box smoke: 118 passed, 12 not built here, 0 failed",
            "REGRESSION: these built and passed before and do not now:", "    test_example",
            "note: newly passing, run --update to record:", "    test_new",
            "##[error]Process completed with exit code 1."]
        raw = ["2026-12-14T20:00:00.000Z " + line for line in lines]
        signals = watcher.actions_evidence(raw)
        self.assertEqual(set(signals[0]), {watcher.BASELINE_BUILD})
        self.assertTrue(signals[1])
        self.assertIn("231: example(ssl, &ca)", signals[2])
        self.assertIn("example.c:42:12", signals[2])
        self.assertNotIn("test_new", signals[2])
        self.assertFalse(watcher.diagnostics(lines[:6])[1])
        different = [line.replace("    test_example", "    test_other") for line in lines]
        self.assertFalse(watcher.diagnostics(different)[1])
        self.assertEqual(set(watcher.diagnostics(["no space left on device"] + lines)[0]), {"runner disk full"})
        runtime = [line.replace("BUILD FAIL test_example", "FAIL test_example") for line in lines]
        self.assertIn(watcher.BASELINE_TEST, watcher.diagnostics(runtime)[0])

        token = self.select()
        pr = dict(self.pr, token=token, failed_checks=1, pending_checks=0)
        watcher.publish_checks(self.db, KEY, pr, 1)
        job = dict(id="2", provider="github-actions", name="White-box smoke", hints=[],
                   annotations=0, conclusion="failure", url="https://github.com/x/y/actions/runs/9/job/2")
        self.use("log_evidence", return_value=signals)
        self.use("related", return_value="")
        self.use("recovered_before", return_value=False)
        retry = self.use("retry")
        watcher.api.side_effect = lambda path: (dict(head_sha="sha1", run_attempt=1, run_id=9,
            name=job["name"], conclusion="failure", html_url=job["url"]) if "/jobs/" in path else
            dict(head_sha="sha1", run_attempt=1, workflow_id=3, status="completed"))
        watcher.analyze.side_effect = None
        watcher.analyze.return_value = ("regression", "A previously passing test stopped compiling.")
        watcher.diagnose_actions(self.db, KEY, pr, [], [job], [3, 6])
        self.assertEqual(watcher.analyze.call_args.args[0]["diagnostics"], [watcher.BASELINE_BUILD])
        self.assertIn("231 |     example(ssl, &ca);", watcher.analyze.call_args.args[0]["log_excerpt"])
        finding, = watcher.findings_for(self.db, KEY, "sha1")
        self.assertEqual((finding["verdict"], finding["evidence"]), ("regression", signals[2]))
        self.assertIn("231: example(ssl, &ca)", watcher.ci_context(self.db, KEY, "sha1"))
        retry.assert_not_called()

    def test_upgrade_reopens_only_current_uncertain_smoke_reports_once(self):
        self.select()
        watcher.tick(self.db)
        self.db.execute("DELETE FROM settings WHERE key='actions-log-evidence-v2'")
        inconclusive = "White-box smoke: uncertain | No diagnostics."
        self.db.executemany("INSERT INTO triage VALUES (?,?,?,?)", [
            (KEY, "sha1", "2", inconclusive), (KEY, "old", "2", inconclusive),
            (KEY, "sha1", "3", "White-box smoke: regression | Compile failed."),
            (KEY, "sha1", "status/2", inconclusive)])
        watcher.db_open().close()
        self.assertEqual(self.db.execute("SELECT count(*) FROM triage").fetchone()[0], 3)
        self.db.execute("INSERT INTO triage VALUES (?,?,?,?)", (KEY, "sha1", "2", inconclusive))
        watcher.db_open().close()
        self.assertEqual(self.db.execute("SELECT count(*) FROM triage").fetchone()[0], 4)

    def test_unrecognized_output_can_support_a_fix_or_manual_retest(self):
        pr = dict(self.pr, token=self.select())
        watcher.api.side_effect = lambda path: (dict(head_sha="sha1", run_attempt=1, run_id=9,
            name="integration", conclusion="failure") if "/jobs/" in path else
            dict(head_sha="sha1", run_attempt=1, workflow_id=3, status="completed"))
        self.use("related", return_value="")
        retry = self.use("retry")
        log = self.use("log_evidence")
        cases = [
            ("regression", "widget decoder expected 32 bytes but received 17", "Fix needed"),
            ("infrastructure", "Build host preempted by the batch scheduler", "Retest recommended"),
        ]
        for verdict, line, action in cases:
            log.return_value = watcher.actions_evidence([
                "##[group]Run a command", "env:", "    HIDDEN: confidential", "##[endgroup]",
                "Authorization: Bearer credential", "-----BEGIN RSA PRIVATE KEY-----", "private-key-body",
                "-----END RSA PRIVATE KEY-----", line, "##[error]Process completed with exit code 1.",
                "Post job cleanup.", "unrelated step output"])
            def classify(facts, *_):
                self.assertEqual(facts["log_excerpt"], [line])
                self.assertEqual(facts["diagnostics"], [])
                return watcher.grounded_answer(facts, dict(classification=verdict, report="Observed failure.",
                                                          evidence_line=line))
            watcher.analyze.side_effect = classify
            result = watcher.job_report(self.db, KEY, pr, [], {"id": 2}, [1, 1])
            self.assertTrue(result.startswith(verdict + " | "))
            self.assertIn(action, result)
            self.assertIn(line, result)
        retry.assert_not_called()
        for quote in ("invented output", "exit code 1"):
            verdict, _ = watcher.grounded_answer({"log_excerpt": [line, "exit code 1"]},
                dict(classification="regression", report="Broken.", evidence_line=quote))
            self.assertEqual(verdict, "uncertain")

    def test_log_reader_selects_failed_step_before_a_long_teardown(self):
        step = dict(started_at="2026-12-14T20:01:00Z", completed_at="2026-12-14T20:01:03Z")
        def download(args, stdout, **kwargs):
            stdout.write(b"2026-12-14T20:00:00.123Z setup.c:5: error: unrelated\n"
                         b"2026-12-14T20:01:02.123Z expected seven records, received one\n"
                         b"2026-12-14T20:01:03.123Z ##[error]Process completed with exit code 1.\n" +
                         b"2026-12-14T20:02:00.123Z post-step output\n" * 12000)
            return watcher.subprocess.CompletedProcess(args, 0)
        with patch.object(watcher.subprocess, "run", side_effect=download):
            labels, _, _, context = watcher.log_evidence("example/repo", 42, step=step)
        self.assertEqual((labels, context), ({}, ["expected seven records, received one"]))

    def test_archive_ignores_expected_error_in_an_earlier_step(self):
        labels, _, _, context = watcher.actions_evidence([
            "##[group]Run negative compiler tests", "##[endgroup]", "good.c:11: error: expected in this step",
            "##[group]Run integration tests", "##[endgroup]", "decoder expected seven records, received one",
            "##[error]Process completed with exit code 1.", "Post job cleanup."])
        self.assertEqual((labels, context), ({}, ["decoder expected seven records, received one"]))

    def test_matrix_groups_unfamiliar_output_by_actual_log(self):
        jobs = [dict(id=str(i), name="job%d" % i, hints=[], conclusion="failure",
                     url="https://github.com/x/y/actions/runs/9/job/%d" % i) for i in range(3)]
        content = io.BytesIO()
        output = ["expected seven records but decoded one", "device returned a short header"]
        with zipfile.ZipFile(content, "w") as z:
            for i, job in enumerate(jobs):
                z.writestr(job["name"] + ".txt", output[int(i == 2)])
        with zipfile.ZipFile(content) as z:
            archive = watcher.archive_diagnostics(z, jobs)
        self.use("archive_evidence", return_value=archive)
        groups, _ = watcher.failure_groups(self.pr, jobs)
        self.assertEqual([[j["id"] for j in group] for group in groups], [["0", "1"], ["2"]])

    def test_late_job_log_is_retried_without_calling_ai_or_rerunning_ci(self):
        pr = dict(self.pr, token=self.select())
        watcher.api.side_effect = lambda path: (dict(head_sha="sha1", run_attempt=1, run_id=9,
            name="build", conclusion="failure") if "/jobs/" in path else
            dict(head_sha="sha1", run_attempt=1, workflow_id=3, status="completed"))
        download = self.use("log_evidence", return_value=({}, "", "", None))
        self.use("related", return_value="")
        retry = self.use("retry")
        for now in (100, 110, 130, 180):
            with patch.object(watcher.time, "time", return_value=now):
                self.assertIsNone(watcher.job_report(self.db, KEY, pr, [], {"id": 1}, [1, 1]))
        self.assertEqual(download.call_count, 2)
        watcher.analyze.assert_not_called()
        watcher.analyze.side_effect = None
        watcher.analyze.return_value = ("uncertain", "GitHub did not return the log.")
        with patch.object(watcher.time, "time", return_value=250):
            report = watcher.job_report(self.db, KEY, pr, [], {"id": 1}, [1, 1])
        self.assertIn("GitHub job log unavailable", report)
        self.assertEqual(download.call_count, 3)
        retry.assert_not_called()

    def test_different_signatures_and_unverified_samples_stay_separate(self):
        jobs = [dict(id=str(i), conclusion="failure", url="https://github.com/x/y/actions/runs/8/job/" + str(i),
                     name="test"+str(i), hints=["test.c:%d: error: example" % (i%2 + 1)]) for i in range(8)]
        groups, evidence = watcher.failure_groups(self.pr, jobs)
        self.assertEqual(sorted(map(len, groups)), [4,4])
        for j in jobs:
            j.update(hints=[], annotations=0)
        self.pr["token"] = self.select()
        self.use("archive_evidence", return_value={})
        self.use("job_report", return_value="uncertain | Diagnostic unavailable.")
        watcher.diagnose_actions(self.db, KEY, self.pr, [], jobs, [3,6])
        self.assertEqual(watcher.job_report.call_count, 3)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM confirmed_causes").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM triage").fetchone()[0], 8)

    def test_old_reports_read_before_first_upgraded_poll(self):
        self.select()
        watcher.tick(self.db)
        self.db.execute("DROP TABLE head_checks")
        for i, path in enumerate(("tests/foo.c:8: error: example", "../tests/foo.c:8: error: example")):
            self.db.execute("INSERT INTO triage VALUES (?,?,?,?)", (KEY, "old", str(i),
                "build: regression | Compile failed | Build | " + path))
        current = self.status()["prs"][0]
        self.assertEqual(current["findings"], [])
        self.assertEqual(current["previous_failure"]["sha"], "old")
        self.assertEqual(current["previous_failure"]["findings"][0]["count"], 2)

    def test_infrastructure_wrapped_by_make_retries_but_specific_compiler_error_holds(self):
        token = self.select()
        self.pr["token"] = token
        wr = dict(id=10, head_sha="sha1", run_attempt=1, status="completed", workflow_id=1,
                  conclusion="failure", event="pull_request")
        job = dict(id=2, run_id=10, name="build", run_attempt=1, head_sha="sha1", conclusion="failure")
        def api(path):
            if "/pulls/" in path:
                return {"state":"open","head":{"sha":"sha1"},"user":{"login":"alice"}}
            return job if "/jobs/" in path else wr
        watcher.api.side_effect = api
        logs = self.use("log_evidence")
        self.use("related", return_value="")
        self.use("recovered_before", return_value=False)
        watcher.analyze.side_effect = None
        watcher.analyze.return_value = ("infrastructure", "Dependency service unavailable")
        post = self.use("run", return_value="")
        for specific in (True, False):
            signals = {"dependency service unavailable": "fetch failed", "build command failed":"make: Error 2"}
            if specific:
                signals["compiler error"] = "src/demo.c:8: error: invalid type"
            logs.return_value = signals, "signature", "fetch failed", ["fetch failed"]
            result = watcher.job_report(self.db, KEY, self.pr, [], {"id":2}, [3, 6])
            if specific:
                self.assertIn("retry held", result)
                post.assert_not_called()
            else:
                self.assertIn("requested job rerun 1/1", result)
                post.assert_called_once_with(["gh","api","--method","POST","repos/wolfssl/demo/actions/jobs/2/rerun"])

    def test_fast_poll_batches_selection_and_does_not_wait_for_diagnosis(self):
        token = self.select()
        self.configure("watch", "wolfssl/demo#8")
        pr = {"state":"OPEN","title":"Repair CI","headRefOid":"sha2","commits":{"nodes":[
            {"commit":{"oid":"sha2","statusCheckRollup":{"state":"PENDING","contexts":{
                "checkRunCountsByState":[{"state":"FAILURE","count":1},{"state":"IN_PROGRESS","count":7}],
                "statusContextCountsByState":[]
            }}}}]}}
        data = {"viewer":{"login":"alice"},"r0":{"pullRequest":pr},"r1":{"pullRequest":pr}}
        gh = self.use("run", return_value=watcher.json.dumps({"data":data}))
        self.use("failed_jobs", return_value=[dict(id="123", name="Linux unit tests")])
        watcher.kick.reset_mock()
        with watcher.lock("watcher-poll.lock", False):
            watcher.sample(self.db)
        gh.assert_called_once()
        query = gh.call_args.args[0][-1]
        self.assertIn("number:7", query)
        self.assertIn("number:8", query)
        self.assertNotIn("number:9", query)
        watcher.kick.assert_called_once()
        self.check.assert_not_called()
        watcher.analyze.assert_not_called()
        for current in self.status()["prs"]:
            self.assertEqual((current["ci"],current["failed_checks"],current["pending_checks"]), ("FAILURE",1,7))
            self.assertEqual([j["name"] for j in current["failing_jobs"]], ["Linux unit tests"])
        # A full poll that started before the fast sample can still collect reviews.
        # Its old head must never replace the newer CI result.
        watcher.observe_pr(self.db, KEY, dict(self.pr, token=token, observed_at=1, ci="SUCCESS"), "alice")
        self.assertEqual(self.status()["prs"][0]["sha"], "sha2")
        watcher.sample(self.db)
        watcher.kick.assert_called_once()
        self.configure("off")
        gh.reset_mock()
        watcher.sample(self.db)
        gh.assert_not_called()

    def test_green_stays_watched_across_commits_until_explicit_unwatch(self):
        token = self.select()
        self.pr.update(ci="SUCCESS", failed_checks=0, pending_checks=0)
        watcher.tick(self.db)
        self.assertTrue(watcher.active(self.db, KEY, token))
        self.pr.update(sha="sha2")
        self.pr.update(ci="PENDING", pending_checks=1)
        watcher.tick(self.db)
        watcher.observe_pr(self.db, KEY, dict(self.pr, token=token, ci="SUCCESS", pending_checks=0, observed_at=0), "alice")
        self.assertEqual(self.status()["prs"][0]["ci"], "PENDING")
        self.pr.update(ci="SUCCESS", pending_checks=0)
        watcher.tick(self.db)
        self.assertEqual(self.status()["prs"][0]["sha"], "sha2")
        self.assertEqual(self.status()["prs"][0]["ci"], "SUCCESS")
        self.configure("unwatch", KEY)
        self.assertEqual(self.status()["prs"], [])

    def test_green_remains_selected_after_retry_completion(self):
        token = self.select()
        pr = dict(self.pr, token=token, ci="SUCCESS")
        watcher.publish_checks(self.db, KEY, pr, 1)
        self.assertTrue(watcher.active(self.db, KEY, token))
        self.db.execute("INSERT INTO retry_runs VALUES (?,?,?,?,?,?,?,?)",
                        (KEY, "sha1", "1", 33, 1, "build", "requested", 10))
        pr.update(failed_checks=0, pending_checks=0)
        watcher.publish_checks(self.db, KEY, pr, 2)
        self.assertTrue(watcher.active(self.db, KEY, token))
        self.db.execute("UPDATE retry_runs SET state='passed'")
        watcher.publish_checks(self.db, KEY, pr, 3)
        self.assertTrue(watcher.active(self.db, KEY, token))
        self.assertEqual(self.status()["retry_totals"], {"passed":1})

    def test_manual_refresh_checks_settled_prs_and_updates_retry_totals(self):
        self.select()
        self.configure("watch", "wolfssl/demo#8")
        self.pr.update(ci="SUCCESS", pending_checks=0)
        watcher.tick(self.db)
        self.db.execute("INSERT INTO retry_runs VALUES (?,?,?,?,?,?,?,?)",
            (KEY,"sha1","7",11,1,"build","running",10))
        def remote(state):
            return {"state":state,"title":"Repair CI","headRefOid":"sha1","commits":{"nodes":[
                {"commit":{"oid":"sha1","statusCheckRollup":{"state":"SUCCESS"}}}]}}
        gh = self.use("run", return_value=watcher.json.dumps({"data":{"viewer":{"login":"alice"},
            "r0":{"pullRequest":remote("MERGED")},"r1":{"pullRequest":remote("OPEN")}}}))
        watcher.api.return_value = {"head_sha":"sha1","run_attempt":2,"status":"completed"}
        self.use("pages", return_value=[{"name":"build","status":"completed","conclusion":"success"}])
        self.assertIn("Refreshed 2 of 2", watcher.refresh_watchlist(self.db))
        gh.assert_called_once()
        self.assertIn("number:8", gh.call_args.args[0][-1])
        snapshot = self.status()
        self.assertEqual([(p["pr"], p["state"]) for p in snapshot["prs"]], [("wolfssl/demo#8", "OPEN")])
        self.assertTrue(snapshot["enabled"])
        self.assertEqual(snapshot["retry_totals"], {"passed":1})
        self.check.assert_not_called()

    def test_merge_on_fast_sample_finishes_last_watch_even_if_retry_service_fails(self):
        token = self.select()
        self.db.execute("INSERT INTO retry_runs VALUES (?,?,?,?,?,?,?,?)",
                        (KEY, "sha1", "7", 11, 1, "build", "running", 10))
        remote = {"state":"MERGED", "title":"Repair CI", "headRefOid":"sha1", "commits":{"nodes":[]}}
        gh = self.use("run", return_value=watcher.json.dumps({"data":{"viewer":{"login":"alice"},
                                                                "r0":{"pullRequest":remote}}}))
        watcher.api.side_effect = RuntimeError("retry provider unavailable")
        watcher.sample(self.db)
        self.assertFalse(watcher.active(self.db, KEY, token))
        self.assertEqual(self.status()["prs"], [])
        self.assertEqual(watcher.setting(self.db, "enabled"), "0")
        self.assertEqual(self.status()["retry_totals"], {"closed":1})
        self.assertEqual([e["message"] for e in self.status()["activity"]], ["Watch finished · PR merged"])
        watcher.sample(self.db)
        watcher.tick(self.db)
        gh.assert_called_once()
        self.fetch.assert_not_called()
        self.check.assert_not_called()

    def test_full_poll_and_refresh_retire_last_merged_watch(self):
        self.pr["state"] = "MERGED"
        self.select()
        watcher.tick(self.db)
        self.assertEqual(self.status()["prs"], [])
        self.check.assert_not_called()
        self.select()
        remote = {"state":"MERGED", "title":"Repair CI", "headRefOid":"sha1", "commits":{"nodes":[]}}
        self.use("run", return_value=watcher.json.dumps({"data":{"viewer":{"login":"alice"},
                                                                 "r0":{"pullRequest":remote}}}))
        self.assertIn("Refreshed 1 of 1", watcher.refresh_watchlist(self.db))
        self.assertEqual(self.status()["prs"], [])

    def test_upgrade_retires_previously_saved_merge_once_and_preserves_other_selections(self):
        self.select()
        self.configure("watch", "wolfssl/demo#8")
        self.db.execute("DROP TRIGGER retire_merged_watch")
        self.db.execute("UPDATE watchlist SET state='MERGED' WHERE pr=?", (KEY,))
        self.assertEqual([p["pr"] for p in self.status()["prs"]], ["wolfssl/demo#8"])
        watcher.db_open().close()
        watcher.db_open().close()
        self.assertEqual([r[0] for r in self.db.execute("SELECT pr FROM watchlist")], ["wolfssl/demo#8"])
        self.assertEqual(watcher.setting(self.db, "enabled"), "1")
        self.assertEqual([e["message"] for e in self.status()["activity"] if e["pr"] == KEY],
                         ["Watch finished · PR merged"])

    def test_manual_refresh_respects_pause_empty_list_and_inflight_request(self):
        gh = self.use("run", side_effect=AssertionError("unexpected GitHub request"))
        self.assertIn("No open", watcher.refresh_watchlist(self.db))
        self.select()
        with watcher.lock("watcher-refresh.lock"):
            self.assertIn("already running", watcher.refresh_watchlist(self.db))
        self.configure("off")
        self.assertIn("paused", watcher.refresh_watchlist(self.db))
        gh.assert_not_called()

    def test_sampling_loop_sleeps_only_while_ci_is_active(self):
        self.use("sample", side_effect=[True, False])
        with patch.object(watcher.time, "sleep") as sleep, patch.object(watcher.time, "monotonic", side_effect=[10, 11, 30]):
            watcher.sample_loop(self.db)
        sleep.assert_called_once_with(4)

    def test_fast_poll_ignores_a_selection_removed_while_query_was_running(self):
        self.select()
        def remove(_):
            self.configure("unwatch", KEY)
            return watcher.json.dumps({"data":{"viewer":{"login":"alice"}}})
        self.use("run", side_effect=remove)
        watcher.sample(self.db)
        self.assertFalse(self.status()["prs"])
        self.assertIsNone(self.db.execute("SELECT checked FROM watchlist").fetchone())

    def test_empty_and_legacy_enabled_never_poll(self):
        watcher.put(self.db, "enabled", 1)
        self.db.execute("INSERT INTO prs VALUES ('other/lib#1','sha','FAILURE','old',1)")
        self.db.execute("DROP TABLE watchlist")
        self.assertEqual(self.status()["prs"], [])
        self.assertFalse(self.status()["enabled"])
        watcher.db_open().close()  # upgrade writable DB without importing any ambient PRs
        watcher.tick(self.db)
        self.fetch.assert_not_called()
        self.check.assert_not_called()

    def test_only_selected_survives_restart_and_removal(self):
        self.select()
        self.configure("watch", KEY)
        with watcher.contextlib.closing(watcher.db_open()) as db:
            watcher.tick(db)
        self.fetch.assert_called_once_with(KEY)
        self.assertEqual([p["pr"] for p in self.status()["prs"]], [KEY])
        self.assertEqual(self.status()["prs"][0]["title"], "Repair CI")
        self.configure("off")
        watcher.tick(self.db)
        self.configure("on")
        self.configure("unwatch", KEY)
        watcher.tick(self.db)
        self.fetch.assert_called_once()
        self.assertFalse(self.status()["enabled"])
        self.assertEqual(self.status()["activity"], [])

    def test_account_change_pauses_before_any_triage(self):
        self.select()
        self.fetch.side_effect = lambda key: ("bob", self.pr.copy())
        watcher.tick(self.db)
        self.check.assert_not_called()
        self.assertFalse(self.status()["enabled"])
        watcher.review_items.assert_not_called()

    def retry_inputs(self):
        self.pr["token"] = self.select()
        wr = dict(id=54, head_sha="sha1", run_attempt=1, status="completed", conclusion="failure", event="pull_request")
        watcher.api.side_effect = lambda path: ({"state": "open", "head": {"sha":"sha1"}, "user":{"login":"alice"}}
                                               if "/pulls/" in path else wr)
        return (self.db, KEY, self.pr, dict(id=12, run_attempt=1, name="build"), wr, "4/build", "sig")

    def test_deselection_during_retry_validation_prevents_dispatch(self):
        args = self.retry_inputs()
        post = self.use("run")
        def remote(path):
            if "/pulls/" in path:
                self.configure("unwatch", KEY)
                return {"state":"open","head":{"sha":"sha1"},"user":{"login":"alice"}}
            return args[4]
        watcher.api.side_effect = remote
        self.assertEqual(watcher.retry(*args), "watch stopped")
        post.assert_not_called()
        self.assertIsNone(self.db.execute("SELECT job FROM retries").fetchone())

    def test_a_run_explicitly_linked_to_another_pr_is_not_retried(self):
        args = self.retry_inputs()
        args[4]["pull_requests"] = [{"number": 19}]
        post = self.use("run")
        self.assertIn("different PR", watcher.retry(*args))
        post.assert_not_called()

    def test_retry_tracks_its_exact_attempt_and_job_even_if_pr_closes(self):
        args = self.retry_inputs()
        post = self.use("run", return_value="")
        self.assertIn("requested", watcher.retry(*args))
        self.assertIn("repeated", watcher.retry(*args))
        post.assert_called_once()
        args[4].update(run_attempt=3, status="in_progress")
        self.pr.update(ci="SUCCESS")
        jobs = self.use("pages", return_value=[dict(name="build", status="in_progress", head_sha="sha1"),
                                              dict(name="other", status="completed", conclusion="success")])
        watcher.follow_retries(self.db, KEY, self.pr)
        self.assertEqual(self.status()["retries"][0]["state"], "running")
        jobs.assert_called_with("repos/wolfssl/demo/actions/runs/54/attempts/2/jobs", "jobs")
        jobs.return_value = [dict(name="build", status="completed", conclusion="failure")]
        self.pr.update(state="MERGED")
        watcher.follow_retries(self.db, KEY, self.pr)
        self.assertEqual(self.status()["retries"][0]["state"], "failed")
        self.assertTrue(any("retry failed" in e["message"] for e in self.status()["activity"]))
        self.configure("unwatch", KEY)
        self.assertEqual(self.status()["retry_totals"], {"failed": 1})
        self.assertEqual(self.status()["prs"], [])

    def test_successful_attempt_and_ambiguous_post_are_distinct(self):
        args = self.retry_inputs()
        post = self.use("run", side_effect=RuntimeError("timeout"))
        self.assertIn("unconfirmed", watcher.retry(*args))
        self.assertEqual(self.status()["retries"][0]["state"], "unconfirmed")
        self.assertIn("repeated", watcher.retry(*args))
        post.assert_called_once()
        self.configure("limit", 2)
        post.side_effect = None
        job = dict(id=22, name="lint", run_attempt=1)
        watcher.retry(self.db, KEY, self.pr, job, args[4], "4/lint", "lintsig")
        args[4].update(run_attempt=2)
        self.use("pages", return_value=[dict(name="lint",status="completed",conclusion="success")])
        watcher.follow_retries(self.db, KEY, self.pr)
        self.assertEqual({r["state"] for r in self.status()["retries"]}, {"passed","unconfirmed"})


if __name__ == "__main__":
    unittest.main()
