"""
去水印（delogo）集成测试。

delogo 无法作用于 -c:v copy 的流拷贝，开启后视频必须重编码；同时嵌入封面时
输出有两条视频流（v:0 主视频、v:1 attached_pic 封面），滤镜与编码只能用 :0，
否则连封面一起抹掉。这里把这两条关键约束钉在 argv 上。

四角定位依赖分辨率，而 delogo 又不接受 iw/ih 表达式，所以先探测尺寸再算绝对
坐标 —— resolve_delogo_box 负责把「位置预设 + 偏移 + 框宽高」换成 x/y。
"""

import pytest


@pytest.fixture
def command():
    from util.ffmpeg.command import FFmpegCommand

    return FFmpegCommand


def option_values(argv, option):
    return [argv[i + 1] for i, arg in enumerate(argv) if arg == option]


class TestResolveDelogoBox:
    def test_four_corners(self):
        from util.common.enum import DelogoPosition
        from util.ffmpeg.command import resolve_delogo_box

        # 1920x1080 画面，框 200x60，距边缘 20
        size = (1920, 1080)
        assert resolve_delogo_box(DelogoPosition.TOP_LEFT, 200, 60, 20, 20, 0, 0, size) == (20, 20, 200, 60)
        assert resolve_delogo_box(DelogoPosition.TOP_RIGHT, 200, 60, 20, 20, 0, 0, size) == (1700, 20, 200, 60)
        assert resolve_delogo_box(DelogoPosition.BOTTOM_LEFT, 200, 60, 20, 20, 0, 0, size) == (20, 1000, 200, 60)
        assert resolve_delogo_box(DelogoPosition.BOTTOM_RIGHT, 200, 60, 20, 20, 0, 0, size) == (1700, 1000, 200, 60)

    def test_custom_uses_absolute_coords(self):
        from util.common.enum import DelogoPosition
        from util.ffmpeg.command import resolve_delogo_box

        # custom 不需要分辨率，传 None 也能算
        assert resolve_delogo_box(DelogoPosition.CUSTOM, 190, 55, 0, 0, 100, 80, None) == (100, 80, 190, 55)

    def test_corner_without_size_returns_none(self):
        from util.common.enum import DelogoPosition
        from util.ffmpeg.command import resolve_delogo_box

        # 探测不到分辨率时四角定位无解，交给调用方降级（跳过去水印）
        assert resolve_delogo_box(DelogoPosition.TOP_LEFT, 200, 60, 20, 20, 0, 0, None) is None

    def test_box_is_clamped_into_frame(self):
        from util.common.enum import DelogoPosition
        from util.ffmpeg.command import resolve_delogo_box

        # 偏移过大：x 越界钳到 0，y 距上边缘钳到 vh-h=300
        assert resolve_delogo_box(DelogoPosition.TOP_RIGHT, 200, 60, 9999, 9999, 0, 0, (640, 360)) == (0, 300, 200, 60)


class TestDelogoMergeCommand:
    def test_delogo_forces_reencode_and_keeps_audio_copy(self, command):
        argv = command.merge_video_audio(
            "video_1.m4s", "audio_1.m4a", "output_1.mp4",
            delogo_box=(20, 20, 190, 55)
        ).build()

        assert option_values(argv, "-filter:v:0") == ["delogo=x=20:y=20:w=190:h=55"]
        assert option_values(argv, "-c:v:0") == ["libx264"]
        # 音频仍是流拷贝
        assert option_values(argv, "-c:a") == ["copy"]
        # 视频不能再是 copy
        assert "-c:v" not in argv

    def test_no_delogo_keeps_stream_copy(self, command):
        argv = command.merge_video_audio("video_1.m4s", "audio_1.m4a", "output_1.mp4").build()

        assert "-c:v" in argv
        assert option_values(argv, "-c:v") == ["copy"]
        assert "-filter:v:0" not in argv

    def test_stream_specific_so_cover_is_not_touched(self, command):
        # 带封面时输出有 v:0 主视频和 v:1 封面，必须只作用于 v:0
        argv = command.merge_video_audio(
            "video_1.m4s", "audio_1.m4a", "output_1.mp4",
            cover_path = "cover_1.jpg",
            delogo_box = (10, 10, 100, 40)
        ).build()

        assert "-filter:v:0" in argv
        assert "-filter:v" not in argv
        assert option_values(argv, "-c:v:0") == ["libx264"]
        # 封面仍编码为 png，不受 delogo 影响
        assert option_values(argv, "-c:v:1") == ["png"]

    def test_crf_and_preset_are_applied(self, command):
        argv = command.merge_video_audio(
            "v.m4s", "a.m4a", "out.mp4",
            delogo_box = (0, 0, 100, 50), delogo_crf = 20, delogo_preset = "fast"
        ).build()

        assert option_values(argv, "-crf") == ["20"]
        assert option_values(argv, "-preset") == ["fast"]

    def test_hevc_tag_skipped_when_delogo(self, command):
        # delogo 走 H.264 重编码，dvh1 标签不再适用
        argv = command.merge_video_audio(
            "v.m4s", "a.m4a", "out.mkv", hevc = True, delogo_box = (0, 0, 100, 50)
        ).build()

        assert "-tag:v:0" not in argv

    def test_merge_parts_delogo(self, command):
        argv = command.merge_video_parts("lists_1.txt", "out.mp4", delogo_box = (1, 2, 3, 4)).build()

        assert option_values(argv, "-filter:v:0") == ["delogo=x=1:y=2:w=3:h=4"]
        assert "-c:v:0" in argv
        assert "copy" not in [option_values(argv, "-c:v:0")[0]]

    def test_no_delogo_keeps_stream_copy(self, command):
        # 未开启去水印时行为完全不变：主视频仍是流拷贝
        argv = command.merge_video_audio("v.m4s", "a.m4a", "out.mp4").build()

        assert "-filter:v:0" not in argv
        assert "copy" in option_values(argv, "-c:v")
        assert "libx264" not in argv


class TestProbeVideoSize:
    def test_probe_real_video(self):
        from util.ffmpeg.command import probe_video_size

        video = "/Users/kingk/Documents/ChatGPT/杂项/视频素材/B站-HzimCg/001.mp4"

        import os
        if not os.path.exists(video):
            pytest.skip("测试视频不存在")

        assert probe_video_size(video) == (960, 720)
