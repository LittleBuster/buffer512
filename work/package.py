"""Build a single-architecture macOS app with its matching standalone Node distribution."""
from pathlib import Path
import os
import plistlib
import re
import shutil
import struct
import subprocess as sp
import sys
import tempfile

work = Path(__file__).resolve().parent
root = work.parent
out = root / 'outputs'
version = (root / 'VERSION').read_text().strip()
if not re.fullmatch(r'\d+\.\d+\.\d+', version):
    raise SystemExit('Expected a three-part release number in VERSION')
arch = sys.argv[2] if len(sys.argv) > 2 else os.getenv('MAC_ARCH') or os.uname().machine
if arch not in ('arm64', 'x86_64'):
    raise SystemExit('Expected arm64 or x86_64 for the macOS package')
node = Path(sys.argv[1]).resolve(strict=True)
license_file = node.parent.parent / 'LICENSE'
if not license_file.is_file():
    raise SystemExit('The official Node.js distribution must include a LICENSE next to bin/')


def run(*args):
    sp.run(args, check=True)


def minimum(binary):
    slices = sp.check_output(['lipo', '-archs', binary], text=True).split()
    if slices != [arch]:
        raise SystemExit(f'{binary.name} must be {arch}, found {" ".join(slices)}')
    loads = sp.check_output(['otool', '-arch', arch, '-L', binary], text=True)
    for line in loads.splitlines()[1:]:
        dep = line.split(' (compatibility')[0].strip()
        if not dep.startswith(('/System/Library/', '/usr/lib/')):
            raise SystemExit(f'{binary.name} has an external dependency {dep}')
    commands = sp.check_output(['otool', '-arch', arch, '-l', binary], text=True)
    match = re.search(r'\bminos\s+([0-9.]+)', commands)
    if not match:
        raise SystemExit(f'Cannot determine deployment target for {binary.name}')
    return tuple(map(int, match[1].split('.')))


def chunk(kind, data):
    return struct.pack('>4sI', kind.encode(), len(data) + 8) + data


def write_icon(target):
    spec = [('icp4','16'), ('ic11','16@2x'), ('icp5','32'), ('ic12','32@2x'),
            ('ic07','128'), ('ic13','128@2x'), ('ic08','256'), ('ic14','256@2x'),
            ('ic09','512'), ('ic10','512@2x')]
    source = work / 'Clip.iconset'
    icons = b''.join(chunk(kind, (source / f"icon_{n.split('@')[0]}x{n}.png").read_bytes())
                     for kind, n in spec)
    target.write_bytes(chunk('icns', icons))


name = 'Буфер 512.app'
archive = f'Clip512-macOS-{arch}.zip'
with tempfile.TemporaryDirectory(dir=work, prefix='mac-build-') as stage:
    bundle = Path(stage) / name
    contents = bundle / 'Contents'
    binaries = contents / 'MacOS'
    resources = contents / 'Resources'
    binaries.mkdir(parents=True)
    (resources / 'Licenses').mkdir(parents=True)
    shutil.copyfile(license_file, resources / 'Licenses' / 'Node.js.txt')
    shutil.copyfile(out / 'clip512.cjs', resources / 'clip512.cjs')
    write_icon(resources / 'Clip.icns')
    shutil.copy(node, binaries / 'node')
    shutil.copy(work / 'Clip512', binaries / 'Clip512')
    min_os = '.'.join(map(str, max(minimum(binaries / n) for n in ('node', 'Clip512'))))
    print(f'Clip512 {version} · {arch} · macOS {min_os}+', flush=True)
    info = dict(CFBundleName='Буфер 512', CFBundleDisplayName='Буфер 512',
                CFBundleDevelopmentRegion='ru', CFBundleExecutable='Clip512',
                CFBundleIdentifier='local.clip512.desktop', CFBundleInfoDictionaryVersion='6.0',
                CFBundlePackageType='APPL', CFBundleVersion=version, CFBundleShortVersionString=version,
                CFBundleIconFile='Clip.icns', LSMinimumSystemVersion=min_os, NSHighResolutionCapable=True,
                NSPrincipalClass='NSApplication', LSApplicationCategoryType='public.app-category.developer-tools',
                NSPasteboardUsageDescription='Для явной передачи кода приложение читает и записывает части текста через буфер обмена.')
    (contents / 'Info.plist').write_bytes(plistlib.dumps(info))
    run('plutil', '-lint', contents / 'Info.plist')
    run('codesign', '--force', '--sign', '-', '--timestamp=none', binaries / 'node')
    run('codesign', '--force', '--sign', '-', '--timestamp=none', bundle)
    run('codesign', '--verify', '--deep', '--strict', bundle)
    run('env', '-i', 'PATH=/usr/bin:/bin', 'HOME=' + stage, binaries / 'node',
        resources / 'clip512.cjs', '--self-test')
    run('ditto', '-c', '-k', '--norsrc', '--noextattr', '--keepParent', bundle, Path(stage) / archive)
    if (work / name).exists():
        shutil.rmtree(work / name)
    bundle.rename(work / name)
    os.replace(Path(stage) / archive, out / archive)
