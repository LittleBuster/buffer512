import unittest

from check_glibc import check_versions


REPORT = """Version definition section '.gnu.version_d' contains 1 entry:
  000000: Rev: 1  Flags: none  Index: 2  Cnt: 1  Name: GLIBC_2.40

Version needs section '.gnu.version_r' contains 2 entries:
  000000: Version: 1  File: libstdc++.so.6  Cnt: 1
  0x0010:   Name: GLIBCXX_3.4.21  Flags: none  Version: 5
  0x0020: Version: 1  File: libc.so.6  Cnt: 3
  0x0030:   Name: GLIBC_2.31  Flags: none  Version: 4
  0x0040:   Name: GLIBC_2.9  Flags: none  Version: 3
  0x0050:   Name: GLIBC_2.2.5  Flags: none  Version: 2
"""


class GlibcTest(unittest.TestCase):
    def test_numeric_limit(self):
        self.assertEqual(check_versions(REPORT), "GLIBC_2.31")

    def test_newer_launcher(self):
        report = REPORT.replace("2.31", "2.34").replace("2.9", "2.33")
        with self.assertRaisesRegex(ValueError, "requires GLIBC_2.34"):
            check_versions(report)

    def test_unverified_abi(self):
        for report in ("", REPORT.replace("2.31", "ABI_DT_RELR")):
            with self.assertRaises(ValueError):
                check_versions(report)


if __name__ == "__main__":
    unittest.main()
