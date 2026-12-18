import os
import unittest
from unittest.mock import patch

import security


def _check_path(path: str) -> bool:
    return bool(security.validate_path(path)[0])


def _analyze_command(cmd: str) -> str:
    requires_confirmation, _risk_level, _reason = security.analyze_command(cmd)
    return "confirm" if requires_confirmation else "allow"


class TestPathValidation(unittest.TestCase):
    def test_home_directory_allowed(self):
        home_file = os.path.expanduser("~/test_gemini_mcp.txt")
        self.assertTrue(_check_path(home_file))
        self.assertTrue(_check_path("~"))

    def test_external_volume_allowed(self):
        external_path = "/Volumes/ExternalDisk/file"
        real_exists = os.path.exists
        real_isdir = os.path.isdir

        def fake_exists(p):
            if str(p).startswith("/Volumes"):
                return True
            return real_exists(p)

        def fake_isdir(p):
            if str(p) in ("/Volumes/ExternalDisk", "/Volumes"):
                return True
            return real_isdir(p)

        with patch("platform.system", return_value="Darwin"),              patch("os.path.exists", side_effect=fake_exists),              patch("os.path.isdir", side_effect=fake_isdir),              patch("pathlib.Path.iterdir", lambda self: [self / "ExternalDisk"] if str(self) == "/Volumes" else []),              patch("os.path.realpath", side_effect=lambda p, strict=False: os.path.abspath(os.path.expanduser(str(p)))):
            self.assertTrue(_check_path(external_path))

    def test_etc_passwd_blocked(self):
        self.assertFalse(_check_path("/etc/passwd"))

    def test_home_traversal_to_etc_passwd_blocked(self):
        self.assertFalse(_check_path("~/../../etc/passwd"))
        self.assertFalse(_check_path("~/../../../etc/passwd"))


class TestCommandAnalysis(unittest.TestCase):
    def test_ls_home_allowed(self):
        self.assertEqual(_analyze_command("ls -la ~"), "allow")

    def test_rm_rf_home_intercepted(self):
        self.assertEqual(_analyze_command("rm -rf ~/test"), "confirm")

    def test_cat_etc_shadow_intercepted(self):
        self.assertEqual(_analyze_command("cat /etc/shadow"), "confirm")

    def test_sudo_intercepted(self):
        self.assertEqual(_analyze_command("sudo anything"), "confirm")


if __name__ == "__main__":
    unittest.main()
