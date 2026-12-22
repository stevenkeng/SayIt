//! Fork：上課錄音檔轉錄的前處理。
//!
//! 一堂課的錄音，語音服務不能一次收下（OpenRouter 與 Groq 單檔上限 25 MB，上游處理逾時 60 秒）。
//! 這裡把常見格式的音檔解碼成 16 kHz 單聲道，在安靜處切成 4～8 分鐘一段的 WAV；
//! 前端再用 `retranscribe_from_file` 一段一段送出。
//!
//! 解碼順序：symphonia（純 Rust，含 Opus）→ macOS 的 afconvert → ffmpeg（有安裝才用）。
//! 前一個解碼器讀不了，才換下一個。

use std::collections::VecDeque;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::codecs::registry::CodecRegistry;
use symphonia::core::common::Tier;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use tauri::{AppHandle, Emitter, Manager, Runtime};

pub const TARGET_SAMPLE_RATE: u32 = 16_000;
/// 16 kHz、16-bit、8 分鐘的 WAV 約 15 MB，在 25 MB 上限內
const MIN_CHUNK_SAMPLES: usize = 4 * 60 * TARGET_SAMPLE_RATE as usize;
const MAX_CHUNK_SAMPLES: usize = 8 * 60 * TARGET_SAMPLE_RATE as usize;
/// 20 ms 一格；找 400 ms 最安靜的地方切
const FRAME_SAMPLES: usize = 320;
const QUIET_WINDOW_FRAMES: usize = 20;
/// 峰值低於 -54 dBFS 的段落當作沒有聲音，不送出：語音模型對靜音會亂生文字
const SILENT_PEAK: f32 = 0.002;
/// 比 0.5 秒短的最後一段不送出
const MIN_SENT_SAMPLES: usize = TARGET_SAMPLE_RATE as usize / 2;
/// 小聲的錄音放大到這個峰值，最多放大 MAX_GAIN 倍
const NORMALIZE_PEAK: f32 = 0.9;
const MAX_GAIN: f32 = 8.0;
/// 解碼器連續這麼多個封包都壞掉，就當作讀不了這個檔
const MAX_CONSECUTIVE_DECODE_ERRORS: u32 = 500;

const JOBS_DIR: &str = "lecture-jobs";
const OLD_JOB_AGE: Duration = Duration::from_secs(24 * 3600);
const CONVERTED_FILE_NAME: &str = "converted.wav";
/// 試聽切點：在指定時間前後這麼多毫秒內找最安靜的地方
const PREVIEW_CUT_WINDOW_MS: u64 = 15_000;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(500);
pub const PREPARE_PROGRESS_EVENT: &str = "lecture:prepare-progress";

static CANCEL_REQUESTED: AtomicBool = AtomicBool::new(false);

// ========== 型別 ==========

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LectureChunk {
    pub index: usize,
    /// 空字串＝沒有聲音，沒有寫檔、不送出
    pub file_path: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub is_silent: bool,
}

/// 前端要接續的一段：存檔裡記的時間
#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LectureRange {
    pub start_ms: u64,
    pub end_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LecturePrepared {
    pub job_id: String,
    pub duration_ms: u64,
    /// symphonia、afconvert 或 ffmpeg
    pub decoder: String,
    /// 檔案後段壞掉、只讀到一部分
    pub is_truncated: bool,
    pub chunks: Vec<LectureChunk>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LectureSplit {
    /// 兩段的 start_ms／end_ms 是相對於原本那段的開頭
    pub first: LectureChunk,
    pub second: LectureChunk,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PrepareProgress {
    job_id: String,
    /// decoding：邊解碼邊切段；converting：外部程式轉檔中，沒有進度
    stage: &'static str,
    processed_ms: u64,
    total_ms: Option<u64>,
}

#[derive(Debug)]
enum PrepareError {
    Cancelled,
    /// 這個解碼器讀不了：換下一個
    Unsupported(String),
    /// 寫檔等失敗：不換解碼器，直接回報
    Failed(String),
}

// 前端依前綴對應訊息（stores/useForkLectureStore.ts）
const ERROR_NOT_FOUND: &str = "LECTURE_NOT_FOUND";
const ERROR_UNSUPPORTED: &str = "LECTURE_UNSUPPORTED";
const ERROR_NO_AUDIO: &str = "LECTURE_NO_AUDIO";
const ERROR_CANCELLED: &str = "LECTURE_CANCELLED";
const ERROR_FAILED: &str = "LECTURE_FAILED";
const ERROR_EXISTS: &str = "LECTURE_EXISTS";

// ========== 重新取樣 ==========

/// 串流式重新取樣到固定取樣率。降頻時取每個輸出樣本涵蓋範圍內的平均（盒狀濾波，擋掉大部分混疊），
/// 升頻時線性內插。語音辨識只需要 8 kHz 以下的頻寬，這樣的品質夠用。
pub struct Resampler {
    in_rate: u32,
    out_rate: u32,
    pending: Vec<f32>,
    /// pending[0] 在整個輸入中的位置
    base: u64,
    next_out: u64,
}

impl Resampler {
    pub fn new(in_rate: u32, out_rate: u32) -> Self {
        Self {
            in_rate,
            out_rate,
            pending: Vec::new(),
            base: 0,
            next_out: 0,
        }
    }

    pub fn push(&mut self, input: &[f32], out: &mut Vec<f32>) {
        self.pending.extend_from_slice(input);
        self.drain(out, false);
    }

    pub fn finish(&mut self, out: &mut Vec<f32>) {
        self.drain(out, true);
        self.pending.clear();
    }

    fn ratio(&self) -> f64 {
        self.in_rate as f64 / self.out_rate as f64
    }

    /// 第 n 個輸出樣本需要的輸入範圍 [lo, hi)
    fn window(&self, n: u64) -> (u64, u64) {
        let ratio = self.ratio();
        let center = n as f64 * ratio;
        if ratio > 1.0 {
            let lo = (center - ratio / 2.0).floor().max(0.0) as u64;
            let hi = ((center + ratio / 2.0).floor() as u64).max(lo + 1);
            (lo, hi)
        } else {
            let lo = center.floor() as u64;
            (lo, lo + 2)
        }
    }

    fn drain(&mut self, out: &mut Vec<f32>, at_end: bool) {
        if self.in_rate == self.out_rate {
            out.extend_from_slice(&self.pending);
            self.base += self.pending.len() as u64;
            self.pending.clear();
            return;
        }
        let available_end = self.base + self.pending.len() as u64;
        let ratio = self.ratio();
        loop {
            let (lo, hi) = self.window(self.next_out);
            if lo >= available_end || (hi > available_end && !at_end) {
                break;
            }
            let lo_index = (lo.max(self.base) - self.base) as usize;
            let hi_index = (hi.min(available_end) - self.base) as usize;
            let value = if ratio > 1.0 {
                let slice = &self.pending[lo_index..hi_index.max(lo_index + 1)];
                slice.iter().sum::<f32>() / slice.len() as f32
            } else {
                let frac = (self.next_out as f64 * ratio - lo as f64) as f32;
                let first = self.pending[lo_index];
                let second = self.pending.get(lo_index + 1).copied().unwrap_or(first);
                first + (second - first) * frac
            };
            out.push(value);
            self.next_out += 1;
        }
        let (next_lo, _) = self.window(self.next_out);
        let consumed = next_lo.saturating_sub(self.base).min(self.pending.len() as u64);
        self.pending.drain(..consumed as usize);
        self.base += consumed;
    }
}

// ========== 切段 ==========

/// 在 [search_start, search_end) 裡找 400 ms 最安靜的地方，回傳它的中點。
/// 一樣安靜時取較後面的，段數比較少。
pub fn find_quiet_cut(samples: &[f32], search_start: usize, search_end: usize) -> usize {
    let end = search_end.min(samples.len());
    if end <= search_start {
        return end;
    }
    let frame_count = (end - search_start) / FRAME_SAMPLES;
    if frame_count < QUIET_WINDOW_FRAMES {
        return search_start + (end - search_start) / 2;
    }
    let energy: Vec<f64> = (0..frame_count)
        .map(|frame| {
            let start = search_start + frame * FRAME_SAMPLES;
            samples[start..start + FRAME_SAMPLES]
                .iter()
                .map(|sample| (*sample as f64) * (*sample as f64))
                .sum()
        })
        .collect();
    let mut best_sum = f64::INFINITY;
    let mut best_first_frame = 0;
    for first_frame in 0..=(frame_count - QUIET_WINDOW_FRAMES) {
        let sum: f64 = energy[first_frame..first_frame + QUIET_WINDOW_FRAMES].iter().sum();
        if sum <= best_sum {
            best_sum = sum;
            best_first_frame = first_frame;
        }
    }
    search_start + (best_first_frame + QUIET_WINDOW_FRAMES / 2) * FRAME_SAMPLES
}

fn samples_to_ms(samples: u64) -> u64 {
    samples * 1000 / TARGET_SAMPLE_RATE as u64
}

fn ms_to_samples(ms: u64) -> usize {
    (ms * TARGET_SAMPLE_RATE as u64 / 1000) as usize
}

/// 寫一段 16 kHz 單聲道 WAV。沒有聲音、或太短的段不寫檔。小聲的錄音先放大。
fn write_chunk_file(
    path: &Path,
    index: usize,
    samples: &[f32],
    start_sample: u64,
) -> Result<LectureChunk, String> {
    let peak = samples.iter().fold(0.0_f32, |max, sample| max.max(sample.abs()));
    let start_ms = samples_to_ms(start_sample);
    let end_ms = samples_to_ms(start_sample + samples.len() as u64);
    if peak < SILENT_PEAK || samples.len() < MIN_SENT_SAMPLES {
        return Ok(LectureChunk {
            index,
            file_path: String::new(),
            start_ms,
            end_ms,
            is_silent: true,
        });
    }
    let gain = (NORMALIZE_PEAK / peak).clamp(1.0, MAX_GAIN);
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: TARGET_SAMPLE_RATE,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = hound::WavWriter::create(path, spec).map_err(|e| format!("{ERROR_FAILED}: {e}"))?;
    for sample in samples {
        let scaled = (sample * gain).clamp(-1.0, 1.0);
        writer
            .write_sample((scaled * i16::MAX as f32) as i16)
            .map_err(|e| format!("{ERROR_FAILED}: {e}"))?;
    }
    writer.finalize().map_err(|e| format!("{ERROR_FAILED}: {e}"))?;
    Ok(LectureChunk {
        index,
        file_path: path.to_string_lossy().into_owned(),
        start_ms,
        end_ms,
        is_silent: false,
    })
}

/// 收 16 kHz 單聲道樣本；累積到 max 就在 [min, max] 之間最安靜的地方切一段寫檔。
/// 有給範圍（接續沒做完的檔案）就只寫那些範圍，其他的樣本丟掉。
pub struct Chunker {
    dir: PathBuf,
    min_samples: usize,
    max_samples: usize,
    buffer: Vec<f32>,
    buffer_start: u64,
    chunks: Vec<LectureChunk>,
    /// 還沒寫的範圍（樣本位置），依時間排
    ranges: Option<VecDeque<(u64, u64)>>,
}

impl Chunker {
    pub fn new(dir: PathBuf, min_samples: usize, max_samples: usize) -> Self {
        Self {
            dir,
            min_samples,
            max_samples,
            buffer: Vec::new(),
            buffer_start: 0,
            chunks: Vec::new(),
            ranges: None,
        }
    }

    /// 範圍要依時間排、不重疊，前端照順序對回自己的段
    pub fn for_ranges(dir: PathBuf, range_list: &[LectureRange]) -> Result<Self, String> {
        let is_ordered = range_list.iter().all(|range| range.start_ms < range.end_ms)
            && range_list
                .windows(2)
                .all(|pair| pair[0].end_ms <= pair[1].start_ms);
        if !is_ordered {
            return Err(format!("{ERROR_FAILED}: the ranges are not in order"));
        }
        let mut chunker = Self::new(dir, 0, 0);
        chunker.ranges = Some(
            range_list
                .iter()
                .map(|range| {
                    (
                        ms_to_samples(range.start_ms) as u64,
                        ms_to_samples(range.end_ms) as u64,
                    )
                })
                .collect(),
        );
        Ok(chunker)
    }

    pub fn total_samples(&self) -> u64 {
        self.buffer_start + self.buffer.len() as u64
    }

    pub fn push(&mut self, samples: &[f32]) -> Result<(), String> {
        self.buffer.extend_from_slice(samples);
        if self.ranges.is_some() {
            return self.write_ranges(false);
        }
        while self.buffer.len() >= self.max_samples {
            let cut = find_quiet_cut(&self.buffer, self.min_samples, self.max_samples).max(1);
            self.write(cut)?;
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<Vec<LectureChunk>, String> {
        if self.ranges.is_some() {
            self.write_ranges(true)?;
            return Ok(self.chunks);
        }
        if !self.buffer.is_empty() {
            let length = self.buffer.len();
            self.write(length)?;
        }
        Ok(self.chunks)
    }

    /// 寫出已經收齊的範圍，丟掉範圍外的樣本。音檔比較短時，最後會少幾段（前端當作換了音檔）
    fn write_ranges(&mut self, at_end: bool) -> Result<(), String> {
        while let Some((start, end)) = self.ranges.as_ref().and_then(|list| list.front().copied()) {
            let skipped = (start.saturating_sub(self.buffer_start) as usize).min(self.buffer.len());
            self.discard(skipped);
            let is_complete = self.total_samples() >= end;
            if self.buffer.is_empty() || self.buffer_start < start || !(is_complete || at_end) {
                return Ok(());
            }
            let length = (end.min(self.total_samples()) - self.buffer_start) as usize;
            self.write(length)?;
            if let Some(list) = self.ranges.as_mut() {
                list.pop_front();
            }
        }
        self.discard(self.buffer.len());
        Ok(())
    }

    fn discard(&mut self, length: usize) {
        self.buffer.drain(..length);
        self.buffer_start += length as u64;
    }

    fn write(&mut self, length: usize) -> Result<(), String> {
        let index = self.chunks.len();
        let path = self.dir.join(format!("chunk-{index:03}.wav"));
        let chunk = write_chunk_file(&path, index, &self.buffer[..length], self.buffer_start)?;
        self.chunks.push(chunk);
        self.discard(length);
        Ok(())
    }
}

// ========== 解碼管線 ==========

/// 解碼器輸出（交錯、任意聲道與取樣率）→ 單聲道 → 16 kHz → 切段
struct Pipeline<'a> {
    chunker: Chunker,
    resampler: Option<(u32, Resampler)>,
    mono: Vec<f32>,
    resampled: Vec<f32>,
    on_progress: &'a mut dyn FnMut(u64),
    last_progress: Instant,
}

impl<'a> Pipeline<'a> {
    fn new(chunker: Chunker, on_progress: &'a mut dyn FnMut(u64)) -> Self {
        Self {
            chunker,
            resampler: None,
            mono: Vec::new(),
            resampled: Vec::new(),
            on_progress,
            last_progress: Instant::now(),
        }
    }

    fn push_interleaved(&mut self, samples: &[f32], channels: usize, rate: u32) -> Result<(), PrepareError> {
        if CANCEL_REQUESTED.load(Ordering::SeqCst) {
            return Err(PrepareError::Cancelled);
        }
        if channels == 0 || rate == 0 {
            return Ok(());
        }
        self.mono.clear();
        self.mono.extend(
            samples
                .chunks_exact(channels)
                .map(|frame| frame.iter().sum::<f32>() / channels as f32),
        );
        // 取樣率中途改變（少見）：先把舊的收尾，再換新的
        if self.resampler.as_ref().map(|(r, _)| *r) != Some(rate) {
            self.flush_resampler()?;
            self.resampler = Some((rate, Resampler::new(rate, TARGET_SAMPLE_RATE)));
        }
        self.resampled.clear();
        if let Some((_, resampler)) = self.resampler.as_mut() {
            resampler.push(&self.mono, &mut self.resampled);
        }
        self.chunker.push(&self.resampled).map_err(PrepareError::Failed)?;
        if self.last_progress.elapsed() >= PROGRESS_INTERVAL {
            self.last_progress = Instant::now();
            (self.on_progress)(samples_to_ms(self.chunker.total_samples()));
        }
        Ok(())
    }

    fn flush_resampler(&mut self) -> Result<(), PrepareError> {
        if let Some((_, mut resampler)) = self.resampler.take() {
            self.resampled.clear();
            resampler.finish(&mut self.resampled);
            self.chunker.push(&self.resampled).map_err(PrepareError::Failed)?;
        }
        Ok(())
    }

    fn total_samples(&self) -> u64 {
        self.chunker.total_samples()
    }

    fn finish(mut self) -> Result<Vec<LectureChunk>, PrepareError> {
        self.flush_resampler()?;
        self.chunker.finish().map_err(PrepareError::Failed)
    }
}

fn codec_registry() -> &'static CodecRegistry {
    static REGISTRY: OnceLock<CodecRegistry> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        let mut registry = CodecRegistry::new();
        symphonia::default::register_enabled_codecs(&mut registry);
        // Fallback：日後 symphonia 自己的 Opus 解碼器會優先
        registry.register_audio_decoder_at_tier::<symphonia_opus::OpusDecoder>(Tier::Fallback);
        registry
    })
}

/// 回傳 (音軌長度, 是否中途壞掉)
fn decode_with_symphonia(
    path: &Path,
    pipeline: &mut Pipeline<'_>,
    on_total: &mut dyn FnMut(Option<u64>),
) -> Result<bool, PrepareError> {
    let file = std::fs::File::open(path).map_err(|e| PrepareError::Failed(format!("{ERROR_NOT_FOUND}: {e}")))?;
    let source = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(extension) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(extension);
    }
    let mut format = symphonia::default::get_probe()
        .probe(&hint, source, FormatOptions::default(), MetadataOptions::default())
        .map_err(|e| PrepareError::Unsupported(format!("symphonia: {e}")))?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| PrepareError::Unsupported("symphonia: no audio track".to_string()))?;
    let track_id = track.id;
    let audio_params = track
        .codec_params
        .as_ref()
        .and_then(|params| params.audio())
        .ok_or_else(|| PrepareError::Unsupported("symphonia: no audio codec parameters".to_string()))?
        .clone();
    let total_ms = match (track.num_frames, audio_params.sample_rate) {
        (Some(frames), Some(rate)) if rate > 0 => Some(frames * 1000 / rate as u64),
        _ => None,
    };
    on_total(total_ms);
    let mut decoder = codec_registry()
        .make_audio_decoder(&audio_params, &AudioDecoderOptions::default())
        .map_err(|e| PrepareError::Unsupported(format!("symphonia: {e}")))?;

    let mut interleaved: Vec<f32> = Vec::new();
    let mut consecutive_errors = 0_u32;
    let mut is_truncated = false;
    loop {
        let packet = match format.next_packet() {
            Ok(Some(packet)) => packet,
            Ok(None) => break,
            // 串接的 OGG 才會遇到；把它當成結尾
            Err(SymphoniaError::ResetRequired) => break,
            Err(SymphoniaError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => {
                if pipeline.total_samples() == 0 {
                    return Err(PrepareError::Unsupported(format!("symphonia: {e}")));
                }
                log::warn!("[fork_lecture] stopped reading at a damaged part: {e}");
                is_truncated = true;
                break;
            }
        };
        if packet.track_id != track_id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(buffer) => {
                consecutive_errors = 0;
                let channels = buffer.spec().channels().count();
                let rate = buffer.spec().rate();
                buffer.copy_to_vec_interleaved(&mut interleaved);
                pipeline.push_interleaved(&interleaved, channels, rate)?;
            }
            Err(SymphoniaError::DecodeError(_)) | Err(SymphoniaError::IoError(_)) => {
                consecutive_errors += 1;
                if consecutive_errors >= MAX_CONSECUTIVE_DECODE_ERRORS {
                    if pipeline.total_samples() == 0 {
                        return Err(PrepareError::Unsupported("symphonia: every packet failed to decode".to_string()));
                    }
                    is_truncated = true;
                    break;
                }
            }
            Err(e) => {
                if pipeline.total_samples() == 0 {
                    return Err(PrepareError::Unsupported(format!("symphonia: {e}")));
                }
                log::warn!("[fork_lecture] decoder stopped: {e}");
                is_truncated = true;
                break;
            }
        }
    }
    if pipeline.total_samples() == 0 {
        return Err(PrepareError::Unsupported("symphonia: decoded no audio".to_string()));
    }
    Ok(is_truncated)
}

// ========== 外部轉檔程式 ==========

/// 執行轉檔程式；每 200 ms 檢查一次取消，取消就結束它
fn run_converter(mut command: std::process::Command) -> Result<(), PrepareError> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let program = command.get_program().to_string_lossy().into_owned();
    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| PrepareError::Unsupported(format!("{program}: {e}")))?;
    loop {
        if CANCEL_REQUESTED.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(PrepareError::Cancelled);
        }
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return Err(PrepareError::Unsupported(format!("{program}: exit {status}"))),
            Ok(None) => std::thread::sleep(Duration::from_millis(200)),
            Err(e) => return Err(PrepareError::Unsupported(format!("{program}: {e}"))),
        }
    }
}

#[cfg(target_os = "macos")]
fn convert_with_afconvert(source: &Path, target: &Path) -> Result<(), PrepareError> {
    let mut command = std::process::Command::new("/usr/bin/afconvert");
    command
        .args(["-f", "WAVE", "-d", "LEI16@16000", "-c", "1"])
        .arg(source)
        .arg(target);
    run_converter(command)
}

/// App 從 Finder 開啟時拿不到 shell 的 PATH，所以也找 Homebrew 的位置
fn ffmpeg_candidates() -> Vec<PathBuf> {
    let mut candidates = vec![PathBuf::from("ffmpeg")];
    if cfg!(target_os = "macos") {
        candidates.push(PathBuf::from("/opt/homebrew/bin/ffmpeg"));
        candidates.push(PathBuf::from("/usr/local/bin/ffmpeg"));
    }
    candidates
}

fn convert_with_ffmpeg(source: &Path, target: &Path) -> Result<(), PrepareError> {
    let mut last_error = PrepareError::Unsupported("ffmpeg: not found".to_string());
    for program in ffmpeg_candidates() {
        let mut command = std::process::Command::new(&program);
        command
            .args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i"])
            .arg(source)
            .args(["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"])
            .arg(target);
        match run_converter(command) {
            Ok(()) => return Ok(()),
            Err(PrepareError::Cancelled) => return Err(PrepareError::Cancelled),
            Err(error) => last_error = error,
        }
    }
    Err(last_error)
}

// ========== 工作資料夾 ==========

fn jobs_root<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(JOBS_DIR))
        .map_err(|e| format!("{ERROR_FAILED}: {e}"))
}

fn is_valid_job_id(job_id: &str) -> bool {
    !job_id.is_empty() && job_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn new_job_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{nanos:x}")
}

/// 刪除 24 小時前的工作資料夾（錄音檔切出來的 WAV 很大，不留著）；keep＝清單裡還在用的
fn remove_old_jobs(root: &Path, keep: &[String]) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let is_old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age > OLD_JOB_AGE);
        let is_in_use = keep
            .iter()
            .any(|job_id| entry.file_name().to_str() == Some(job_id.as_str()));
        if is_old && !is_in_use && entry.path().is_dir() {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn remove_chunk_files(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("chunk-") && name.ends_with(".wav") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// 確認路徑在 lecture-jobs 裡面，才讀寫或刪除
fn ensure_inside(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let root = root.canonicalize().map_err(|e| format!("{ERROR_FAILED}: {e}"))?;
    let path = path.canonicalize().map_err(|e| format!("{ERROR_NOT_FOUND}: {e}"))?;
    if path.starts_with(&root) && path != root {
        Ok(path)
    } else {
        Err(format!("{ERROR_FAILED}: path is outside the lecture folder"))
    }
}

// ========== 主流程 ==========

#[derive(Clone, Copy)]
enum Decoder {
    Symphonia,
    #[cfg(target_os = "macos")]
    Afconvert,
    Ffmpeg,
}

impl Decoder {
    fn all() -> Vec<Decoder> {
        vec![
            Decoder::Symphonia,
            #[cfg(target_os = "macos")]
            Decoder::Afconvert,
            Decoder::Ffmpeg,
        ]
    }

    fn name(self) -> &'static str {
        match self {
            Decoder::Symphonia => "symphonia",
            #[cfg(target_os = "macos")]
            Decoder::Afconvert => "afconvert",
            Decoder::Ffmpeg => "ffmpeg",
        }
    }
}

struct DecodeOutcome {
    chunks: Vec<LectureChunk>,
    duration_ms: u64,
    is_truncated: bool,
}

fn decode_into_chunks(
    decoder: Decoder,
    source: &Path,
    job_dir: &Path,
    ranges: Option<&[LectureRange]>,
    report: &mut dyn FnMut(&'static str, u64, Option<u64>),
) -> Result<DecodeOutcome, PrepareError> {
    let input = match decoder {
        Decoder::Symphonia => source.to_path_buf(),
        #[cfg(target_os = "macos")]
        Decoder::Afconvert => {
            report("converting", 0, None);
            let target = job_dir.join(CONVERTED_FILE_NAME);
            convert_with_afconvert(source, &target)?;
            target
        }
        Decoder::Ffmpeg => {
            report("converting", 0, None);
            let target = job_dir.join(CONVERTED_FILE_NAME);
            convert_with_ffmpeg(source, &target)?;
            target
        }
    };
    let total_cell = std::cell::Cell::new(None::<u64>);
    let mut on_progress = |processed_ms: u64| report("decoding", processed_ms, total_cell.get());
    let chunker = match ranges {
        Some(range_list) => {
            Chunker::for_ranges(job_dir.to_path_buf(), range_list).map_err(PrepareError::Failed)?
        }
        None => Chunker::new(job_dir.to_path_buf(), MIN_CHUNK_SAMPLES, MAX_CHUNK_SAMPLES),
    };
    let mut pipeline = Pipeline::new(chunker, &mut on_progress);
    let mut on_total = |total: Option<u64>| total_cell.set(total);
    let decoded = decode_with_symphonia(&input, &mut pipeline, &mut on_total);
    let is_truncated = decoded?;
    let duration_ms = samples_to_ms(pipeline.total_samples());
    let chunks = pipeline.finish()?;
    if input != source {
        let _ = std::fs::remove_file(&input);
    }
    Ok(DecodeOutcome {
        chunks,
        duration_ms,
        is_truncated,
    })
}

fn prepare_blocking(
    source: PathBuf,
    root: PathBuf,
    job_id: String,
    ranges: Option<&[LectureRange]>,
    keep_job_ids: &[String],
    report: &mut dyn FnMut(&'static str, u64, Option<u64>),
) -> Result<LecturePrepared, String> {
    if !source.is_file() {
        return Err(format!("{ERROR_NOT_FOUND}: {}", source.display()));
    }
    std::fs::create_dir_all(&root).map_err(|e| format!("{ERROR_FAILED}: {e}"))?;
    remove_old_jobs(&root, keep_job_ids);
    let job_dir = root.join(&job_id);
    std::fs::create_dir_all(&job_dir).map_err(|e| format!("{ERROR_FAILED}: {e}"))?;

    let mut reasons: Vec<String> = Vec::new();
    for decoder in Decoder::all() {
        match decode_into_chunks(decoder, &source, &job_dir, ranges, report) {
            Ok(outcome) => {
                if outcome.duration_ms == 0 {
                    let _ = std::fs::remove_dir_all(&job_dir);
                    return Err(ERROR_NO_AUDIO.to_string());
                }
                log::info!(
                    "[fork_lecture] {} decoded {} ms into {} chunks",
                    decoder.name(),
                    outcome.duration_ms,
                    outcome.chunks.len()
                );
                return Ok(LecturePrepared {
                    job_id,
                    duration_ms: outcome.duration_ms,
                    decoder: decoder.name().to_string(),
                    is_truncated: outcome.is_truncated,
                    chunks: outcome.chunks,
                });
            }
            Err(PrepareError::Unsupported(reason)) => {
                log::warn!("[fork_lecture] {} could not read the file: {reason}", decoder.name());
                reasons.push(reason);
                remove_chunk_files(&job_dir);
                let _ = std::fs::remove_file(job_dir.join(CONVERTED_FILE_NAME));
            }
            Err(PrepareError::Cancelled) => {
                let _ = std::fs::remove_dir_all(&job_dir);
                return Err(ERROR_CANCELLED.to_string());
            }
            Err(PrepareError::Failed(message)) => {
                let _ = std::fs::remove_dir_all(&job_dir);
                return Err(message);
            }
        }
    }
    let _ = std::fs::remove_dir_all(&job_dir);
    Err(format!("{ERROR_UNSUPPORTED}: {}", reasons.join("; ")))
}

fn read_wav_as_f32(path: &Path) -> Result<Vec<f32>, String> {
    let mut reader = hound::WavReader::open(path).map_err(|e| format!("{ERROR_NOT_FOUND}: {e}"))?;
    reader
        .samples::<i16>()
        .map(|sample| sample.map(|value| value as f32 / i16::MAX as f32))
        .collect::<Result<Vec<f32>, _>>()
        .map_err(|e| format!("{ERROR_FAILED}: {e}"))
}

/// 把一段切成兩段，切在最安靜的地方。
/// near_ms 沒給：找中間 30%～70%（送出失敗、檔案太大或逾時時用）。
/// near_ms 有給：找 near_ms 前後 PREVIEW_CUT_WINDOW_MS 內（試聽時切出開頭一小段）。
fn split_chunk_file(path: &Path, near_ms: Option<u64>) -> Result<LectureSplit, String> {
    let samples = read_wav_as_f32(path)?;
    if samples.len() < 2 * MIN_SENT_SAMPLES {
        return Err(format!("{ERROR_FAILED}: the chunk is too short to split"));
    }
    let (search_start, search_end) = match near_ms {
        None => (samples.len() * 3 / 10, samples.len() * 7 / 10),
        Some(near_ms) => {
            let near = ms_to_samples(near_ms);
            let window = ms_to_samples(PREVIEW_CUT_WINDOW_MS);
            let lowest = MIN_SENT_SAMPLES;
            let highest = samples.len() - MIN_SENT_SAMPLES;
            (
                near.saturating_sub(window).clamp(lowest, highest),
                (near + window).clamp(lowest, highest),
            )
        }
    };
    let cut = find_quiet_cut(&samples, search_start, search_end);
    let stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| "chunk".to_string());
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    // 已經放大過，再寫一次峰值不會變
    let first = write_chunk_file(&dir.join(format!("{stem}a.wav")), 0, &samples[..cut], 0)?;
    let second = write_chunk_file(&dir.join(format!("{stem}b.wav")), 1, &samples[cut..], cut as u64)?;
    Ok(LectureSplit { first, second })
}

// ========== Tauri commands ==========

#[tauri::command]
pub async fn fork_lecture_prepare<R: Runtime>(
    app: AppHandle<R>,
    source_path: String,
    ranges: Option<Vec<LectureRange>>,
    keep_job_ids: Option<Vec<String>>,
) -> Result<LecturePrepared, String> {
    let root = jobs_root(&app)?;
    let job_id = new_job_id();
    CANCEL_REQUESTED.store(false, Ordering::SeqCst);
    let emitter = app.clone();
    let event_job_id = job_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut report = |stage: &'static str, processed_ms: u64, total_ms: Option<u64>| {
            let _ = emitter.emit(
                PREPARE_PROGRESS_EVENT,
                PrepareProgress {
                    job_id: event_job_id.clone(),
                    stage,
                    processed_ms,
                    total_ms,
                },
            );
        };
        prepare_blocking(
            PathBuf::from(source_path),
            root,
            job_id,
            ranges.as_deref(),
            &keep_job_ids.unwrap_or_default(),
            &mut report,
        )
    })
    .await
    .map_err(|e| format!("{ERROR_FAILED}: {e}"))?
}

#[tauri::command]
pub fn fork_lecture_cancel_prepare() {
    CANCEL_REQUESTED.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub async fn fork_lecture_split_chunk<R: Runtime>(
    app: AppHandle<R>,
    file_path: String,
    near_ms: Option<u64>,
) -> Result<LectureSplit, String> {
    let root = jobs_root(&app)?;
    let path = ensure_inside(&root, Path::new(&file_path))?;
    tauri::async_runtime::spawn_blocking(move || split_chunk_file(&path, near_ms))
        .await
        .map_err(|e| format!("{ERROR_FAILED}: {e}"))?
}

#[tauri::command]
pub fn fork_lecture_delete_job<R: Runtime>(app: AppHandle<R>, job_id: String) -> Result<(), String> {
    if !is_valid_job_id(&job_id) {
        return Err(format!("{ERROR_FAILED}: invalid job id"));
    }
    let root = jobs_root(&app)?;
    let dir = root.join(&job_id);
    if !dir.exists() {
        return Ok(());
    }
    let dir = ensure_inside(&root, &dir)?;
    std::fs::remove_dir_all(dir).map_err(|e| format!("{ERROR_FAILED}: {e}"))
}

/// 匯出逐字稿：路徑來自使用者在存檔或選資料夾的對話框。
/// create_new：檔案已經存在就回 LECTURE_EXISTS、不覆蓋（「全部匯出」用，前端換個檔名再試）
fn write_text_file(path: &Path, contents: &str, create_new: bool) -> Result<(), String> {
    if !create_new {
        return std::fs::write(path, contents).map_err(|e| format!("{ERROR_FAILED}: {e}"));
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => ERROR_EXISTS.to_string(),
            _ => format!("{ERROR_FAILED}: {e}"),
        })?;
    file.write_all(contents.as_bytes())
        .map_err(|e| format!("{ERROR_FAILED}: {e}"))
}

#[tauri::command]
pub fn fork_lecture_write_text(path: String, contents: String, create_new: Option<bool>) -> Result<(), String> {
    write_text_file(Path::new(&path), &contents, create_new.unwrap_or(false))
}

// ========== 測試 ==========

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sayit-lecture-test-{name}-{}", new_job_id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/lecture")
            .join(name)
    }

    /// 固定種子的雜訊，代表有人在講話
    fn noise(length: usize, amplitude: f32, seed: &mut u32) -> Vec<f32> {
        (0..length)
            .map(|_| {
                *seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                ((*seed >> 8) as f32 / (1 << 24) as f32 * 2.0 - 1.0) * amplitude
            })
            .collect()
    }

    fn resample_all(input: &[f32], in_rate: u32, out_rate: u32, piece: usize) -> Vec<f32> {
        let mut resampler = Resampler::new(in_rate, out_rate);
        let mut out = Vec::new();
        for part in input.chunks(piece) {
            resampler.push(part, &mut out);
        }
        resampler.finish(&mut out);
        out
    }

    #[test]
    fn resampler_keeps_duration_and_level_when_downsampling() {
        let input = vec![0.5_f32; 44_100];
        let out = resample_all(&input, 44_100, 16_000, 4_096);
        assert!((out.len() as i64 - 16_000).abs() <= 2, "length {}", out.len());
        assert!(out.iter().all(|sample| (sample - 0.5).abs() < 1e-5));
    }

    #[test]
    fn resampler_doubles_samples_when_upsampling() {
        let input: Vec<f32> = (0..8_000).map(|i| (i % 100) as f32 / 100.0).collect();
        let out = resample_all(&input, 8_000, 16_000, 333);
        assert!((out.len() as i64 - 16_000).abs() <= 2, "length {}", out.len());
    }

    #[test]
    fn resampler_output_does_not_depend_on_push_size() {
        let mut seed = 7;
        let input = noise(48_000, 0.5, &mut seed);
        let whole = resample_all(&input, 48_000, 16_000, input.len());
        let pieces = resample_all(&input, 48_000, 16_000, 517);
        assert_eq!(whole, pieces);
    }

    #[test]
    fn resampler_passes_through_at_the_same_rate() {
        let input = vec![0.1, 0.2, 0.3];
        assert_eq!(resample_all(&input, 16_000, 16_000, 2), input);
    }

    #[test]
    fn quiet_cut_lands_in_the_silent_gap() {
        let mut seed = 1;
        let mut samples = noise(16_000 * 10, 0.3, &mut seed);
        // 6.0～6.8 秒沒有聲音
        for sample in &mut samples[16_000 * 6..16_000 * 6 + 12_800] {
            *sample = 0.0;
        }
        let cut = find_quiet_cut(&samples, 16_000 * 2, 16_000 * 9);
        assert!((16_000 * 6..16_000 * 6 + 12_800).contains(&cut), "cut at {cut}");
    }

    #[test]
    fn quiet_cut_handles_a_short_search_range() {
        let samples = vec![0.1_f32; 1_000];
        assert_eq!(find_quiet_cut(&samples, 100, 500), 300);
        assert_eq!(find_quiet_cut(&samples, 900, 2_000), 950);
        assert_eq!(find_quiet_cut(&samples, 1_000, 2_000), 1_000);
    }

    #[test]
    fn chunker_cuts_contiguous_chunks_within_bounds() {
        let dir = temp_dir("chunker");
        let mut seed = 3;
        let total = 16_000 * 100;
        let mut samples = noise(total, 0.3, &mut seed);
        // 每 17 秒有 0.5 秒停頓
        for start in (0..total).step_by(16_000 * 17) {
            let end = (start + 8_000).min(total);
            for sample in &mut samples[start..end] {
                *sample = 0.0;
            }
        }
        let mut chunker = Chunker::new(dir.clone(), 16_000 * 20, 16_000 * 30);
        for part in samples.chunks(10_000) {
            chunker.push(part).unwrap();
        }
        let chunks = chunker.finish().unwrap();
        assert!(chunks.len() >= 4);
        assert_eq!(chunks[0].start_ms, 0);
        assert_eq!(chunks.last().unwrap().end_ms, 100_000);
        for pair in chunks.windows(2) {
            assert_eq!(pair[0].end_ms, pair[1].start_ms);
        }
        for chunk in &chunks[..chunks.len() - 1] {
            let length = chunk.end_ms - chunk.start_ms;
            assert!((20_000..=30_000).contains(&length), "length {length}");
            assert!(!chunk.is_silent);
            assert!(Path::new(&chunk.file_path).is_file());
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 每秒一個不同的音量，切出來的 WAV 才看得出是哪一秒
    fn numbered_seconds(seconds: usize) -> Vec<f32> {
        (0..seconds * 16_000)
            .map(|i| 0.01 * (i / 16_000 + 1) as f32 * if i % 2 == 0 { 1.0 } else { -1.0 })
            .collect()
    }

    #[test]
    fn ranges_cut_only_the_requested_times() {
        let dir = temp_dir("ranges");
        let range_list = [
            LectureRange { start_ms: 2_000, end_ms: 5_000 },
            LectureRange { start_ms: 5_000, end_ms: 6_000 },
            LectureRange { start_ms: 8_500, end_ms: 10_000 },
        ];
        // 一次推的長度不影響結果
        for piece in [700, 160_000] {
            let mut chunker = Chunker::for_ranges(dir.clone(), &range_list).unwrap();
            for part in numbered_seconds(10).chunks(piece) {
                chunker.push(part).unwrap();
            }
            assert_eq!(chunker.total_samples(), 160_000);
            let chunks = chunker.finish().unwrap();
            let times: Vec<_> = chunks.iter().map(|c| (c.start_ms, c.end_ms)).collect();
            assert_eq!(times, [(2_000, 5_000), (5_000, 6_000), (8_500, 10_000)]);
            // 第一段＝第 3～5 秒（音量 0.03～0.05），放大後的比例不變
            let samples = read_wav_as_f32(Path::new(&chunks[0].file_path)).unwrap();
            assert_eq!(samples.len(), 48_000);
            assert!((samples[0] / samples[47_998] - 0.6).abs() < 0.01);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ranges_past_the_end_are_missing_and_unordered_ranges_are_refused() {
        let dir = temp_dir("ranges-short");
        let inside = LectureRange { start_ms: 1_000, end_ms: 2_000 };
        let past_end = LectureRange { start_ms: 5_000, end_ms: 6_000 };
        let mut chunker = Chunker::for_ranges(dir.clone(), &[inside, past_end]).unwrap();
        chunker.push(&numbered_seconds(3)).unwrap();
        assert_eq!(chunker.finish().unwrap().len(), 1);
        assert!(Chunker::for_ranges(dir.clone(), &[past_end, inside]).is_err());
        assert!(Chunker::for_ranges(dir.clone(), &[LectureRange { start_ms: 5, end_ms: 5 }]).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn old_job_folders_go_except_the_ones_in_use() {
        let root = temp_dir("old-jobs");
        let long_ago = SystemTime::now() - OLD_JOB_AGE - Duration::from_secs(60);
        for name in ["old", "used", "new"] {
            std::fs::create_dir_all(root.join(name)).unwrap();
        }
        for name in ["old", "used"] {
            let dir = std::fs::File::open(root.join(name)).unwrap();
            dir.set_modified(long_ago).unwrap();
        }
        remove_old_jobs(&root, &["used".to_string()]);
        assert!(!root.join("old").exists());
        assert!(root.join("used").exists() && root.join("new").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn prepare_with_ranges_reads_a_real_file_again() {
        let root = temp_dir("prepare-ranges");
        let mut report = |_: &'static str, _: u64, _: Option<u64>| {};
        let whole = prepare_blocking(fixture("tone.m4a"), root.clone(), "a".into(), None, &[], &mut report).unwrap();
        let range = LectureRange { start_ms: 0, end_ms: whole.duration_ms };
        let again =
            prepare_blocking(fixture("tone.m4a"), root.clone(), "b".into(), Some(&[range]), &[], &mut report).unwrap();
        assert_eq!(again.duration_ms, whole.duration_ms);
        assert_eq!(again.chunks.len(), 1);
        assert_eq!((again.chunks[0].start_ms, again.chunks[0].end_ms), (0, whole.duration_ms));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn silent_and_tiny_chunks_are_not_written() {
        let dir = temp_dir("silent");
        let silent = write_chunk_file(&dir.join("a.wav"), 0, &vec![0.0005; 32_000], 0).unwrap();
        assert!(silent.is_silent);
        assert!(silent.file_path.is_empty());
        assert!(!dir.join("a.wav").exists());
        let tiny = write_chunk_file(&dir.join("b.wav"), 1, &vec![0.5; 100], 32_000).unwrap();
        assert!(tiny.is_silent);
        assert_eq!(tiny.start_ms, 2_000);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn quiet_recordings_are_amplified_up_to_the_limit() {
        let dir = temp_dir("gain");
        let path = dir.join("quiet.wav");
        let mut seed = 5;
        let samples = noise(16_000, 0.05, &mut seed);
        write_chunk_file(&path, 0, &samples, 0).unwrap();
        let written = read_wav_as_f32(&path).unwrap();
        let peak = written.iter().fold(0.0_f32, |max, s| max.max(s.abs()));
        let original_peak = samples.iter().fold(0.0_f32, |max, s| max.max(s.abs()));
        assert!((peak - original_peak * MAX_GAIN).abs() < 0.01, "peak {peak}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn split_cuts_a_chunk_into_two_contiguous_parts() {
        let dir = temp_dir("split");
        let path = dir.join("chunk-000.wav");
        let mut seed = 9;
        let mut samples = noise(16_000 * 10, 0.3, &mut seed);
        for sample in &mut samples[16_000 * 4..16_000 * 4 + 8_000] {
            *sample = 0.0;
        }
        write_chunk_file(&path, 0, &samples, 0).unwrap();
        let split = split_chunk_file(&path, None).unwrap();
        assert_eq!(split.first.start_ms, 0);
        assert_eq!(split.first.end_ms, split.second.start_ms);
        assert_eq!(split.second.end_ms, 10_000);
        assert!((4_000..=4_500).contains(&split.first.end_ms), "cut {}", split.first.end_ms);
        assert!(Path::new(&split.first.file_path).is_file());
        assert!(Path::new(&split.second.file_path).is_file());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn split_near_a_time_cuts_at_the_quiet_point_around_it() {
        let dir = temp_dir("split-near");
        let path = dir.join("chunk-000.wav");
        let mut seed = 11;
        let mut samples = noise(16_000 * 300, 0.3, &mut seed);
        // 安靜處在 95 秒；在 90 秒前後 15 秒內找，應該切在那裡，不是中間
        for sample in &mut samples[16_000 * 95..16_000 * 95 + 8_000] {
            *sample = 0.0;
        }
        write_chunk_file(&path, 0, &samples, 0).unwrap();
        let split = split_chunk_file(&path, Some(90_000)).unwrap();
        assert!((95_000..=95_500).contains(&split.first.end_ms), "cut {}", split.first.end_ms);
        assert_eq!(split.second.start_ms, split.first.end_ms);
        assert_eq!(split.second.end_ms, 300_000);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn split_near_a_time_past_the_end_stays_inside_the_chunk() {
        let dir = temp_dir("split-near-end");
        let path = dir.join("chunk-000.wav");
        let mut seed = 12;
        write_chunk_file(&path, 0, &noise(16_000 * 10, 0.3, &mut seed), 0).unwrap();
        let split = split_chunk_file(&path, Some(90_000)).unwrap();
        assert!(split.first.end_ms >= 500 && split.first.end_ms <= 9_500, "cut {}", split.first.end_ms);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn create_new_export_does_not_overwrite() {
        let dir = temp_dir("export");
        let path = dir.join("lecture.md");
        write_text_file(&path, "first", true).unwrap();
        assert_eq!(write_text_file(&path, "second", true), Err(ERROR_EXISTS.to_string()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "first");
        write_text_file(&path, "third", false).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "third");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn job_ids_are_checked_before_use() {
        assert!(is_valid_job_id("18c2f3a9b0"));
        assert!(!is_valid_job_id(""));
        assert!(!is_valid_job_id("../recordings"));
        assert!(!is_valid_job_id("a/b"));
    }

    #[test]
    fn paths_outside_the_jobs_folder_are_refused() {
        let root = temp_dir("inside");
        let job = root.join("job");
        std::fs::create_dir_all(&job).unwrap();
        let inside = job.join("chunk-000.wav");
        std::fs::write(&inside, b"x").unwrap();
        assert!(ensure_inside(&root, &inside).is_ok());
        assert!(ensure_inside(&root, &root).is_err());
        assert!(ensure_inside(&root, &root.join("job/../../")).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 每種格式都是 2 秒的 440 Hz 測試音（用 ffmpeg 產生，指令見 tests/fixtures/lecture/README.md）
    #[test]
    fn symphonia_decodes_every_common_format() {
        for name in [
            "tone-stereo-22050.wav",
            "tone.m4a",
            "tone.mp3",
            "tone.flac",
            "tone.ogg",
            "tone.opus",
            "tone.webm",
            "tone.caf",
        ] {
            let dir = temp_dir("decode");
            let mut report = |_: &'static str, _: u64, _: Option<u64>| {};
            let outcome = decode_into_chunks(Decoder::Symphonia, &fixture(name), &dir, None, &mut report)
                .unwrap_or_else(|e| panic!("{name}: {e:?}"));
            assert!(
                (1_900..=2_150).contains(&outcome.duration_ms),
                "{name}: {} ms",
                outcome.duration_ms
            );
            assert_eq!(outcome.chunks.len(), 1, "{name}");
            assert!(!outcome.chunks[0].is_silent, "{name}");
            assert!(!outcome.is_truncated, "{name}");
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn a_damaged_tail_keeps_the_decoded_part() {
        let dir = temp_dir("truncated");
        let source = std::fs::read(fixture("tone.mp3")).unwrap();
        let damaged = dir.join("damaged.mp3");
        let mut bytes = source[..source.len() / 2].to_vec();
        bytes.extend(std::iter::repeat_n(0xAB_u8, 4_000));
        std::fs::write(&damaged, bytes).unwrap();
        let mut report = |_: &'static str, _: u64, _: Option<u64>| {};
        let outcome = decode_into_chunks(Decoder::Symphonia, &damaged, &dir, None, &mut report).unwrap();
        assert!(outcome.duration_ms > 500, "{} ms", outcome.duration_ms);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_file_that_is_not_audio_is_unsupported() {
        let dir = temp_dir("not-audio");
        let source = dir.join("notes.m4a");
        std::fs::write(&source, "這不是音檔".repeat(200)).unwrap();
        let mut report = |_: &'static str, _: u64, _: Option<u64>| {};
        let result = decode_into_chunks(Decoder::Symphonia, &source, &dir, None, &mut report);
        assert!(matches!(result, Err(PrepareError::Unsupported(_))));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn prepare_reports_a_missing_file() {
        let root = temp_dir("missing");
        let mut report = |_: &'static str, _: u64, _: Option<u64>| {};
        let error = prepare_blocking(root.join("none.m4a"), root.clone(), "job".into(), None, &[], &mut report).unwrap_err();
        assert!(error.starts_with(ERROR_NOT_FOUND));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn prepare_falls_back_and_then_reports_unsupported() {
        let root = temp_dir("unsupported");
        let source = root.join("notes.txt");
        std::fs::write(&source, "plain text, not audio ".repeat(100)).unwrap();
        let mut report = |_: &'static str, _: u64, _: Option<u64>| {};
        let error = prepare_blocking(source, root.clone(), "job".into(), None, &[], &mut report).unwrap_err();
        assert!(error.starts_with(ERROR_UNSUPPORTED), "{error}");
        assert!(!root.join("job").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 手動測試一個真的長檔：LECTURE_SAMPLE=/path/to/lecture.m4a cargo test --lib long_lecture -- --ignored --nocapture
    #[test]
    #[ignore]
    fn long_lecture_sample() {
        let source = PathBuf::from(std::env::var("LECTURE_SAMPLE").expect("set LECTURE_SAMPLE"));
        let root = temp_dir("long");
        let started = Instant::now();
        let mut report = |_: &'static str, _: u64, _: Option<u64>| {};
        let prepared = prepare_blocking(source, root.clone(), "job".into(), None, &[], &mut report).unwrap();
        println!(
            "decoder={} duration={} ms chunks={} truncated={} in {:?}",
            prepared.decoder,
            prepared.duration_ms,
            prepared.chunks.len(),
            prepared.is_truncated,
            started.elapsed()
        );
        for chunk in &prepared.chunks {
            let size = std::fs::metadata(&chunk.file_path).map(|m| m.len()).unwrap_or(0);
            println!(
                "  #{} {}–{} ms ({} s) silent={} {} bytes",
                chunk.index,
                chunk.start_ms,
                chunk.end_ms,
                (chunk.end_ms - chunk.start_ms) / 1000,
                chunk.is_silent,
                size
            );
            assert!(size < 25 * 1024 * 1024);
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn afconvert_reads_a_file_and_the_pipeline_chunks_it() {
        let dir = temp_dir("afconvert");
        let mut report = |_: &'static str, _: u64, _: Option<u64>| {};
        let outcome = decode_into_chunks(Decoder::Afconvert, &fixture("tone.m4a"), &dir, None, &mut report).unwrap();
        assert!((1_900..=2_150).contains(&outcome.duration_ms), "{} ms", outcome.duration_ms);
        assert!(!dir.join(CONVERTED_FILE_NAME).exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
