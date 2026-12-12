"""Run one isolated collector per window, with UTF-8 JSON events over the process pipe."""

from PySide6.QtCore import QDir, QFile, QIODevice, QProcess, QProcessEnvironment, QTemporaryDir, QTimer, Signal

from util.common.config import config_path

from pathlib import Path
import json
import sys


def collector_runtime() -> tuple[Path, Path] | None:
    """Use the same Python environment for Playwright's Node driver and yt-dlp."""
    dedicated = Path.home() / ".bili23" / "collector"
    for prefix in (dedicated, Path(sys.prefix)):
        if sys.platform == "win32":
            python = prefix / "Scripts" / "python.exe"
            drivers = [prefix / "Lib" / "site-packages" / "playwright" / "driver" / "node.exe"]
        else:
            python = prefix / "bin" / "python"
            drivers = prefix.glob("lib/python*/site-packages/playwright/driver/node")

        for node in drivers:
            if python.is_file() and node.is_file() and (node.parent / "package").is_dir():
                return python, node
    return None


def copy_scripts(directory: Path):
    # Windows embeds the application in the launcher. Use Qt resources on all platforms.
    source = QDir(":/bili23/collector")
    for name in source.entryList(["*.mjs"], QDir.Filter.Files):
        resource = QFile(source.filePath(name))
        if not resource.open(QIODevice.OpenModeFlag.ReadOnly):
            raise OSError(resource.errorString())
        (directory / name).write_bytes(bytes(resource.readAll()))
    if not (directory / "collect.mjs").is_file():
        raise FileNotFoundError("collect.mjs")


class CollectorProcess(QProcess):
    event_received = Signal(dict)
    stopped = Signal()

    def __init__(self, parent):
        super().__init__(parent)
        self.scratch = None
        self.cancelled = False
        self.completed = False
        self.kill_timer = QTimer(self)
        self.kill_timer.setSingleShot(True)
        self.kill_timer.timeout.connect(self.kill)
        self.readyReadStandardOutput.connect(self.read_events)
        self.readyReadStandardError.connect(self.readAllStandardError)
        self.errorOccurred.connect(self.on_error)
        self.finished.connect(self.on_finished)

    def collect(self, platform: str, keyword: str, count: int, landscape_only: bool, destination: Path):
        if self.scratch is not None:
            return
        runtime = collector_runtime()
        if runtime is None:
            self.event_received.emit({"type": "missing_runtime"})
            self.stopped.emit()
            return

        python, node = runtime
        self.cancelled = False
        self.completed = False
        self.scratch = QTemporaryDir()
        try:
            if not self.scratch.isValid():
                raise OSError(self.scratch.errorString())
            scratch = Path(self.scratch.path())
            copy_scripts(scratch)
            destination.mkdir(parents = True, exist_ok = True)
        except OSError as error:
            self.event_received.emit({"type": "error", "message": str(error)})
            self.cleanup()
            return

        options = {
            "platform": platform,
            "keyword": keyword,
            "count": count,
            "landscapeOnly": landscape_only,
            "outputRoot": str(destination.absolute()),
            "profiles": str(config_path.parent / "collector" / "profiles"),
            "python": str(python),
        }
        environment = QProcessEnvironment.systemEnvironment()
        # Finder starts apps without the Homebrew paths. Keep Bili23's configured FFmpeg first.
        if sys.platform == "darwin":
            environment.insert("PATH", environment.value("PATH") + ":/opt/homebrew/bin:/usr/local/bin")
        self.setProcessEnvironment(environment)
        self.setWorkingDirectory(str(scratch))
        self.start(str(node), [str(scratch / "collect.mjs"), json.dumps(options, ensure_ascii = False)])

    def read_events(self):
        while self.canReadLine():
            try:
                event = json.loads(bytes(self.readLine()))
            except (UnicodeDecodeError, json.JSONDecodeError):
                continue
            if not isinstance(event, dict) or "type" not in event:
                continue
            if event["type"] in ("done", "error"):
                self.completed = True
            self.event_received.emit(event)

    def on_error(self, error):
        if error == QProcess.ProcessError.FailedToStart:
            self.event_received.emit({"type": "error", "message": self.errorString()})
            self.cleanup()

    def on_finished(self, exit_code, exit_status):
        self.read_events()
        if not self.completed:
            self.event_received.emit({"type": "cancelled" if self.cancelled else "unexpected_exit"})
        self.cleanup()

    def cleanup(self):
        self.kill_timer.stop()
        self.scratch = None
        self.stopped.emit()

    def cancel(self):
        if self.state() != QProcess.ProcessState.NotRunning and not self.cancelled:
            self.cancelled = True
            self.closeWriteChannel()
            self.kill_timer.start(6000)

    def shutdown(self):
        self.cancel()
        if self.state() != QProcess.ProcessState.NotRunning and not self.waitForFinished(4000):
            self.kill()
            self.waitForFinished(1500)
