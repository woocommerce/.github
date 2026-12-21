import json
import os
from pathlib import Path
import subprocess
import textwrap
import unittest
from unittest.mock import mock_open, patch


# Run the same standalone Python step as the ruleset, without contacting GitHub.
WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/guard-github-changes.yml"
SCRIPT = textwrap.dedent(WORKFLOW.read_text().split("run: |\n", 1)[1])


class GuardTest(unittest.TestCase):
    def setUp(self):
        self.pr = {
            "number": 42, "state": "open", "user": {"login": "author", "id": 12},
            "head": {"repo": {"id": 2}, "sha": "original"},
            "base": {"repo": {"id": 1}, "ref": "trunk", "sha": "base"},
        }
        self.permission = "read"
        self.author_id = 12
        self.sender = self.pr["user"]
        self.sender_permission = "write"
        self.files = [{"filename": ".github/workflows/build.yml", "status": "modified"}]
        self.count = None
        self.writes = []

    def github(self, command):
        _, _, url, _, method, *args = command
        if method != "GET":
            self.writes.append((method, url, args[-1]))
            return "{}"
        if url == "repos/org/project/collaborators/author/permission":
            return json.dumps({"permission": self.permission, "user": {"id": self.author_id}})
        if url == "repos/org/project/collaborators/pusher/permission":
            return json.dumps({"permission": self.sender_permission, "user": {"id": 34}})
        if url == "repos/org/project/pulls/42":
            count = len(self.files) if self.count is None else self.count
            return json.dumps(dict(self.pr, changed_files=count))
        if url.startswith("repos/org/project/pulls/42/files?"):
            start = (int(url.split("page=")[-1]) - 1) * 100
            return json.dumps(self.files[start:start + 100])
        self.fail(url)

    def check(self):
        event = json.dumps({"pull_request": self.pr, "sender": self.sender})
        env = {"GITHUB_EVENT_PATH": "event.json", "GITHUB_REPOSITORY": "org/project"}
        with (
            patch.dict(os.environ, env, clear=True),
            patch("builtins.open", mock_open(read_data=event)),
            patch.object(subprocess, "check_output", side_effect=self.github),
            self.assertRaises(SystemExit) as exit,
        ):
            exec(SCRIPT, {})
        return exit.exception.code

    def test_allowed_changes(self):
        for permission in ("write", "admin"):
            self.permission = permission
            self.assertEqual(self.check(), 0)
        self.permission = "read"
        self.files = [
            {"filename": "docs/.github/example", "status": "added"},
            {"filename": "src/CODEOWNERS", "status": "modified"},
            {"filename": "docs/CODEOWNERS.md", "status": "added"},
        ]
        self.assertEqual(self.check(), 0)
        self.pr["head"]["repo"] = self.pr["base"]["repo"]
        self.files = [{"filename": ".github/CODEOWNERS", "status": "modified"}]
        self.assertEqual(self.check(), 0)
        self.assertFalse(self.writes)

    def test_fork_exemption_requires_both_writers(self):
        self.sender = {"login": "pusher", "id": 34}
        self.permission = "write"
        self.assertEqual(self.check(), 0)
        self.assertFalse(self.writes)
        for author, sender in (("write", "read"), ("read", "write")):
            with self.subTest(author=author, sender=sender):
                self.permission, self.sender_permission = author, sender
                self.writes.clear()
                self.assertNotEqual(self.check(), 0)
                self.assertIn(("PATCH", "repos/org/project/pulls/42", "state=closed"), self.writes)

    def test_unverified_sender_blocks_without_closing(self):
        self.permission = "write"
        for self.sender in (None, {"login": "pusher", "id": 99}):
            self.assertNotEqual(self.check(), 0)
        self.assertFalse(self.writes)

    def test_protected_paths_across_pages(self):
        for change in (
            {"filename": ".github/CODEOWNERS", "status": "removed"},
            {"filename": "CODEOWNERS", "status": "modified"},
            {"filename": "docs/CODEOWNERS", "status": "removed"},
            {"filename": "docs/CODEOWNERS", "status": "renamed", "previous_filename": "owners"},
            {"filename": "owners", "status": "renamed", "previous_filename": "CODEOWNERS"},
            {"filename": ".github/actions/setup/action.yml", "status": "added"},
            {"filename": ".github/a", "status": "renamed", "previous_filename": "a"},
            {"filename": "a", "status": "renamed", "previous_filename": ".github/a"},
            {"filename": ".github", "status": "added"},
            {"filename": "a", "status": "renamed", "previous_filename": ".github"},
            {"filename": ".GitHub/CODEOWNERS", "status": "added"},
            {"filename": "codeowners", "status": "added"},
            {"filename": "owners", "status": "renamed", "previous_filename": "Docs/CodeOwners"},
        ):
            for position in (0, 100):
                with self.subTest(change=change, position=position):
                    self.writes.clear()
                    self.files = [{"filename": str(i), "status": "modified"} for i in range(100)]
                    self.files.insert(position, change)
                    self.assertNotEqual(self.check(), 0)
                    comment, close = self.writes
                    self.assertEqual(comment[:2], ("POST", "repos/org/project/issues/42/comments"))
                    self.assertIn("new PR", comment[2])
                    self.assertNotIn("reopen", comment[2].lower())
                    self.assertEqual(close, ("PATCH", "repos/org/project/pulls/42", "state=closed"))

    def test_file_list_limit(self):
        self.files = [{"filename": str(i), "status": "modified"} for i in range(3000)]
        self.assertEqual(self.check(), 0)
        self.files.append({"filename": "extra", "status": "added"})
        self.assertIn("3,000", str(self.check()))
        self.assertFalse(self.writes)

    def test_block_without_writing(self):
        self.count = 2
        self.assertIn("Incomplete file list", self.check())
        self.permission = "unknown"
        self.count = None
        self.assertIn("Unknown contributor permission", self.check())
        self.permission = "write"
        self.author_id = 99
        self.assertIn("identity", self.check())
        self.assertFalse(self.writes)

    def test_closed_pr_is_left_alone(self):
        self.pr["state"] = "closed"
        self.assertNotEqual(self.check(), 0)
        self.assertFalse(self.writes)

    def test_missing_source_or_failed_lookup_never_closes(self):
        with patch.object(self, "github", side_effect=subprocess.CalledProcessError(1, "gh")):
            self.assertNotEqual(self.check(), 0)
        self.pr["head"]["repo"] = None
        self.assertNotEqual(self.check(), 0)
        self.pr["head"]["repo"] = self.pr["base"]["repo"] = {"id": None}
        self.assertNotEqual(self.check(), 0)
        self.assertFalse(self.writes)

    def test_unstable_base_fails_without_writes(self):
        original = self.github

        def advance_each_time(command):
            result = original(command)
            if "/files?" in command[2]:
                self.pr["base"]["sha"] += "-next"
            return result

        self.github = advance_each_time
        self.assertNotEqual(self.check(), 0)
        self.assertFalse(self.writes)

    def test_refresh_diff_when_base_advances(self):
        original = self.github

        def advance_base(command):
            result = original(command)
            if "/files?" in command[2]:
                self.pr["base"]["sha"] = "advanced"
                self.files = [{"filename": "README.md", "status": "modified"}]
            return result

        self.github = advance_base
        self.assertEqual(self.check(), 0)
        self.assertFalse(self.writes)

    def test_revision_changes_before_closure(self):
        original = self.github

        def push_after_comment(command):
            result = original(command)
            if self.writes:
                self.pr[side]["sha"] = "updated"
            return result

        self.github = push_after_comment
        for side in ("head", "base"):
            self.writes.clear()
            self.assertNotEqual(self.check(), 0)
            self.assertEqual([method for method, _, _ in self.writes], ["POST"])


if __name__ == "__main__":
    unittest.main()
