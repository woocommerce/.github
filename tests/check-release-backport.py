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
SILENT = "Significance: patch\nType: fix\nComment: Not for users.\n"


def edit(line, text="changed"):
    return lambda content: content.replace(f"line {line}\n", f"{text}\n")


def replace(old, new):
    return lambda content: content.replace(old, new)


def change_file(text, kind="fix"):
    return f"Significance: patch\nType: {kind}\n\n{text}\n"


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
            "changelog/start": change_file("Released change."),
            "changelog.txt": "*** Changelog ***\n\n= 1.1.0 - 2026-01-01 =\n* Fix - Earlier.\n",
            "readme.txt": "=== Plugin ===\n\n== Changelog ==\n\n= 1.1.0 - 2026-01-01 =\n* Fix - Earlier.\n",
        })
        git(cls.template, "switch", "--quiet", "--create", "release/1.2.0")
        section = replace("= 1.1.0", f"= 1.2.0 - 2026-02-02 =\n{RELEASED}\n= 1.1.0")
        commit(cls.template, "Prepare 1.2.0", {"changelog/start": None, "changelog/silent": None, "changelog.txt": section, "readme.txt": section})

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.temp = Path(temporary.name)
        self.repo = self.temp / "repo"
        shutil.copytree(self.template, self.repo)
        self.base = "release/1.2.0"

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

    def check(self, head="backport", event_head=None):
        origin, checkout, event = self.temp / "origin", self.temp / "checkout", self.temp / "event.json"
        if not origin.exists():
            git(self.temp, "init", "--quiet", "--bare", str(origin))
        self.git("push", "--quiet", "--force", str(origin), "refs/heads/trunk", "refs/heads/release/*:refs/heads/release/*",
                 f"{head}:refs/pull/7/head")
        if not checkout.exists():
            git(self.temp, "clone", "--quiet", "--branch=trunk", str(origin), str(checkout))
        sha = event_head or self.git("rev-parse", head)
        event.write_text(json.dumps({"pull_request": {"number": 7, "base": {"ref": self.base}, "head": {"sha": sha}}}))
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

    def test_changelog_entries(self):
        landed = self.land({"src/a.php": edit(3), "changelog/fix-a": change_file("Fixed a.")})
        entry = "* Fix - Fixed a.\n"
        added = {name: replace(RELEASED, RELEASED + entry) for name in ("changelog.txt", "readme.txt")}
        self.pick(landed, files=added)
        self.assertAccepted()
        self.pick(landed, files={name: replace(RELEASED, entry + RELEASED) for name in added})
        self.assertAccepted()

        self.pick(landed)
        self.assertRejected("Add this line to 1.2.0's section of changelog.txt: * Fix - Fixed a.")
        for reason, files in (
            ("1.2.0's section of readme.txt", {"readme.txt": lambda text: text}),
            ("1.2.0's section of changelog.txt", {"changelog.txt": replace("* Fix - Earlier.\n", "* Fix - Earlier.\n" + entry)}),
            ("change: changelog.txt.", {"changelog.txt": replace(RELEASED, RELEASED + entry + entry)}),
            ("change: readme.txt.", {"readme.txt": replace(RELEASED, entry)}),
            ("change: changelog/fix-a.", {"changelog/fix-a": None}),
        ):
            with self.subTest(reason):
                self.pick(landed, files={**added, **files})
                self.assertRejected(reason)

        self.pick(landed, files=added)
        (self.repo / "changelog.txt").chmod(0o755)
        self.commit({})
        self.assertRejected("change: changelog.txt.")

    def test_equal_changelog_entries(self):
        self.pick(self.land({f"changelog/{name}": change_file("Fixed a.") for name in ("one", "two")}),
                  files={name: replace(RELEASED, RELEASED + "* Fix - Fixed a.\n") for name in ("changelog.txt", "readme.txt")})
        self.assertAccepted()
        landed = self.land({"changelog/again": change_file("Released change.")})
        self.pick(landed)
        self.assertAccepted()
        self.pick(landed, files={"changelog.txt": replace(RELEASED, RELEASED * 2)})
        self.assertRejected("change: changelog.txt.")

    def test_a_changelog_label_from_the_same_commit(self):
        self.pick(self.land({"composer.json": replace('"Fix"', '"Fixed"'), "changelog/fix-a": change_file("Fixed a.")}))
        self.assertRejected("changelog.txt: * Fixed - Fixed a.")

    def test_a_readme_without_the_release_section(self):
        self.git("switch", "--quiet", self.base)
        self.commit({"readme.txt": "=== Plugin ===\n"})
        self.pick(self.land({"changelog/add-a": change_file("Added a.", "add")}),
                  files={"changelog.txt": replace(RELEASED, RELEASED + "* Add - Added a.\n")})
        self.assertAccepted()

    def test_change_files_without_a_single_line(self):
        self.pick(self.land({"changelog/quiet": SILENT}))
        self.assertAccepted()
        self.pick(self.land({"changelog/odd": change_file("Odd.", "other")}))
        self.assertRejected("which changelog line changelog/odd becomes")
        self.pick(self.land({"changelog/crlf": change_file("Fixed a.").replace("\n", "\r\n")}))
        self.assertRejected("which changelog line changelog/crlf becomes")
        self.pick(self.land({"changelog/joined": "Significance: patch\nType: fix\nFixed a.\n"}))
        self.assertRejected("which changelog line changelog/joined becomes")
        self.pick(self.land({"changelog/long": change_file("One.\nTwo.")}))
        self.assertRejected("which changelog line changelog/long becomes")

    def test_a_later_edit_to_a_change_file(self):
        self.pick(self.land({"changelog/fix-a": change_file("Fixed a.")}))
        self.release()
        self.pick(self.land({"changelog/fix-a": change_file("Fixed a and b.")}))
        self.assertRejected("changelog/fix-a is already on release/1.2.0")

    def test_a_revert_of_a_change_in_the_release_changelog(self):
        self.land({"changelog/start": None, "changelog/renamed": change_file("Released change."), "changelog/later": change_file("Later.")})
        self.pick(self.land({"src/a.php": edit(3), "changelog/renamed": None}))
        self.assertRejected("removes changelog/renamed, but its line is already in 1.2.0's changelog")
        # The release has no line for these.
        self.pick(self.land({"src/b.php": edit(3), "changelog/later": None, "changelog/silent": None}))
        self.assertAccepted()

    def test_version_placeholders(self):
        since = "@since x.x.x"
        landed = self.land({"src/a.php": edit(3, f"{since}\n@version x.x.x"), "tests/a.php": since, "docs.md": since, "package.json": since})
        self.pick(landed)
        self.assertRejected("Replace x.x.x with 1.2.0 in: src/a.php.")
        self.pick(landed, files={"src/a.php": replace(since, "@since 1.2.0")})
        self.assertRejected("Replace x.x.x with 1.2.0 in: src/a.php.")
        self.pick(landed, files={"src/a.php": replace("x.x.x", "1.2.0")})
        self.assertAccepted()
        self.pick(landed, files={"src/a.php": replace("x.x.x", "1.3.0")})
        self.assertRejected("change: src/a.php.")

    def test_other_base_branches(self):
        self.pick(self.land({"src/a.php": edit(3)}))
        self.git("branch", "release/next", self.base)
        for self.base in ("trunk", "release/next"):
            self.assertRejected("into a release/X.Y.Z branch")

    def test_file_names_that_look_like_workflow_commands(self):
        self.pick(self.land({"src/a.php": edit(3)}), files={"src/x\n::stop-commands::x%0A": "extra\n"})
        self.assertRejected("src/x%0A::stop-commands::x%250A")


if __name__ == "__main__":
    unittest.main()
