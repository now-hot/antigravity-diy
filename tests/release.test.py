"""Smoke-test the packaged Start.cmd without starting Electron or reading a user profile."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = ROOT / 'dist/antigravity-diy-win-x64-2.42.0.zip'
APP = Path(os.environ.get('ANTIGRAVITY_APP_DIR', Path(os.environ['LOCALAPPDATA']) / 'Programs/antigravity')).resolve()
TEMP = ROOT / '.tmp'


def run(work):
    assert work.resolve().parent == TEMP.resolve()
    env = {**os.environ, 'LOCALAPPDATA': str(work / 'L')}
    local = Path(env['LOCALAPPDATA']) / 'antigravity-diy'
    dest = work / '增强 启动'
    checkout = dest / 'antigravity-diy'
    entry = checkout / 'Start.cmd'
    checksum = Path(str(PACKAGE) + '.sha256').read_text('ascii').split()
    assert checksum == [hashlib.sha256(PACKAGE.read_bytes()).hexdigest(), PACKAGE.name]
    expected = {'README.md', 'docs/settings.png', 'docs/picker.png', 'Start.cmd',
                'launch-antigravity.ps1', 'tools/runtime.ps1', 'tools/compat-2.42.0.ps1'}
    expected.update('session-models/' + name for name in [
        'model-profile.ps1', 'image-only.json', 'model-settings-host.cjs', 'model-settings-ui.cjs',
        'model-catalog.cjs', 'selection-store.cjs', 'effort-gateway.cjs', 'gateway-errors.cjs',
        'openai-responses.cjs', 'claude-messages.cjs', 'gemini-content.cjs'
    ])
    with ZipFile(PACKAGE) as archive:
        assert sorted(archive.namelist()) == sorted('antigravity-diy/' + name for name in expected)
        for name in expected:
            assert archive.read('antigravity-diy/' + name) == (ROOT / name).read_bytes(), name
        archive.extractall(dest)

    def launch(mode, directory=APP, *, success=True):
        assert mode in ('-CheckOnly', '-PrepareOnly')
        result = subprocess.run([str(entry), mode, '-AppDir', str(directory)],
                                cwd=work, env=env, capture_output=True, timeout=120)
        assert result.returncode == (0 if success else 1), (result.returncode, result.stdout[-600:], result.stderr[-600:])
        assert not (local / 'data').exists()

    launch('-CheckOnly', work / 'missing client', success=False)
    launch('-CheckOnly')
    assert not local.exists()
    launch('-PrepareOnly')
    runtime, = (local / 'cache').iterdir()
    assert runtime.resolve().is_relative_to(work.resolve())
    main = runtime / 'resources/app/dist/main.js'
    assert str(checkout).replace('\\', '\\\\') in main.read_text('utf8')
    assert str(ROOT / 'session-models').replace('\\', '\\\\') not in main.read_text('utf8')
    for file in [main, main.with_name('languageServer.js'), main.with_name('updater.js'), runtime / 'webui/main.js']:
        subprocess.run(['node', '--check', str(file)], check=True, timeout=30)
    launch('-CheckOnly')
    # Use the verified cache executables for a clean-layout check, including
    # machines where a previous launcher renamed the original application archive.
    clean = work / '原始 客户端'
    (clean / 'resources/bin').mkdir(parents=True)
    for name in ['Antigravity.exe', 'resources/bin/language_server.exe']:
        shutil.copyfile(runtime / name, clean / name)
    original = APP / 'resources/app.asar'
    if not original.is_file():
        original = original.with_name('app.asar.orig-zh')
    archive = clean / 'resources/app.asar'
    shutil.copyfile(original, archive)
    launch('-CheckOnly', clean)
    archive.write_bytes(b'incompatible archive')
    launch('-CheckOnly', clean, success=False)
    manifest = runtime / 'ready.json'
    previous = manifest.read_bytes()
    manifest.write_bytes(b'{')
    launch('-CheckOnly', success=False)
    assert manifest.read_bytes() == b'{'
    manifest.write_bytes(previous)
    main.write_bytes(b'incomplete cache')
    launch('-CheckOnly', success=False)
    assert main.read_bytes() == b'incomplete cache'
    print('Release contents, Chinese path, clean install check, preparation, cache reuse and failure guards OK')


if __name__ == '__main__':
    TEMP.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=TEMP, prefix='pkg-') as folder:
        run(Path(folder))
