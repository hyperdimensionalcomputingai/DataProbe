#!/usr/bin/env python3
"""Build native installers, verify their contents, and generate per-build download docs."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
if sys.version_info < (3, 12):
    sys.exit('Desktop release tooling requires Python 3.12+. Select that interpreter and retry.')
import tomllib

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / 'apps/desktop/src-tauri/tauri.conf.json'
# Target -> (platform label, Tauri bundles, installer file-name platform).
TARGETS = {
    'aarch64-apple-darwin': ('macOS Apple Silicon', 'dmg', 'macos-arm64'),
    'x86_64-pc-windows-msvc': ('Windows x64', 'nsis', 'windows-x64'),
    'x86_64-unknown-linux-gnu': ('Linux x64', 'appimage,deb', 'linux-x64'),
}


def run(args, **options):
    """Resolve Windows command shims as well as native executables; never invoke a shell."""
    executable = shutil.which(str(args[0])) or str(args[0])
    return subprocess.run([executable, *map(str, args[1:])], cwd=ROOT, check=True, **options)


def metadata():
    """Keep npm, Cargo and Tauri versions in agreement before producing a build."""
    package = json.loads((ROOT/'package.json').read_text())
    config = json.loads(CONFIG.read_text())
    cargo = tomllib.loads((CONFIG.parent/'Cargo.toml').read_text())['package']
    lock = json.loads((ROOT/'package-lock.json').read_text())
    version = package['version']
    rust_lock = tomllib.loads((ROOT/'Cargo.lock').read_text())
    assert next(p['version'] for p in rust_lock['package'] if p['name']==cargo['name']) == version, 'Desktop Cargo lock version differs'
    assert re.fullmatch(r'\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?', version), 'Use a SemVer desktop version'
    assert config['version'] == cargo['version'] == lock['version'] == lock['packages']['']['version'] == version, 'Desktop versions differ; update npm, npm lock, desktop Cargo and Tauri together'
    for icon in config['bundle']['icon']:
        assert (CONFIG.parent/icon).is_file(), f'Missing installer icon: {icon}'
    return config, cargo, version


def next_minor(version):
    major, minor, _ = map(int, version.split('.'))
    return f'{major}.{minor+1}.0'


def bump():
    """Move every app version string to the next minor release; returns the new version."""
    _, _, current = metadata()
    new = next_minor(current)
    old = re.escape(current)
    crates = rf'(name = "dataprobe-[a-z]+"\nversion = )"{old}"'
    # (file, pattern, replacement, expected matches): a count mismatch means a version string moved.
    edits = [
        ('package.json', rf'^(  "version": )"{old}"', rf'\1"{new}"', 1),
        ('package-lock.json', rf'("name": "dataprobe",\n\s*"version": )"{old}"', rf'\1"{new}"', 2),
        ('apps/desktop/src-tauri/tauri.conf.json', rf'^(  "version": )"{old}"', rf'\1"{new}"', 1),
        ('apps/desktop/src-tauri/Cargo.toml', crates, rf'\1"{new}"', 1),
        ('crates/dataprobe-core/Cargo.toml', crates, rf'\1"{new}"', 1),
        ('crates/dataprobe-server/Cargo.toml', crates, rf'\1"{new}"', 1),
        ('Cargo.lock', crates, rf'\1"{new}"', 3),
        ('packages/app/ProbeApp.tsx', rf'(const APP_VERSION = )"{old}"', rf'\1"{new}"', 1),
        ('README.md', rf'DataProbe-{old}-', f'DataProbe-{new}-', 1),
        ('docs/install-dataprobe.md', rf'DataProbe-{old}-', f'DataProbe-{new}-', 1),
    ]
    for path, pattern, replacement, expected in edits:
        file = ROOT/path
        text, count = re.subn(pattern, replacement, file.read_text(), flags=re.M)
        assert count == expected, f'{path}: expected {expected} version strings, found {count}'
        file.write_text(text)
    assert metadata()[2] == new
    return new


def prepare():
    """Prepare distributable backend resources without creating an installation or secrets."""
    metadata()
    if (ROOT/'scripts/runtime.py').exists():
        import runtime
        runtime.RUNTIME.mkdir(exist_ok=True)
        runtime.bundle()
        assert not (runtime.RUNTIME/'backend-bundle/.runtime').exists()
        assert not (runtime.RUNTIME/'backend-bundle/.env').exists()


def asset_name(product, version, target, extension):
    """Readable, versioned download names, such as DataProbe-0.1.0-macos-arm64.dmg."""
    suffix = '-setup.exe' if extension == '.exe' else extension
    return f"{product.replace(' ', '-')}-{version}-{TARGETS[target][2]}{suffix}"


def release_tag(ref, version):
    """Return the tag and whether it is a release candidate; it must match the app version."""
    tag = ref.removeprefix('refs/tags/')
    prerelease = re.fullmatch(rf'v{re.escape(version)}-rc\.\d+', tag) is not None
    assert ref.startswith('refs/tags/') and (tag == f'v{version}' or prerelease), 'Release tag must be vX.Y.Z or vX.Y.Z-rc.N for the app version'
    return tag, prerelease


def output(target):
    return ROOT/'target'/target/'release'


def binary(target):
    _, cargo, _ = metadata()
    return output(target)/(cargo['name'] + ('.exe' if 'windows' in target else ''))


def self_test(executable, target):
    """Exercise the actual desktop executable without touching the user's workspace."""
    # macOS rejects executable paths containing symlinks, including /var -> /private/var.
    executable = Path(executable).resolve(strict=True)
    try:
        result = run([executable, '--self-test'], capture_output=True, text=True)
    except subprocess.CalledProcessError as error:
        raise RuntimeError(f'Desktop self-test failed: {error.stdout} {error.stderr}') from error
    assert 'DESKTOP_SELF_TEST_OK' in result.stdout, result.stdout + result.stderr
    assert ('aarch64' if target.startswith('aarch64') else 'x86_64') in result.stdout, 'Native executable architecture differs from target'
    print(result.stdout.strip())


def verify_packages(target):
    """Inspect and smoke-test the produced native package, rather than only a source build."""
    config, cargo, _ = metadata()
    release = output(target)
    if 'apple' in target:
        dmg = next((release/'bundle/dmg').glob('*.dmg'))
        run(['hdiutil', 'verify', dmg], stdout=subprocess.DEVNULL)
        with tempfile.TemporaryDirectory(prefix='desktop-dmg-') as mount:
            run(['hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', mount, dmg], stdout=subprocess.DEVNULL)
            try:
                installed = Path(mount)/f"{config['productName']}.app/Contents/MacOS/{cargo['name']}"
                run(['codesign', '--verify', '--deep', '--strict', installed.parents[2]])
                self_test(installed, target)
            finally:
                run(['hdiutil', 'detach', mount], stdout=subprocess.DEVNULL)
    elif 'windows' in target:
        setup = next((release/'bundle/nsis').glob('*-setup.exe'))
        with tempfile.TemporaryDirectory(prefix='desktop-nsis-') as scratch:
            destination = Path(scratch)/'installed'
            # NSIS /D must be the last argument and must not be wrapped in quotes.
            run([setup, '/S', f'/D={destination}'])
            installed = destination/(cargo['name']+'.exe')
            assert installed.is_file(), f'Installer did not create {installed}'
            self_test(installed, target)
            uninstaller = destination/'uninstall.exe'
            if uninstaller.exists():
                run([uninstaller, '/S', f'_?={destination}'])
    else:
        deb = next((release/'bundle/deb').glob('*.deb'))
        run(['dpkg-deb', '--info', deb], stdout=subprocess.DEVNULL)
        with tempfile.TemporaryDirectory(prefix='desktop-deb-') as scratch:
            run(['dpkg-deb', '--extract', deb, scratch])
            self_test(Path(scratch)/'usr/bin'/cargo['name'], target)
        appimage = next((release/'bundle/appimage').glob('*.AppImage'))
        appimage.chmod(appimage.stat().st_mode | 0o111)
        result = run([appimage, '--appimage-extract-and-run', '--self-test'], capture_output=True, text=True)
        assert 'DESKTOP_SELF_TEST_OK' in result.stdout, result.stdout + result.stderr


def collect(target, mode):
    """Only stage verified installer formats; checks never upload an unsigned raw executable."""
    config, cargo, version = metadata()
    directory = ROOT/'.runtime/desktop-artifacts'/target
    if directory.exists(): shutil.rmtree(directory)
    directory.mkdir(parents=True, exist_ok=True)
    files = []
    if mode != 'check':
        verify_packages(target)
        extensions = ['.dmg'] if 'apple' in target else ['.exe'] if 'windows' in target else ['.AppImage', '.deb']
        for extension in extensions:
            folder = {'.dmg':'dmg','.exe':'nsis','.AppImage':'appimage','.deb':'deb'}[extension]
            found = list((output(target)/'bundle'/folder).glob('*'+extension))
            assert len(found) == 1, f'Expected one {extension} installer, found {len(found)}'
            original = found[0]
            name = asset_name(config['productName'], version, target, extension)
            shutil.copy2(original, directory/name)
            digest = hashlib.file_digest((directory/name).open('rb'), 'sha256').hexdigest()
            files.append({'name': name, 'sha256': digest, 'bytes': (directory/name).stat().st_size})
        (directory/'SHA256SUMS.txt').write_text(''.join(f"{f['sha256']}  {f['name']}\n" for f in files))
    record = {'version': version, 'product': config['productName'], 'target': target,
              'platform': TARGETS[target][0], 'mode': mode, 'publisherSigning': 'none',
              'macosSignature': 'ad-hoc' if 'apple' in target else None,
              'commit': os.environ.get('GITHUB_SHA') or run(['git','rev-parse','HEAD'], capture_output=True, text=True).stdout.strip(),
              'runId': os.environ.get('GITHUB_RUN_ID'), 'runAttempt': os.environ.get('GITHUB_RUN_ATTEMPT'),
              'builtAt': datetime.now(timezone.utc).isoformat(), 'files': files, 'selfTest': 'passed'}
    (directory/'build.json').write_text(json.dumps(record, indent=2)+'\n')
    print(json.dumps(record, indent=2))


def transient_bundle_failure(target, detail):
    """Only retry the observed macOS disk-image eject race; keep real failures fatal."""
    return 'apple' in target and 'hdiutil' in detail.lower() and 'resource busy' in detail.lower()


def build(target, mode):
    """Use native GitHub runners; normal development bundles keep their existing commands."""
    assert target in TARGETS
    prepare()
    env = os.environ.copy()
    env['CI'] = 'true'
    if 'apple' in target:
        env['APPLE_SIGNING_IDENTITY'] = '-'
        env['MACOSX_DEPLOYMENT_TARGET'] = '11.0'
    run(['npm', 'run', 'desktop:release', '--', '--target', target, '--ci', '--no-bundle', '--', '--locked'], env=env)
    self_test(binary(target), target)
    if mode != 'check':
        for attempt in range(2):
            print(f'Packaging {target}, attempt {attempt+1}', flush=True)
            try:
                bundled = run(['npm','run','desktop:bundle','--','--target',target,'--ci','--bundles',TARGETS[target][1]], env=env, capture_output=True, text=True)
                print(bundled.stdout+bundled.stderr, flush=True)
                break
            except subprocess.CalledProcessError as error:
                detail = (error.stdout or '')+(error.stderr or '')
                print(detail, flush=True)
                if attempt or not transient_bundle_failure(target, detail): raise
                time.sleep(5)
    collect(target, mode)


def render(records, artifact_urls, release_url=None):
    """Render documentation only from a complete, matching set of successful native builds."""
    assert len(records) == len(TARGETS) and {r['target'] for r in records} == set(TARGETS), 'Missing platform build'
    assert len({(r['commit'],r['version'],r['mode']) for r in records}) == 1, 'Mixed build revisions'
    first = records[0]
    repo = os.environ['GITHUB_REPOSITORY']
    run_url = f"https://github.com/{repo}/actions/runs/{first['runId']}"
    lines = ['## Latest desktop build', '', '**Installers without verified publisher signing.**', '',
             f"Version **{first['version']}** · source `{first['commit']}` · [GitHub build]({run_url})", '',
             '| Platform | Result | Download |', '|---|---|---|']
    for record in sorted(records, key=lambda r:r['platform']):
        target = record['target']
        link = release_url or artifact_urls.get(target, run_url)
        text = 'Release installers' if release_url else 'Build artifacts (GitHub login required)'
        if record['mode'] == 'check': text = 'Compile/self-test only; no installer'
        lines.append(f"| {record['platform']} | passed | [{text}]({link}) |")
    lines += ['', 'SHA-256 checksums accompany every installer. Checksums detect changed downloads; they do not verify the publisher.', '',
              'macOS builds use ad-hoc signing and are not notarized. Windows installers are unsigned. Organization security policy may block installation.', '']
    return '\n'.join(lines)


def changes(tag):
    """The release's commit titles as Markdown list lines, back to the previous final release; none for the first."""
    previous = subprocess.run(['git','describe','--tags','--abbrev=0','--match','v*','--exclude','*-rc.*',f'{tag}^'],
                              cwd=ROOT,capture_output=True,text=True)
    if previous.returncode: return []
    # The version bump commit is the release itself, not a change in it.
    return run(['git','log','--format=- %s','--invert-grep','--grep=^chore: bump version to v',f'{previous.stdout.strip()}..{tag}'],
               capture_output=True,text=True).stdout.splitlines()


def release_notes(version, change_lines, records=None):
    """Public notes for the GitHub Release page; absolute links, since they render outside the repository.
    Without build records the installers are still building, so the notes say so in place of the download table."""
    lines = ["## What's changed", '', *change_lines, ''] if change_lines else []
    lines += ['## Downloads', '']
    if records is None:
        lines += [f'The DataProbe {version} desktop installers are building. They appear here once the macOS, Windows and '
                  'Linux builds all pass, usually within two hours.', '']
    else:
        lines += [f"DataProbe {version} desktop installers, built from `{records[0]['commit']}`.", '',
                  '| Platform | Download |', '|---|---|']
        for record in sorted(records, key=lambda r:r['platform']):
            lines.append(f"| {record['platform']} | {', '.join('`'+f['name']+'`' for f in record['files'])} |")
        lines += ['', 'Compare your download with its line in `SHA256SUMS.txt`. Checksums detect changed downloads; they do not verify the publisher.', '']
    lines += [
              'The installers are not publisher-signed yet: macOS builds are ad-hoc signed and not notarized, and Windows installers are unsigned. '
              'The installation guide explains how to open DataProbe the first time.', '',
              '[Installation guide](https://dataprobe.hdclabs.ai/install-dataprobe/)', '']
    return '\n'.join(lines)


def summarize(directory, publish=False):
    """Aggregate verified artifacts, optionally publish them as a release, and write the run summary."""
    records = [json.loads(p.read_text()) for p in Path(directory).rglob('build.json')]
    repo = os.environ['GITHUB_REPOSITORY']
    run_id = os.environ['GITHUB_RUN_ID']
    artifacts = json.loads(run(['gh','api',f'repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100'],capture_output=True,text=True).stdout)['artifacts']
    urls = {a['name'].removeprefix('desktop-'):f"https://github.com/{repo}/actions/runs/{run_id}/artifacts/{a['id']}" for a in artifacts}
    text = render(records, urls)
    release_url = None
    if publish:
        tag, prerelease = release_tag(os.environ.get('GITHUB_REF', ''), records[0]['version'])
        assert all(r['mode']=='release' for r in records)
        notes = ROOT/'.runtime/desktop-release-notes.md'
        notes.parent.mkdir(exist_ok=True)
        notes.write_text(release_notes(records[0]['version'], changes(tag), records))
        # `announce` may already have published the page and its notes; installers are never overwritten.
        existing = subprocess.run(['gh','release','view',tag,'--repo',repo,'--json','assets'],capture_output=True,text=True)
        if existing.returncode == 0:
            assert not json.loads(existing.stdout)['assets'], 'Release already has installers; do not overwrite installer assets'
        else:
            run(['gh','release','create',tag,'--repo',repo,'--verify-tag','--draft',*(['--prerelease'] if prerelease else []),
                 '--title',f"{records[0]['product']} {tag.removeprefix('v')}",'--notes-file',notes])
        paths = []
        for record in records:
            for file in record['files']:
                found = list(Path(directory).rglob(file['name']))
                assert len(found)==1 and hashlib.file_digest(found[0].open('rb'),'sha256').hexdigest()==file['sha256'], 'Installer checksum mismatch'
                paths.append(found[0])
        checksums = notes.with_name('SHA256SUMS.txt')
        checksums.write_text(''.join(f"{f['sha256']}  {f['name']}\n" for r in records for f in r['files']))
        manifest = notes.with_name('build-info.json')
        manifest.write_text(json.dumps(records,indent=2)+'\n')
        run(['gh','release','upload',tag,'--repo',repo,*paths,checksums,manifest])
        # A release candidate stays a prerelease, so it never becomes the latest release.
        run(['gh','release','edit',tag,'--repo',repo,'--draft=false','--notes-file',notes,
             f'--prerelease={str(prerelease).lower()}',*([] if prerelease else ['--latest'])])
        release_url = f'https://github.com/{repo}/releases/tag/{tag}'
        text = render(records, urls, release_url)
    summary = os.environ.get('GITHUB_STEP_SUMMARY')
    if summary:
        with Path(summary).open('a') as stream: stream.write(text)


def announce(tag):
    """Publish the release page and its notes as soon as the tag exists; `summarize --publish` attaches the installers.
    It stays a prerelease until then, so the latest release, and the README's link to it, always has installers."""
    config, _, version = metadata()
    tag, _ = release_tag(f'refs/tags/{tag}', version)
    notes = ROOT/'.runtime/desktop-release-notes.md'
    notes.parent.mkdir(exist_ok=True)
    notes.write_text(release_notes(version, changes(tag)))
    run(['gh','release','create',tag,'--repo',os.environ['GITHUB_REPOSITORY'],'--verify-tag','--prerelease',
         '--title',f"{config['productName']} {version}",'--notes-file',notes])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['check','bump','prepare','build','announce','summarize'])
    parser.add_argument('--target', choices=TARGETS)
    parser.add_argument('--mode', choices=['check','dry_run','release'],default='dry_run')
    parser.add_argument('--artifacts', default='.runtime/downloaded-desktop')
    parser.add_argument('--publish', action='store_true')
    parser.add_argument('--tag', help='announce: the release tag, such as v0.2.0')
    args = parser.parse_args()
    if args.command=='check': metadata()
    elif args.command=='bump': print(bump())
    elif args.command=='prepare': prepare()
    elif args.command=='build': build(args.target,args.mode)
    elif args.command=='announce': announce(args.tag)
    else: summarize(args.artifacts,args.publish)


if __name__=='__main__':
    main()
