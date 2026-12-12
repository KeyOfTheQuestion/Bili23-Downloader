"""Offline checks for the collector's packaged scripts and desktop entry point."""

from pathlib import Path

from PySide6.QtWidgets import QApplication
import pytest


@pytest.fixture
def collector(tmp_path):
    app = QApplication.instance() or QApplication([])
    import res.resources_rc  # noqa: F401
    from gui.interface.collector import CollectorInterface

    view = CollectorInterface()
    view.path.setText(str(tmp_path))
    yield view
    view.worker.shutdown()
    view.deleteLater()
    app.processEvents()


def test_packaged_collector_matches_source(collector, tmp_path):
    from util.collector import copy_scripts

    copy_scripts(tmp_path)
    source = Path(__file__).resolve().parents[1] / "src" / "res" / "collector"
    scripts = {file.name: file.read_text(encoding = "utf-8") for file in source.glob("*.mjs")}
    assert "collect.mjs" in scripts
    assert {file.name: file.read_text(encoding = "utf-8") for file in tmp_path.glob("*.mjs")} == scripts


def test_keyword_and_platform_passed_as_data(collector, monkeypatch, tmp_path):
    calls = []
    monkeypatch.setattr(collector.worker, "collect", lambda *args: calls.append(args))
    assert collector.landscape.isChecked()
    assert collector.count.value() == 10
    assert not collector.start_btn.isEnabled()
    assert [collector.platform.itemData(i) for i in range(3)] == ["B站", "快手", "微博"]
    collector.keyword.setText("  熊猫 & '幼崽'  ")
    collector.platform.setCurrentIndex(2)
    collector.count.setValue(3)
    collector.landscape.setChecked(False)
    collector.start()
    collector.start()
    assert calls == [("微博", "熊猫 & '幼崽'", 3, False, tmp_path)]
    assert not collector.platform.isEnabled()

    collector.worker.event_received.emit({"type": "cancelled"})
    collector.worker.stopped.emit()
    assert collector.platform.isEnabled()
    assert not collector.links_btn.isEnabled()


def test_only_completed_batch_enables_links(collector, monkeypatch, tmp_path):
    monkeypatch.setattr(collector.worker, "collect", lambda *args: None)
    collector.keyword.setText("可爱大熊猫")
    collector.start()
    collector.worker.event_received.emit({"type": "saving", "count": 1})
    collector.worker.event_received.emit({"type": "saved", "number": "001", "title": "大熊猫", "video": True, "cover": False, "error": "HTTP 404"})
    assert collector.table.item(0, 1).text() == "大熊猫"
    assert not collector.links_btn.isEnabled()

    collector.worker.event_received.emit({"type": "done", "outputDir": str(tmp_path), "videos": 1, "covers": 0, "reason": "short batch"})
    collector.worker.stopped.emit()
    assert collector.batch == tmp_path
    assert collector.links_btn.isEnabled()
    assert "short batch" in collector.status.text()
    collector.start()
    assert not collector.links_btn.isEnabled()
    collector.worker.event_received.emit({"type": "error", "message": "network error"})
    collector.worker.stopped.emit()
    assert "network error" in collector.status.text()
    assert collector.batch is None
    assert collector.start_btn.isEnabled()
