# 上課錄音檔轉錄的解碼測試檔

每個檔都是 2 秒、440 Hz 的測試音，給 `src/plugins/fork_lecture.rs` 的解碼測試用。用 ffmpeg 產生：

```sh
S="-f lavfi -i sine=frequency=440:duration=2:sample_rate=22050"
ffmpeg $S -ac 2 -c:a pcm_s16le tone-stereo-22050.wav
ffmpeg $S -ac 1 -c:a aac -b:a 32k tone.m4a
ffmpeg $S -ac 1 -c:a libmp3lame -b:a 32k tone.mp3
ffmpeg $S -ac 1 -c:a flac tone.flac
ffmpeg $S -ac 2 -c:a vorbis -strict -2 -b:a 48k tone.ogg
ffmpeg $S -ac 1 -c:a libopus -b:a 24k tone.opus
ffmpeg $S -ac 1 -c:a libopus -b:a 24k tone.webm
ffmpeg $S -ac 1 -c:a alac tone.caf
```
