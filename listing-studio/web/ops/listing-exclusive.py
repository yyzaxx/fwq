#!/usr/bin/env python3
import fcntl
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

STATE_DIR = Path('/var/lib/listing-exclusive')
TIMERS = ['bili-autostart.timer', 'lottery-check.timer', 'workbuddy.timer']
APPS = ['bili-web.service', 'octop.service', 'task-list.service',
        'file-upload.service', 'workbuddy-panel.service', 'ai-goofish-buddy-proxy.service']
CONTAINER = 'ai-goofish-monitor-app'


def command(*args, check=True):
    return subprocess.run(args, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, timeout=28, check=check)


def active(unit):
    return command('systemctl', 'is-active', unit, check=False).stdout.strip() == 'active'


def bili_idle():
    try:
        with urllib.request.urlopen('http://127.0.0.1:8787/api/bootstrap', timeout=3) as response:
            return json.load(response)['process']['running'] is False
    except (OSError, ValueError, KeyError, TypeError):
        return False


def save(state, value):
    temp = state.with_suffix('.next')
    with temp.open('w') as file:
        json.dump(value, file)
        file.flush()
        os.fsync(file.fileno())
    temp.chmod(0o600)
    temp.replace(state)
    fd = os.open(state.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def restore(state):
    if not state.exists():
        return
    if command('systemctl', 'is-system-running', check=False).stdout.strip() == 'stopping':
        return
    paused = json.loads(state.read_text())
    # Restore applications before scheduled triggers resume.
    failed = []
    for unit in APPS:
        if unit in paused['units']:
            try:
                command('systemctl', 'start', unit)
            except (OSError, subprocess.SubprocessError):
                failed.append(unit)
    if paused['container']:
        try:
            command('docker', 'start', CONTAINER)
        except (OSError, subprocess.SubprocessError):
            failed.append(CONTAINER)
    for unit in TIMERS:
        if unit in paused['units']:
            try:
                command('systemctl', 'start', unit)
            except (OSError, subprocess.SubprocessError):
                failed.append(unit)
    if failed:
        raise RuntimeError('恢复未完成，保留待恢复记录：' + ', '.join(failed))
    state.unlink()
    print('已恢复调研前运行的其他业务和定时器', flush=True)


def pause(state):
    if state.exists():
        restore(state)
        if state.exists():
            raise RuntimeError('服务器正在关机')
    units = [unit for unit in TIMERS + APPS if active(unit)]
    if 'bili-web.service' in units and not bili_idle():
        units.remove('bili-web.service')
    status = command('docker', 'inspect', '-f', '{{.State.Running}}', CONTAINER, check=False)
    container = status.returncode == 0 and status.stdout.strip() == 'true'
    save(state, {'units': units, 'container': container})
    timers = [unit for unit in TIMERS if unit in units]
    apps = [unit for unit in APPS if unit in units]
    if timers:
        command('systemctl', 'stop', *timers)
    if container:
        command('docker', 'stop', '--time', '10', CONTAINER)
    if apps:
        command('systemctl', 'stop', *apps)
    print('已暂停：' + ', '.join(units + ([CONTAINER] if container else [])), flush=True)


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ('pause', 'restore'):
        raise SystemExit('usage: listing-exclusive.py pause|restore')
    STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE_DIR / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        (pause if sys.argv[1] == 'pause' else restore)(STATE_DIR / 'services.json')


if __name__ == '__main__':
    main()
