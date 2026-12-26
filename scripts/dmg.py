"""Package the signed Electron bundle and Applications shortcut in a Finder-ready DMG."""
from datetime import datetime, timezone
from pathlib import Path
import os
import shutil
import subprocess as sp
import sys
import tempfile
from ds_store import DSStore
from mac_alias import (Alias, VolumeInfo, TargetInfo, ALIAS_NO_CNID,
                       ALIAS_KIND_FILE, ALIAS_FIXED_DISK)

root = Path(__file__).resolve().parent.parent
out = root / 'outputs'
bundle = Path(sys.argv[1]).resolve(strict=True)
arch = sys.argv[2]
if arch not in ('arm64', 'x86_64'):
    raise SystemExit('Unsupported architecture')


def run(*args):
    sp.run(args, check=True)


volume = 'Buffer512'
name = volume + '.app'
archive = f'Buffer512-macOS-{arch}.dmg'


def build_image(image, destination):
    (image / 'Applications').symlink_to('/Applications')
    background = image / '.background.tiff'
    shutil.copyfile(root / 'assets/dmg-background.tiff', background)
    # Resolve by volume and path, never by the staging folder's inode on the build Mac.
    created = datetime.fromtimestamp(background.stat().st_birthtime, timezone.utc)
    alias = Alias(
        volume=VolumeInfo(volume, datetime.now(timezone.utc), b'H+', ALIAS_FIXED_DISK,
                          0, bytes(2), posix_path='/Volumes/' + volume),
        target=TargetInfo(ALIAS_KIND_FILE, background.name, 2, ALIAS_NO_CNID, created,
                          bytes(4), bytes(4), folder_name=volume,
                          carbon_path=volume + ':' + background.name,
                          posix_path='/' + background.name))
    with DSStore.open(str(image / '.DS_Store'), 'w+') as store:
        store['.']['vSrn'] = ('long', 1)
        store['.']['bwsp'] = dict(WindowBounds='{{200, 180}, {640, 360}}', ShowStatusBar=False,
                                  ContainerShowSidebar=False, PreviewPaneVisibility=False, SidebarWidth=0,
                                  ShowTabView=False, ShowToolbar=False, ShowPathbar=False, ShowSidebar=False)
        store['.']['icvp'] = dict(viewOptionsVersion=1, backgroundType=2,
                                  backgroundImageAlias=alias.to_bytes(), backgroundColorRed=0.07,
                                  backgroundColorGreen=0.11, backgroundColorBlue=0.14,
                                  gridOffsetX=0., gridOffsetY=0., gridSpacing=100., arrangeBy='none',
                                  showIconPreview=True, showItemInfo=False, labelOnBottom=True,
                                  textSize=14., iconSize=104., scrollPositionX=0., scrollPositionY=0.)
        store['.']['icvl'] = ('type', b'icnv')
        store[name]['Iloc'] = (150, 170)
        store['Applications']['Iloc'] = (490, 170)
    # makehybrid writes FinderInfo inside signed Electron helpers. Copy the
    # staged tree into a normal HFS+ volume, keeping layout data in .DS_Store.
    run('hdiutil', 'create', '-srcfolder', image, '-fs', 'HFS+',
        '-volname', volume, '-format', 'UDZO', destination)
    run('hdiutil', 'verify', '-quiet', destination)


with tempfile.TemporaryDirectory(dir=out, prefix='dmg-') as stage:
    image = Path(stage) / 'image'
    image.mkdir()
    run('ditto', bundle, image / name)
    run('codesign', '--verify', '--strict', '--deep', image / name)
    build_image(image, Path(stage) / archive)
    os.replace(Path(stage) / archive, out / archive)
print(out / archive)
