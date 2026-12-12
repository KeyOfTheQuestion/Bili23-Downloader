from PySide6.QtCore import QMimeData, Qt
from PySide6.QtWidgets import QApplication, QFrame, QHeaderView, QHBoxLayout, QTableWidgetItem, QVBoxLayout

from qfluentwidgets import (
    BodyLabel, CheckBox, ComboBox, FluentIcon, LineEdit, PrimaryPushButton, ProgressBar,
    PushButton, SubtitleLabel, TableWidget
)

from gui.component.widget.spinbox import SpinBox
from util.collector import CollectorProcess
from util.common.config import config
from util.common.enum import ToastNotificationCategory
from util.common.io.directory import Directory
from util.common.signal_bus import signal_bus

from pathlib import Path


class CollectorInterface(QFrame):
    def __init__(self, parent = None):
        super().__init__(parent)
        self.setObjectName("CollectorInterface")
        self.batch = None
        self.worker = CollectorProcess(self)
        self.init_UI()
        self.worker.event_received.connect(self.on_event)
        self.worker.stopped.connect(lambda: self.set_running(False))

    def init_UI(self):
        layout = QVBoxLayout(self)
        layout.setContentsMargins(25, 20, 25, 20)
        layout.setSpacing(14)
        layout.addWidget(SubtitleLabel(self.tr("Collect videos"), self))

        self.platform = ComboBox(self)
        for label, key in [(self.tr("Bilibili"), "B站"), (self.tr("Kuaishou"), "快手"), (self.tr("Weibo"), "微博")]:
            self.platform.addItem(label, userData = key)

        self.keyword = LineEdit(self)
        self.keyword.setClearButtonEnabled(True)
        self.keyword.setPlaceholderText(self.tr("Enter a keyword"))
        self.count = SpinBox(ignore_wheel = True, parent = self)
        self.count.setRange(1, 9999)
        self.count.setValue(10)
        self.count.setFixedWidth(112)
        self.landscape = CheckBox(self.tr("Landscape only"), self)
        self.landscape.setChecked(True)
        self.start_btn = PrimaryPushButton(FluentIcon.SEARCH, self.tr("Start"), self)
        self.stop_btn = PushButton(self.tr("Stop"), self)

        search = QHBoxLayout()
        search.setSpacing(10)
        search.addWidget(self.platform)
        search.addWidget(self.keyword, 1)
        search.addWidget(BodyLabel(self.tr("Count"), self))
        search.addWidget(self.count)
        search.addWidget(self.landscape)
        search.addSpacing(8)
        search.addWidget(self.start_btn)
        search.addWidget(self.stop_btn)
        layout.addLayout(search)

        self.path = LineEdit(self)
        self.path.setReadOnly(True)
        self.path.setText(config.get(config.collector_path) or str(Path(config.get(config.download_path)) / "视频素材"))
        self.browse_btn = PushButton(FluentIcon.FOLDER, self.tr("Choose folder"), self)
        destination = QHBoxLayout()
        destination.addWidget(BodyLabel(self.tr("Save to"), self))
        destination.addWidget(self.path, 1)
        destination.addWidget(self.browse_btn)
        layout.addLayout(destination)

        self.status = BodyLabel(self.tr("Each batch includes numbered MP4s, covers, metadata and link lists."), self)
        self.status.setTextFormat(Qt.TextFormat.PlainText)
        self.status.setWordWrap(True)
        self.progress = ProgressBar(self, useAni = False)
        self.progress.hide()
        layout.addWidget(self.status)
        layout.addWidget(self.progress)

        self.table = TableWidget(self)
        self.table.setColumnCount(4)
        self.table.setHorizontalHeaderLabels([self.tr("No."), self.tr("Title"), "MP4", self.tr("Cover")])
        self.table.setEditTriggers(TableWidget.EditTrigger.NoEditTriggers)
        self.table.verticalHeader().hide()
        self.table.setColumnWidth(0, 68)
        self.table.horizontalHeader().setSectionResizeMode(1, QHeaderView.ResizeMode.Stretch)
        self.table.setWordWrap(False)
        self.table.setBorderVisible(True)
        self.table.setBorderRadius(8)
        layout.addWidget(self.table, 1)

        self.copy_btn = PushButton(FluentIcon.COPY, self.tr("Copy post links"), self)
        self.links_btn = PushButton(self.tr("Open link lists"), self)
        self.batch_btn = PushButton(FluentIcon.FOLDER, self.tr("Open batch"), self)
        actions = QHBoxLayout()
        actions.addStretch()
        actions.addWidget(self.copy_btn)
        actions.addWidget(self.links_btn)
        actions.addWidget(self.batch_btn)
        layout.addLayout(actions)

        self.browse_btn.clicked.connect(self.choose_folder)
        self.start_btn.clicked.connect(self.start)
        self.keyword.returnPressed.connect(self.start)
        self.keyword.textChanged.connect(self.update_start_button)
        self.stop_btn.clicked.connect(self.stop)
        self.batch_btn.clicked.connect(lambda: self.open_folder(self.batch))
        self.links_btn.clicked.connect(lambda: self.open_folder(self.batch / "链接清单"))
        self.copy_btn.clicked.connect(self.copy_links)
        self.set_running(False)

    def choose_folder(self):
        path = Directory.browse_directory(self, self.tr("Choose folder"), self.path.text())
        if path and path != self.path.text():
            self.path.setText(path)
            config.set(config.collector_path, path)
        elif path is None:
            self.status.setText(self.tr("Choose a writable folder."))

    def update_start_button(self):
        self.start_btn.setEnabled(self.keyword.isEnabled() and bool(self.keyword.text().strip()))

    def set_running(self, running):
        for control in (self.platform, self.keyword, self.count, self.landscape, self.browse_btn):
            control.setEnabled(not running)
        self.update_start_button()
        self.start_btn.setVisible(not running)
        self.stop_btn.setVisible(running)
        self.stop_btn.setEnabled(running)
        for button in (self.copy_btn, self.links_btn, self.batch_btn):
            button.setEnabled(self.batch is not None and not running)

    def start(self):
        if not self.start_btn.isEnabled():
            return
        self.batch = None
        self.table.setRowCount(0)
        self.set_running(True)
        self.progress.setRange(0, self.count.value())
        self.progress.setValue(0)
        self.progress.show()
        self.status.setText(self.tr("Searching {platform}…").format(platform = self.platform.currentText()))
        self.worker.collect(
            self.platform.currentData(), self.keyword.text().strip(), self.count.value(),
            self.landscape.isChecked(), Path(self.path.text())
        )

    def stop(self):
        self.stop_btn.setEnabled(False)
        self.status.setText(self.tr("Stopping…"))
        self.worker.cancel()

    def show_saved(self, event):
        row = self.table.rowCount()
        self.table.insertRow(row)
        values = [event["number"], event["title"]]
        for key in ("video", "cover"):
            values.append(self.tr("Saved") if event[key] else self.tr("Failed"))
        for column, value in enumerate(values):
            item = QTableWidgetItem(value)
            item.setToolTip(event["error"] if column > 1 and value == self.tr("Failed") else value)
            self.table.setItem(row, column, item)
        self.table.scrollToBottom()
        self.progress.setValue(row + 1)
        self.status.setText(self.tr("Saving {current} of {total}").format(current = row + 1, total = self.progress.maximum()))

    def on_event(self, event):
        match event["type"]:
            case "login":
                message = self.tr("Scan the QR code in Chrome with the {platform} app and confirm on your phone.").format(platform = self.platform.currentText())
                self.status.setText(message)
                signal_bus.toast.show_long_message.emit(ToastNotificationCategory.INFO, self.tr("Login required"), message)
                QApplication.alert(self.window())
            case "found":
                self.progress.setValue(event["count"])
                self.status.setText(self.tr("Found {current} of {total}").format(current = event["count"], total = self.count.value()))
            case "saving":
                self.progress.setRange(0, event["count"])
                self.progress.setValue(0)
                self.status.setText(self.tr("Saving the batch…"))
            case "saved":
                self.show_saved(event)
            case "done":
                self.batch = Path(event["outputDir"])
                message = self.tr("Requested {total} · Saved {videos} MP4s and {covers} covers").format(
                    total = self.count.value(), videos = event["videos"], covers = event["covers"]
                )
                self.status.setText(message + ("\n" + event["reason"] if event["reason"] else ""))
                self.progress.hide()
            case "warning":
                self.status.setText(event["message"])
            case "error" | "missing_runtime" | "cancelled" | "unexpected_exit":
                self.progress.hide()
                self.table.setRowCount(0)
                messages = {
                    "error": self.tr("Collection failed") + " · " + event.get("message", ""),
                    "missing_runtime": self.tr("Install the collector dependencies from requirements-collector.txt, then try again."),
                    "cancelled": self.tr("Collection stopped."),
                    "unexpected_exit": self.tr("The collector exited unexpectedly."),
                }
                self.status.setText(messages[event["type"]])

    def open_folder(self, path):
        if path.is_dir():
            Directory.open_directory_in_explorer(str(path))
        else:
            self.status.setText(self.tr("The batch folder is no longer available."))

    def copy_links(self):
        try:
            links = (self.batch / "链接清单" / "原帖地址.txt").read_text(encoding = "utf-8")
        except (OSError, UnicodeError) as error:
            self.status.setText(str(error))
            return
        mime = QMimeData()
        mime.setText(links)
        mime.setData("application/x-bili23-links", b"1")
        QApplication.clipboard().setMimeData(mime)
        signal_bus.toast.show.emit(ToastNotificationCategory.SUCCESS, self.tr("Post links copied"), "")
