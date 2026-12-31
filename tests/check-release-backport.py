import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest


# Run the same standalone Python step as the ruleset, against real repositories with a local origin.
WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/check-release-backport.yml"
SCRIPT = textwrap.dedent(WORKFLOW.read_text().split("run: |\n", 1)[1])
# Git must not make up an identity, since a runner has none.
RUNNER = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
          "GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "user.useConfigOnly", "GIT_CONFIG_VALUE_0": "true"}
AUTHOR = {f"GIT_{role}_{field}": value for role in ("AUTHOR", "COMMITTER")
          for field, value in (("NAME", "Test"), ("EMAIL", "test@localhost"))}
BODY = "".join(f"line {number}\n" for number in range(40))
RELEASED = "* Fix - Released change.\n"
ENTRY = "* Fix - Fixed a.\n"
SILENT = "Significance: patch\nType: fix\nComment: Not for users.\n"


def edit(line, text="changed"):
    return lambda content: content.replace(f"line {line}\n", f"{text}\n")


def replace(old, new):
    return lambda content: content.replace(old, new)


def change_file(text, kind="fix"):
    return f"Significance: patch\nType: {kind}\n\n{text}\n"


def prepared(old, version, entries, files):
    """What Start release changes for a version that wasn't prepared before."""
    bump, latest = replace(old, version), "1.1.0" if old == "1.1.4" else old
    section = replace(f"= {latest} -", f"= {version} - 2026-02-02 =\n{entries}\n= {latest} -")
    return {"package.json": bump, "plugin.php": bump, "changelog.txt": section,
            "readme.txt": lambda text: section(replace(f"tag: {old}", f"tag: {version}")(text)), **files}


def git(repo, *args):
    run = subprocess.run(["git", *args], cwd=repo, env={**RUNNER, **AUTHOR}, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if run.returncode:
        raise AssertionError((run.stdout + run.stderr).decode())
    return run.stdout.decode().strip()


def commit(repo, message, files):
    for name, content in files.items():
        path = repo / name
        if content is None:
            path.unlink()
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content(path.read_text()) if callable(content) else content)
    git(repo, "add", "--all")
    git(repo, "commit", "--quiet", "--message", message)
    return git(repo, "rev-parse", "HEAD")


class BackportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temporary = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temporary.cleanup)
        cls.template = Path(temporary.name)
        git(cls.template, "init", "--quiet", "--initial-branch=trunk")
        commit(cls.template, "Plugin", {
            "composer.json": json.dumps({"extra": {"changelogger": {"types": {"add": "Add", "fix": "Fix"}}}}),
            "src/a.php": BODY, "src/b.php": BODY, "src/old.php": "old\n", "changelog/silent": SILENT,
            "changelog/start": change_file("Released change."), "changelog/.gitkeep": "", "package.json": '{"version": "1.1.4"}\n',
            "plugin.php": " * Version: 1.1.4\n * WC tested up to: 11.2\n",
            "changelog.txt": "*** Changelog ***\n\n= 1.1.0 - 2026-01-01 =\n* Fix - Earlier.\n",
            "readme.txt": "=== Plugin ===\nStable tag: 1.1.4\nTested up to: 6.9\n\n== Changelog ==\n\n= 1.1.0 - 2026-01-01 =\n* Fix - Earlier.\n",
        })
        git(cls.template, "switch", "--quiet", "--create", "release/1.2")
        commit(cls.template, "Prepare 1.2.0", prepared("1.1.4", "1.2.0", RELEASED, {"changelog/start": None, "changelog/silent": None}))
        git(cls.template, "tag", "1.2.0")

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.temp = Path(temporary.name)
        self.repo = self.temp / "repo"
        shutil.copytree(self.template, self.repo)
        self.base, self.head_ref, self.head_repo = "release/1.2", "backport", "woocommerce/example"

    def git(self, *args):
        return git(self.repo, *args)

    def commit(self, files, message="Change"):
        return commit(self.repo, message, files)

    def land(self, files):
        self.git("switch", "--quiet", "trunk")
        return self.commit(files)

    def pick(self, *commits, files=None):
        """Cherry-picks commits to a new branch from the release, then commits files."""
        self.git("switch", "--quiet", "--force-create", "backport", self.base)
        for picked in commits:
            parents = self.git("show", "-s", "--format=%P", picked).split()
            self.git("cherry-pick", "-x", *(["--mainline=1"] if len(parents) > 1 else []), picked)
        if files:
            self.commit(files)

    def claim(self, name):
        """Names a commit without its changes."""
        self.pick()
        self.commit({"src/a.php": edit(5)}, f"Fix\n\n(cherry picked from commit {name})")

    def release(self):
        """Merges the backport into the release branch."""
        self.git("branch", "--force", self.base, "backport")

    def prepare(self, version="1.2.1", files=None, old="1.2.0", entries=ENTRY, changes=(("changelog/fix-a", None),)):
        """Commits what Start release does to a new branch from the release, with files changed on top."""
        self.git("switch", "--quiet", "--force-create", "backport", self.base)
        self.commit({**prepared(old, version, entries, dict(changes)), **(files or {})})
        self.head_ref = f"prepare/{version}-{self.git('rev-parse', self.base)[:12]}"

    def check(self, head="backport", event_head=None):
        origin, checkout, event = self.temp / "origin", self.temp / "checkout", self.temp / "event.json"
        if not origin.exists():
            git(self.temp, "init", "--quiet", "--bare", str(origin))
        self.git("push", "--quiet", "--force", str(origin), "refs/heads/trunk", "refs/heads/release/*:refs/heads/release/*", "refs/tags/*:refs/tags/*",
                 f"{head}:refs/pull/7/head")
        if not checkout.exists():
            git(self.temp, "clone", "--quiet", "--branch=trunk", str(origin), str(checkout))
        sha = event_head or self.git("rev-parse", head)
        event.write_text(json.dumps({"pull_request": {
            "number": 7, "base": {"ref": self.base, "repo": {"full_name": "woocommerce/example"}},
            "head": {"sha": sha, "ref": self.head_ref, "repo": self.head_repo and {"full_name": self.head_repo}},
        }}))
        run = subprocess.run([sys.executable, "-"], input=SCRIPT.encode(), cwd=checkout, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             env={**RUNNER, "GITHUB_EVENT_PATH": str(event), "RUNNER_TEMP": str(self.temp)})
        return run.returncode, (run.stdout + run.stderr).decode()

    def assertAccepted(self, **options):
        code, output = self.check(**options)
        self.assertEqual(code, 0, output)

    def assertRejected(self, reason, **options):
        code, output = self.check(**options)
        self.assertEqual(code, 1, output)
        self.assertRegex(output, r"\A::error::[^\n]*\n\Z")
        self.assertIn(reason, output)

    def test_trunk_commits(self):
        first = self.land({"src/a.php": edit(3)})
        second = self.land({"src/a.php": edit(12), "src/b.php": edit(9), "src/old.php": None, "src/new.php": "new\n"})
        self.pick(first)
        self.assertAccepted()
        self.pick(first, second)
        self.assertAccepted()
        self.pick(second, first)
        self.assertRejected("in the order they landed on trunk")

    def test_a_trunk_message_that_names_another_commit(self):
        self.git("switch", "--quiet", "trunk")
        self.pick(self.commit({"src/a.php": edit(3)}, f"Fix\n\n(cherry picked from commit {'f' * 40})"))
        self.assertAccepted()

    def test_a_merge_commit_on_trunk(self):
        self.git("switch", "--quiet", "--create", "feature", "trunk")
        part = self.commit({"src/a.php": edit(3)})
        self.commit({"src/b.php": edit(3)})
        self.land({"src/a.php": edit(30)})
        self.git("merge", "--quiet", "--no-ff", "--no-edit", "feature")
        self.pick("trunk")
        self.assertAccepted()
        # One commit of a pull request isn't what landed.
        self.pick(part)
        self.assertRejected("isn't a commit that landed on trunk")

    def test_the_release_branch_moved(self):
        first, second = self.land({"src/a.php": edit(3)}), self.land({"src/b.php": edit(3)})
        self.pick(first)
        self.git("branch", "other")
        self.pick(second)
        self.git("branch", "--force", self.base, "other")
        self.assertAccepted()
        self.git("merge", "--quiet", "--no-edit", self.base)
        self.assertAccepted()

    def test_a_newer_head_than_the_event(self):
        self.pick(self.land({"src/a.php": edit(3)}))
        self.assertRejected("changed since this run started", event_head=self.git("rev-parse", self.base))

    def test_commits_that_are_not_on_trunk(self):
        self.pick(files={"src/a.php": edit(3)})
        self.assertRejected("No commit here names a trunk commit")
        self.git("switch", "--quiet", "--create", "unmerged", "trunk")
        self.pick(self.commit({"src/a.php": edit(3)}))
        self.assertRejected("isn't a commit that landed on trunk")
        self.claim("f" * 40)
        self.assertRejected("isn't a commit that landed on trunk")

    def test_commits_the_release_already_has(self):
        self.claim(self.git("rev-parse", "trunk"))
        self.assertRejected("isn't a commit that landed on trunk after")
        first, second = self.land({"src/a.php": edit(3)}), self.land({"src/b.php": edit(3)})
        self.pick(first, second)
        self.git("branch", "both")
        self.pick(files={"src/a.php": edit(3)})
        self.release()
        self.claim(first)
        self.assertRejected("don't match what the trunk commits change: src/a.php.")
        # A pull request with both commits, updated after another one backported the first.
        self.git("switch", "--quiet", "both")
        self.git("merge", "--quiet", "--no-edit", self.base)
        self.assertAccepted(head="both")

    def test_trunk_history_in_the_branch(self):
        landed = self.land({"src/a.php": edit(3)})
        self.assertRejected("contains trunk's own history", head="trunk")
        self.pick(landed)
        self.git("merge", "--quiet", "--no-edit", "--strategy=ours", "trunk")
        self.assertRejected("contains trunk's own history")

    def test_changes_that_are_not_on_trunk(self):
        landed = self.land({"src/a.php": edit(3), "src/b.php": edit(3)})
        for path, content in (
            ("src/a.php", edit(20)),
            ("src/b.php", BODY),
            ("src/extra.php", "extra\n"),
            ("src/old.php", None),
            ("changelog.txt", replace(RELEASED, f"{RELEASED}* Fix - Extra.\n")),
        ):
            with self.subTest(path):
                self.pick(landed, files={path: content})
                self.assertRejected(f"don't match what the trunk commits change: {path}.")
        self.pick(landed)
        (self.repo / "src/a.php").chmod(0o755)
        self.commit({})
        self.assertRejected("don't match what the trunk commits change: src/a.php.")

    def test_conflicts(self):
        self.land({"src/a.php": edit(5, "first")})
        second = self.land({"src/a.php": replace("first", "changed")})
        # The branch has the same line as trunk now, but it got there without the first commit.
        self.claim(second)
        self.assertRejected("Conflicts: src/a.php.")
        self.pick(self.land({"src/b.php": edit(3)}))
        self.git("switch", "--quiet", self.base)
        self.commit({"src/b.php": edit(3, "other")})
        self.assertRejected("Conflicts: src/b.php.")

    def test_change_files_and_placeholders_stay(self):
        landed = self.land({"src/a.php": edit(3, "@since x.x.x"), "changelog/fix-a": change_file("Fixed a.")})
        for self.head_ref in ("backport", "release/1.2-fix", "prepare/1.2.1"):
            self.pick(landed)
            self.assertAccepted()
        for path, content in (
            ("src/a.php", replace("x.x.x", "1.2.1")),
            ("changelog/fix-a", None),
            ("changelog.txt", replace(RELEASED, RELEASED + ENTRY)),
            ("package.json", replace("1.2.0", "1.2.1")),
        ):
            with self.subTest(path):
                self.pick(landed, files={path: content})
                self.assertRejected(f"don't match what the trunk commits change: {path}.")

    def test_a_revert_of_a_change_in_the_changelog(self):
        self.land({"changelog/start": None, "changelog/renamed": change_file("Released change."), "changelog/later": change_file("Later.")})
        revert = self.land({"src/a.php": edit(3), "changelog/renamed": None})
        self.pick(revert)
        self.assertRejected("release/1.2 already lists what this takes back: * Fix - Released change. Land a change file")
        self.pick(revert, self.land({"changelog/revert": change_file("Took back the released change.")}))
        self.assertAccepted()
        # The changelog has no line for these.
        self.pick(self.land({"src/b.php": edit(3), "changelog/later": None, "changelog/silent": None}))
        self.assertAccepted()

    def test_successive_patches(self):
        last = "1.2.0"
        for number, version in enumerate(("1.2.1", "1.2.2", "1.2.10"), 1):
            self.head_ref = "backport"
            self.pick(self.land({"src/a.php": edit(number * 9, "@since x.x.x"), "changelog/fix-a": change_file("Fixed a.")}))
            self.assertAccepted()
            self.release()
            self.prepare(version, {"src/a.php": replace("x.x.x", version)}, old=last)
            self.assertAccepted()
            self.release()
            self.git("tag", version, self.base)
            self.land({"changelog/fix-a": None})
            last = version

    def test_a_preparation(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"src/a.php": edit(3, "@since x.x.x"), "tests/a.php": "x.x.x\n", "changelog/fix-a": change_file("Fixed a."), "changelog/silent": SILENT})
        done = {"src/a.php": replace("x.x.x", "1.2.1"), "changelog/fix-a": None, "changelog/silent": None}
        self.prepare(files={**done, "plugin.php": " * Version: 1.2.1\n * WC tested up to: 11.4\n"})
        self.assertAccepted()
        extra = "* Fix - Extra.\n"
        for reason, files in (
            ("changelog/silent", {"changelog/silent": SILENT}),
            ("x.x.x was not replaced in: src/a.php", {"src/a.php": BODY.replace("line 3\n", "@since x.x.x\n")}),
            ("part of preparing 1.2.1: src/a.php", {"src/a.php": BODY.replace("line 3\n", "@since 1.2.2\n")}),
            ("part of preparing 1.2.1: src/b.php", {"src/b.php": edit(5)}),
            ("part of preparing 1.2.1: src/b.php", {"src/b.php": BODY.rstrip("\n")}),
            ("part of preparing 1.2.1: src/new.php", {"src/new.php": "new\n"}),
            ("part of preparing 1.2.1: src/old.php", {"src/old.php": None}),
            ("part of preparing 1.2.1: changelog/.gitkeep", {"changelog/.gitkeep": None}),
            ("part of preparing 1.2.1: tests/a.php", {"tests/a.php": "1.2.1\n"}),
            ("part of preparing 1.2.1: plugin.php", {"plugin.php": " * Version: 1.2.1\n * WC tested up to: 11.2 or so\n"}),
            ("part of preparing 1.2.1: readme.txt", {"readme.txt": lambda text: prepared("1.2.0", "1.2.1", ENTRY, {})["readme.txt"](text) + "More.\n"}),
            ("package.json isn't at 1.2.1", {"package.json": lambda text: text}),
            ("start with 1.2.1, and list exactly", {"changelog.txt": lambda text: text}),
            ("start with 1.2.1, and list exactly", prepared("1.2.0", "1.2.1", ENTRY + extra, done)),
            ("start with 1.2.1, and list exactly", prepared("1.2.0", "1.2.1", "", done)),
            ("start with 1.2.1, and list exactly", prepared("1.2.0", "1.2.1", "* Add - Fixed a.\n", done)),
            ("start with 1.2.1, and list exactly", {"changelog.txt": lambda text: f"{text}\n= 1.2.1 - 2026-02-02 =\n{ENTRY}"}),
            ("changelog.txt changes outside 1.2.1", {"changelog.txt": lambda text: prepared("1.2.0", "1.2.1", ENTRY, {})["changelog.txt"](text) + extra}),
            ("doesn't list the same changes", {"readme.txt": prepared("1.2.0", "1.2.1", extra, {})["readme.txt"]}),
        ):
            with self.subTest(reason, files=list(files)):
                self.prepare(files={**done, **files})
                self.assertRejected(reason)
        self.prepare(files=done)
        (self.repo / "src/b.php").chmod(0o755)
        self.git("commit", "--quiet", "--all", "--amend", "--no-edit")
        self.assertRejected("part of preparing 1.2.1: src/b.php")

    def test_equal_changelog_texts(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog/one": change_file("Fixed a."), "changelog/two": change_file("Fixed a.", "add")})
        self.prepare(changes=(("changelog/one", None), ("changelog/two", None)))
        self.assertAccepted()

    def test_preparing_a_version_again(self):
        self.git("tag", "--delete", "1.2.0")
        self.git("switch", "--quiet", self.base)
        self.commit({"src/a.php": edit(3, "@since x.x.x"), "changelog/fix-a": change_file("Fixed a.")})
        both = {name: lambda text: text.replace("2026-02-02", "2026-02-03").replace(RELEASED, ENTRY + RELEASED) for name in ("changelog.txt", "readme.txt")}
        done = {**both, "src/a.php": replace("x.x.x", "1.2.0")}
        def again(files):
            self.prepare("1.2.0", {**{name: lambda text: text for name in ("package.json", "plugin.php")}, **files})
        again(done)
        self.assertAccepted()
        again({**done, "changelog.txt": lambda text: text.replace(RELEASED, ENTRY)})
        self.assertRejected("start with 1.2.0, and list exactly")
        again({**done, "readme.txt": lambda text: text})
        self.assertRejected("doesn't list the same changes")
        again(done)
        self.release()
        # Nothing to add, but someone can approve what's there.
        self.git("switch", "--quiet", "backport")
        self.git("commit", "--quiet", "--allow-empty", "--message", "Prepare 1.2.0")
        self.head_ref = f"prepare/1.2.0-{'0' * 12}"
        self.assertAccepted()

    def test_a_preparation_of_the_wrong_version(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog/fix-a": change_file("Fixed a.")})
        for version in ("1.3.0", "1.20.0", "1.1.9", "1.2.0"):
            self.prepare(version)
            self.assertRejected(f"{version} can't be the next release of 1.2, after 1.2.0")
        self.prepare("1.2.1")
        self.release()
        self.prepare("1.2.2", old="1.2.1", changes=())
        self.assertRejected("release/1.2 is at 1.2.1, which was not released")

    def test_a_preparation_of_an_older_tip(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog/fix-a": change_file("Fixed a.")})
        self.prepare()
        self.git("switch", "--quiet", self.base)
        self.commit({"src/b.php": edit(3)})
        self.assertRejected("A preparation is one commit on the tip of release/1.2")
        self.git("switch", "--quiet", "backport")
        self.git("merge", "--quiet", "--no-edit", self.base)
        self.assertRejected("A preparation is one commit on the tip of release/1.2")

    def test_a_preparation_from_a_fork(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog/fix-a": change_file("Fixed a.")})
        self.prepare()
        for self.head_repo in ("fork/example", None):
            self.assertRejected("No commit here names a trunk commit")

    def test_other_base_branches(self):
        self.pick(self.land({"src/a.php": edit(3)}))
        for branch in ("release/next", "release/1.3.0"):
            self.git("branch", branch, self.base)
        for self.base in ("trunk", "release/next", "release/1.3.0"):
            self.assertRejected("into a release/X.Y branch")

    def test_file_names_that_look_like_workflow_commands(self):
        self.pick(self.land({"src/a.php": edit(3)}), files={"src/x\n::stop-commands::x%0A": "extra\n"})
        self.assertRejected("src/x%0A::stop-commands::x%250A")


if __name__ == "__main__":
    unittest.main()
