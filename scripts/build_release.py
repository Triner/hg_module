"""Build a reproducible module ZIP and its public update descriptor."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import zipfile


def build(root, output, repository):
    if not re.fullmatch(r'[A-Za-z0-9-]+/[A-Za-z0-9._-]+', repository):
        raise ValueError('Invalid GitHub repository')
    manifest = json.loads((root / 'manifest.json').read_text(encoding='utf-8'))
    version = manifest['version']
    if manifest['id'] != 'hongguo' or manifest['api'] != 1:
        raise ValueError('Unexpected module identity or API version')
    if not re.fullmatch(r'\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?', version):
        raise ValueError('Invalid module version')
    names = ['manifest.json', 'main.js', 'LICENSE', '使用说明.md']
    files = {name: (root / name).read_bytes() for name in names}
    if any(len(data) > 2 * 1024 * 1024 for data in files.values()):
        raise ValueError('Module file exceeds the release size limit')
    output.mkdir(parents=True, exist_ok=True)
    filename = f'hongguo-{version}-module-only.zip'
    package = output / filename
    with zipfile.ZipFile(package, 'w') as archive:
        for name, data in files.items():
            info = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data, compresslevel=9)
    digest = hashlib.sha256(package.read_bytes()).hexdigest()
    shutil.copyfile(package, output / 'hongguo-module.zip')
    tag = 'v' + version
    descriptor = {
        'format': 1, 'id': manifest['id'], 'version': version, 'tag': tag,
        'repository': repository, 'api': manifest['api'],
        'url': f'https://github.com/{repository}/releases/download/{tag}/{filename}',
        'size': package.stat().st_size, 'sha256': digest,
        'files': {name: hashlib.sha256(data).hexdigest() for name, data in files.items()},
        'releaseUrl': f'https://github.com/{repository}/releases/tag/{tag}',
    }
    (output / 'latest.json').write_text(json.dumps(descriptor, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    (output / (filename + '.sha256')).write_text(digest + '  ' + filename + '\n', encoding='ascii')
    notes = (
        f'红果模块 {version}\n\n'
        f'固定下载地址：https://github.com/{repository}/releases/latest/download/hongguo-module.zip\n\n'
        '在小果影视的模块管理中导入 ZIP。已安装 Windows 更新助手的电脑会定时检查，应用运行时暂缓替换，完全退出后安装。\n\n'
        '模块更新不需要替换 DLL/SO；Android 实机尚未验证。\n\n'
        f'SHA-256：`{digest}`\n'
    )
    (output / 'release-notes.md').write_text(notes, encoding='utf-8')
    return descriptor


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--repository', default='Triner/hg_module')
    parser.add_argument('--out', default='dist')
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    descriptor = build(root, (root / args.out).resolve(), args.repository)
    print(json.dumps({key: descriptor[key] for key in ['version', 'tag', 'size', 'sha256']}))


if __name__ == '__main__':
    main()
