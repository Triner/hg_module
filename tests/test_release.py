import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import zipfile


ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location('build_release', ROOT / 'scripts' / 'build_release.py')
BUILD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BUILD)


class ReleaseTests(unittest.TestCase):
    def test_package_is_reproducible_and_descriptor_matches_actual_files(self):
        with tempfile.TemporaryDirectory() as directory:
            first = BUILD.build(ROOT, Path(directory) / 'first', 'Triner/hg_module')
            second = BUILD.build(ROOT, Path(directory) / 'second', 'Triner/hg_module')
            self.assertEqual(first, second)
            package = next((Path(directory) / 'first').glob('*.zip'))
            self.assertEqual(hashlib.sha256(package.read_bytes()).hexdigest(), first['sha256'])
            self.assertEqual(package.stat().st_size, first['size'])
            self.assertEqual(package.read_bytes(), (package.parent / 'hongguo-module.zip').read_bytes())
            with zipfile.ZipFile(package) as archive:
                self.assertEqual(set(archive.namelist()), set(first['files']))
                for name, digest in first['files'].items():
                    self.assertEqual(hashlib.sha256(archive.read(name)).hexdigest(), digest)
                    self.assertEqual(archive.read(name), (ROOT / name).read_bytes())
                self.assertEqual(json.loads(archive.read('manifest.json'))['version'], first['version'])
            self.assertTrue(first['url'].startswith('https://github.com/Triner/hg_module/releases/download/'))

    def test_repository_cannot_escape_the_github_release_path(self):
        with tempfile.TemporaryDirectory() as directory:
            for repository in ['https://example.com/repo', '../hg_module', 'Triner/hg_module/extra']:
                with self.assertRaises(ValueError):
                    BUILD.build(ROOT, Path(directory), repository)


if __name__ == '__main__':
    unittest.main()
