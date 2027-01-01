import json
import os
from pathlib import Path
import re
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
    bump, latest = replace(old, version), "1.1.0" if version == "1.2.0" else old
    section = replace(f"= {latest} -", f"= {version} - 2026-02-02 =\n{entries}\n= {latest} -")
    return {"package.json": bump, "plugin.php": bump, "src/version.php": bump, "changelog.txt": section,
            "readme.txt": lambda text: section(re.sub(r"tag: \d[\w.-]*", f"tag: {version}", text)), **files}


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
            "changelog/start": change_file("Released change."), "changelog/.gitkeep": "", "package.json": json.dumps({"name": "plugin", "version": "1.1.4", "config": {"woo": {
                "versionPatterns": [{"file": "src/version.php", "pattern": "^VERSION = '%s'"}], "release": {"readmeChangelog": True}}}}),
            "plugin.php": "* Version: 1.1.4\n * WC tested up to: 11.2\n", "src/version.php": "VERSION = '1.1.4'\n",
            "changelog.txt": "*** Changelog ***\n\n= 1.1.0 - 2026-01-01 =\n* Fix - Earlier.\n",
            "readme.txt": "=== Plugin ===\nStable tag: 1.1.4\nTested up to: 6.9\n\n= Why? =\nBecause.\n\n== Changelog ==\n\n= 1.1.0 - 2026-01-01 =\n* Fix - Earlier.\n",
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
        self.base, self.head_ref, self.head_repo, self.author = "release/1.2", "backport", "woocommerce/example", "Bot"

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
            "user": {"type": self.author}, "head": {"sha": sha, "ref": self.head_ref, "repo": self.head_repo and {"full_name": self.head_repo}},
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
        for self.head_ref in ("backport", "release/1.2-fix"):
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
        self.pick(revert, self.land({"changelog/quiet": SILENT}))
        self.assertRejected("Land a change file with text for users")
        self.pick(revert, self.land({"changelog/revert": change_file("Took back the released change.")}))
        self.assertAccepted()
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog.txt": replace(RELEASED, f"{RELEASED}* Fix - Fixed since 1.2.0.\n")})
        self.land({"changelog/fix.txt": change_file("Fixed since x.x.x.")})
        self.pick(self.land({"src/a.php": edit(6), "changelog/fix.txt": None}))
        self.assertRejected("already lists what this takes back: * Fix - Fixed since x.x.x.")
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
        self.commit({"src/a.php": edit(3, "@since x.x.x"), "src/db.php": "VERSION = '1.2.0'\n", "src/version.php": "VERSION = '1.2.0'\nMIN_VERSION = '1.2.0'\n", "tests/a.php": "x.x.x\n", "changelog/fix-a": change_file("Fixed a."), "changelog/silent": SILENT})
        done = {"src/a.php": replace("x.x.x", "1.2.1"), "changelog/fix-a": None, "changelog/silent": None,
                "src/version.php": "VERSION = '1.2.1'\nMIN_VERSION = '1.2.0'\n"}
        both = prepared("1.2.0", "1.2.1", ENTRY, {})
        self.prepare(files={**done, "readme.txt": lambda text: both["readme.txt"](text).replace("to: 6.9", "to: 7.0"), "plugin.php": "* Version: 1.2.1\n * WC tested up to: 11.4\n"})
        self.assertAccepted()
        extra = "* Fix - Extra.\n"
        for reason, files in (
            ("changelog/silent", {"changelog/silent": SILENT}),
            ("x.x.x was not replaced in: src/a.php", {"src/a.php": BODY.replace("line 3\n", "@since x.x.x\n")}),
            ("what preparing 1.2.1 changes: src/a.php", {"src/a.php": BODY.replace("line 3\n", "@since 1.2.2\n")}),
            ("what preparing 1.2.1 changes: src/b.php", {"src/b.php": BODY.rstrip("\n")}),
            ("what preparing 1.2.1 changes: src/db.php", {"src/db.php": replace("1.2.0", "1.2.1")}),
            ("what preparing 1.2.1 changes: src/new.php", {"src/new.php": "new\n"}),
            ("what preparing 1.2.1 changes: :/src/b.php", {":/src/b.php": "new\n"}),
            ("what preparing 1.2.1 changes: src/old.php", {"src/old.php": None}),
            ("what preparing 1.2.1 changes: src/version.php", {"src/version.php": lambda text: text}),
            ("what preparing 1.2.1 changes: src/version.php", {"src/version.php": replace("1.2.0", "1.2.1")}),
            ("what preparing 1.2.1 changes: changelog/.gitkeep", {"changelog/.gitkeep": None}),
            ("what preparing 1.2.1 changes: tests/a.php", {"tests/a.php": "1.2.1\n"}),
            ("what preparing 1.2.1 changes: plugin.php", {"plugin.php": "* Version: 1.2.1\n * WC tested up to: 11.2 or so\n"}),
            ("what preparing 1.2.1 changes: plugin.php", {"plugin.php": "* Version: 1.2.0\n * WC tested up to: 11.4\n"}),
            ("what preparing 1.2.1 changes: readme.txt", {"readme.txt": lambda text: prepared("1.2.0", "1.2.1", ENTRY, {})["readme.txt"](text) + "More.\n"}),
            ("what preparing 1.2.1 changes: package.json", {"package.json": lambda text: text}),
            ("start with 1.2.1, and list exactly", {"changelog.txt": lambda text: text}),
            ("start with 1.2.1, and list exactly", prepared("1.2.0", "1.2.1", ENTRY + extra, done)),
            ("start with 1.2.1, and list exactly", prepared("1.2.0", "1.2.1", "", done)),
            ("start with 1.2.1, and list exactly", prepared("1.2.0", "1.2.1", ENTRY * 2, done)),
            ("start with 1.2.1, and list exactly", prepared("1.2.0", "1.2.1", "* Add - Fixed a.\n", done)),
            ("start with 1.2.1, and list exactly", {"changelog.txt": lambda text: f"{text}\n= 1.2.1 - 2026-02-02 =\n{ENTRY}"}),
            ("changelog.txt changes outside 1.2.1", {"changelog.txt": lambda text: prepared("1.2.0", "1.2.1", ENTRY, {})["changelog.txt"](text) + extra}),
            ("doesn't list the same changes", {"readme.txt": prepared("1.2.0", "1.2.1", extra, {})["readme.txt"]}),
            ("doesn't list the same changes", {"readme.txt": replace("tag: 1.2.0", "tag: 1.2.1")}),
        ):
            with self.subTest(reason, files=list(files)):
                self.prepare(files={**done, **files})
                self.assertRejected(reason)
        self.prepare(files=done)
        (self.repo / "src/b.php").chmod(0o755)
        self.git("commit", "--quiet", "--all", "--amend", "--no-edit")
        self.assertRejected("what preparing 1.2.1 changes: src/b.php")

    def test_a_release_branch_that_cannot_be_prepared(self):
        self.git("switch", "--quiet", self.base)
        start = self.commit({"changelog/fix-a": change_file("Fixed a.")})
        for reason, files, done in (
            # update_version.sh finds no version to replace here.
            ("what preparing 1.2.1 changes: package.json", {"package.json": replace('"version": ', '"version":')}, {"package.json": lambda text: text}),
            ("what preparing 1.2.1 changes: src/version.php", {"src/version.php": None}, {"src/version.php": ""}),
            ("what preparing 1.2.1 changes: src/version.php", {"src/version.php": "VERSION = '1.1.9'\n"}, {}),
            ("what preparing 1.2.1 changes: plugin.php", {"plugin.php": "* Version:  1.2.0\n"}, {"plugin.php": lambda text: text}),
            ("what preparing 1.2.1 changes: readme.txt", {"readme.txt": replace("Stable tag: ", "Stable tag:  ")}, {"readme.txt": lambda text: prepared("1.2.0", "1.2.1", ENTRY, {})["changelog.txt"](text)}),
            ("readme.txt has no == Changelog == section", {"readme.txt": "Stable tag: 1.2.0\n"}, {"readme.txt": f"Stable tag: 1.2.1\n\n= 1.2.1 - 2026-02-02 =\n{ENTRY}"}),
            ("what preparing 1.2.1 changes: readme.txt", {"readme.txt": replace("tag: 1.2.0", "tag: trunk")}, {}),
            ("what preparing 1.2.1 changes: plugin.php", {"plugin.php": "* Version: 1.2.1-dev\n"}, {}),
            ("what preparing 1.2.1 changes: plugin.php", {"plugin.php": "* Version: 1.2.1beta1\n"}, {}),
            ("what preparing 1.2.1 changes: src/version.php", {"src/version.php": "VERSION = '1.1.9'\nVERSION = '1.2.1'\n"}, {}),
            ("what preparing 1.2.1 changes: src/version.php", {"src/version.php": "VERSION = '1.2.1'\nVERSION = '1.2.0'\n"}, {"src/version.php": lambda text: text}),
            ("at 1.2.1, but its changelog.txt doesn't start with", {"package.json": replace("1.2.0", "1.2.1")}, {}),
        ):
            with self.subTest(reason):
                self.git("switch", "--quiet", self.base)
                self.git("reset", "--quiet", "--hard", start)
                self.commit(files)
                self.prepare(files=done)
                if done.get("src/version.php") == "":
                    self.git("rm", "--quiet", "--force", "src/version.php")
                    self.git("commit", "--quiet", "--amend", "--no-edit")
                self.assertRejected(reason)
        self.git("switch", "--quiet", self.base)
        self.git("reset", "--quiet", "--hard", start)
        self.prepare(files={"package.json": "{"})
        self.assertRejected("Can't read package.json")
        self.git("tag", "--force", "1.2.0", self.land({"src/a.php": edit(3)}))
        self.prepare()
        self.assertRejected("release/1.2 doesn't contain the last release, 1.2.0")

    def test_a_readme_without_a_blank_line_above_its_versions(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog/fix-a": change_file("Fixed a.")})
        # What sync_readme_changelog.sh makes of a readme.txt with 0, 2 and 1 blank lines there.
        for blank, below in (("", "\n"), ("\n\n", "\n\n"), ("\n", "\n")):
            self.git("switch", "--quiet", self.base)
            self.commit({"readme.txt": lambda text: text[:text.index("== Changelog ==")] + f"== Changelog ==\n{blank}= 1.2.0 - 2026-02-02 =\n{RELEASED}", "src/count": str(len(blank))})
            synced = lambda text: text.replace("tag: 1.2.0", "tag: 1.2.1").replace(f"== Changelog ==\n{blank}", f"== Changelog ==\n\n= 1.2.1 - 2026-02-02 =\n{ENTRY}{below}")
            self.prepare(files={"readme.txt": synced})
            self.assertAccepted()
            self.prepare(files={"readme.txt": lambda text: synced(text).replace(RELEASED, "")})
            self.assertRejected("what preparing 1.2.1 changes: readme.txt")

    def test_preparing_the_first_version_in_a_readme_again(self):
        self.git("tag", "--delete", "1.2.0")
        self.git("switch", "--quiet", self.base)
        self.commit({"readme.txt": lambda text: text[:text.index("= 1.1.0 -")].rstrip("\n") + "\n", "changelog/fix-a": change_file("Fixed a.")})
        same = {name: lambda text: text for name in ("package.json", "plugin.php", "src/version.php")}
        self.prepare("1.2.0", {**same, **{name: replace(RELEASED, ENTRY + RELEASED) for name in ("changelog.txt", "readme.txt")}})
        self.assertAccepted()

    def test_a_readme_without_a_blank_line_between_its_versions(self):
        self.git("tag", "--delete", "1.2.0")
        self.git("switch", "--quiet", self.base)
        self.commit({"readme.txt": replace(f"{RELEASED}\n", RELEASED), "changelog/fix-a": change_file("Fixed a.")})
        same = {name: lambda text: text for name in ("package.json", "plugin.php", "src/version.php")}
        for older, accepted in (("= 1.1.0 - 2026-01-01 =\n* Fix - Earlier.\n", True), ("", False)):
            synced = lambda text: text[:text.index("= 1.2.0 -")] + f"= 1.2.0 - 2026-02-02 =\n{ENTRY}{RELEASED}\n{older}"
            self.prepare("1.2.0", {**same, "changelog.txt": replace(RELEASED, ENTRY + RELEASED), "readme.txt": synced})
            self.assertAccepted() if accepted else self.assertRejected("what preparing 1.2.0 changes: readme.txt")

    def test_version_strings_like_the_release_scripts_read_them(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"package.json": replace('"versionPatterns": [', '"versionPatterns": [{"file": "VERSION", "pattern": "^%s"}, {"file": "plugin.php", "pattern": "* Version:  %s"}, '),
                     "VERSION": "1.2.0\n", "plugin.php": lambda text: text.replace("Version: ", "Version:  ") + " * Version information\n", "changelog/fix-a": change_file("Fixed a.")})
        self.prepare(files={"VERSION": "1.2.1\n"})
        self.assertAccepted()
        self.prepare()
        self.assertRejected("what preparing 1.2.1 changes: VERSION.")
        self.git("switch", "--quiet", self.base)
        self.commit({"plugin.php": lambda text: text + " * Version: 1.1.7\n"})
        self.prepare(files={"VERSION": "1.2.1\n"})
        self.assertRejected("what preparing 1.2.1 changes: plugin.php.")

    def test_an_upgrade_notice_for_the_version(self):
        notice = "== Upgrade Notice ==\n\n= 1.2.1 - 2026-02-01 =\nBack up first.\n"
        self.git("switch", "--quiet", self.base)
        self.commit({"readme.txt": lambda text: text[:text.index("= 1.2.0 -")] + notice, "changelog/fix-a": change_file("Fixed a.")})
        section = f"= 1.2.1 - 2026-02-02 =\n{ENTRY}\n"
        synced = lambda text: text.replace("tag: 1.2.0", "tag: 1.2.1").replace("== Upgrade", f"{section}== Upgrade")
        self.prepare(files={"readme.txt": synced})
        self.assertAccepted()
        self.prepare(files={"readme.txt": lambda text: synced(text).replace(section, "").replace("Back up first.\n", ENTRY)})
        self.assertRejected("doesn't list the same changes")

    def test_paths_that_start_with_a_dot(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"package.json": lambda text: text.replace("src/version.php", "./src/version.php").replace('"woo": {', '"woo": {"mainFile": "./plugin.php", '),
                     "changelog/fix-a": change_file("Fixed a.")})
        self.prepare()
        self.assertAccepted()

    def test_equal_changelog_texts(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog/one": change_file("Fixed a."), "changelog/two": change_file("Fixed a.", "add")})
        self.prepare(changes=(("changelog/one", None), ("changelog/two", None)))
        self.assertAccepted()
        self.release()
        # changelogger only compares new entries with each other.
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog/three": change_file("Fixed a.", "add")})
        add = "* Add - Fixed a.\n"
        for entries, accepted in ((add + ENTRY, True), (ENTRY, False), (ENTRY * 2, False), (add * 2, False)):
            self.prepare(files={
                **{name: lambda text: text for name in ("package.json", "plugin.php", "src/version.php")},
                **{name: replace(ENTRY, entries) for name in ("changelog.txt", "readme.txt")},
            }, changes=(("changelog/three", None),))
            self.assertAccepted() if accepted else self.assertRejected("start with 1.2.1, and list exactly")

    def test_a_placeholder_in_a_change_file(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog/fix.txt": change_file("Fixed since x.x.x."), "changelog/fix": change_file("Kept x.x.x.")})
        self.prepare(entries="* Fix - Fixed since 1.2.1.\n* Fix - Kept x.x.x.\n", changes=(("changelog/fix.txt", None), ("changelog/fix", None)))
        self.assertAccepted()

    def test_a_readme_without_a_synced_changelog(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"package.json": replace("true", "false"), "changelog/fix-a": change_file("Fixed a.")})
        self.prepare()
        self.assertRejected("doesn't list the same changes")
        self.prepare(files={"readme.txt": replace("tag: 1.2.0", "tag: 1.2.1")})
        self.assertAccepted()

    def test_preparing_a_version_again(self):
        self.git("tag", "--delete", "1.2.0")
        self.git("switch", "--quiet", self.base)
        self.commit({"src/a.php": edit(3, "@since x.x.x"), "changelog/fix-a": change_file("Fixed a.")})
        both = {name: lambda text: text.replace("2026-02-02", "2026-02-03").replace(RELEASED, ENTRY + RELEASED) for name in ("changelog.txt", "readme.txt")}
        done = {**both, "src/a.php": replace("x.x.x", "1.2.0")}
        def again(files):
            self.prepare("1.2.0", {**{name: lambda text: text for name in ("package.json", "plugin.php", "src/version.php")}, **files})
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
        self.head_ref = f"prepare/1.2.0-{self.git('rev-parse', self.base)[:12]}"
        self.assertAccepted()
        # changelogger has nothing to do then.
        for content in (replace(ENTRY + RELEASED, RELEASED + ENTRY), lambda text: text.rstrip("\n")):
            self.git("switch", "--quiet", "--force-create", "backport", self.base)
            self.commit({"changelog.txt": content})
            self.assertRejected("changelog.txt can't change")
        self.git("switch", "--quiet", "--force-create", "backport", self.base)
        self.git("commit", "--quiet", "--allow-empty", "--message", "Prepare 1.2.0")
        self.head_ref = f"prepare/1.2.0-{'0' * 12}"
        self.assertRejected("A preparation is one commit on the tip of release/1.2")

    def test_the_first_preparation_of_a_line(self):
        self.git("tag", "--delete", "1.2.0")
        changes = (("changelog/start", None), ("changelog/silent", None))
        for old in ("1.2.0-dev", "1.9.0-dev", "1.1.4", "1.2.0"):
            with self.subTest(old):
                self.git("switch", "--quiet", "--force-create", self.base, "trunk")
                if old != "1.1.4":
                    self.commit({name: replace("1.1.4", old) for name in ("package.json", "plugin.php", "src/version.php")})
                self.prepare("1.2.0", old=old, entries=RELEASED, changes=changes)
                self.assertAccepted()
        readme = prepared(old, "1.2.0", RELEASED, {})["readme.txt"]
        self.prepare("1.2.0", {"readme.txt": lambda text: readme(text).replace("tag: 1.2.0", "tag: 1.1.4")}, old=old, entries=RELEASED, changes=changes)
        self.assertRejected("what preparing 1.2.0 changes: readme.txt")
        self.prepare("1.2.0", {"changelog.txt": lambda text: text}, old=old, entries=RELEASED, changes=changes)
        self.assertRejected("changelog.txt has to start with 1.2.0")
        self.prepare("1.2.0", old=old, entries=RELEASED, changes=changes)
        self.release()
        self.git("switch", "--quiet", self.base)
        self.commit({"package.json": replace("1.2.0", "1.2.0-dev")})
        self.prepare("1.2.0", {"package.json": replace("1.2.0-dev", "1.2.0")}, changes=())
        self.assertRejected("release/1.2 is at 1.2.0-dev, but its changelog.txt already starts with 1.2.0")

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

    def test_a_patch_of_a_line_without_a_release(self):
        self.git("tag", "--delete", "1.2.0")
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog/fix-a": change_file("Fixed a.")})
        self.prepare("1.2.1")
        self.assertRejected("1.2.1 can't be the next release of 1.2, which starts with 1.2.0")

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

    def test_a_preparation_with_a_second_commit(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog/fix-a": change_file("Fixed a.")})
        self.prepare()
        self.commit({"src/b.php": edit(3)})
        self.assertRejected("A preparation is one commit on the tip of release/1.2")

    def test_a_preparation_without_changes(self):
        self.prepare(entries="", changes=())
        self.assertRejected("start with 1.2.1, and list exactly")

    def test_change_files_without_a_single_line(self):
        for name, content in (
            ("odd", change_file("Odd.", "other")),
            ("joined", "Significance: patch\nType: fix\nFixed a.\n"),
            ("long", change_file("One.\nTwo.")),
        ):
            with self.subTest(name):
                self.git("switch", "--quiet", self.base)
                self.commit({f"changelog/{name}": content})
                self.prepare(changes=((f"changelog/{name}", None),))
                self.assertRejected(f"which changelog line changelog/{name} becomes")
                self.git("branch", "--force", self.base, f"{self.base}~1")

    def test_prepare_branches_that_are_not_from_central(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"changelog/fix-a": change_file("Fixed a.")})
        self.prepare()
        for self.head_repo, self.author in (("fork/example", "Bot"), (None, "Bot"), ("woocommerce/example", "User")):
            self.assertRejected("Only central opens pull requests from prepare/ branches")
        self.pick(self.land({"src/a.php": edit(3)}))
        for self.author in ("Bot", "User"):
            for self.head_ref in ("prepare/1.2.1", "prepare/fix", "prepare/1.2.1-0123456789abc"):
                self.assertRejected("For a backport, use another branch name")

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
