//! The recordings on the sampler's pads, and the song file that holds them beside the song: the
//! web app's, read and written the same way (`src/model/samples.ts`, `src/model/file.ts`).
//!
//! A recording is mono, short and coarse: SAMPLE_RATE frames a second, twelve bits each (kept in
//! the high bits of sixteen), at most MAX_SECONDS long. A song names the recording of a pad by an
//! id made from its audio; the audio itself is in the song file, after the song:
//!
//! ```text
//! "SYRA", a version byte (1), three zero bytes, then chunks: a tag of four letters, the length
//! of the body (32 bits, little-endian), the body.
//!   "song"  the song as JSON, as a .syra.json file has it
//!   "smpl"  a recording: its rate and its frame count (32 bits each), 12 (its bits), the length
//!           of its id, the id, and the frames, two in three bytes
//! ```
//!
//! A file that does not start with "SYRA" is the text of a song alone, as files were before the
//! sampler.

use std::collections::HashMap;
use std::sync::Arc;

use syra_engine::math::round_js;

pub const PADS: usize = 8;
pub const SAMPLE_RATE: u32 = 26_040;
pub const MAX_SECONDS: usize = 5;
pub const MAX_FRAMES: usize = MAX_SECONDS * SAMPLE_RATE as usize;
pub const MIN_RATE: u32 = 4_000;
pub const MAX_RATE: u32 = 96_000;
pub const MAX_NAME: usize = 40;
/// The most steps a recording can be fitted to (see [`Sample::fit`]).
pub const MAX_FIT_STEPS: usize = 64;
const FILE_VERSION: u8 = 1;
const BITS: u8 = 12;
/// Zero crossings of the resampling filter on each side of a frame.
const SINC_ZEROS: f64 = 12.0;
/// Quieter than this (-60 dB) at the start of a piece of audio is not part of the sound.
const SILENCE: f64 = 0.001;

/// What a song says of the recording on a pad, and its audio when it is here (a song file from
/// before the sampler, or a song's JSON alone, names recordings without their audio).
#[derive(Clone, PartialEq, Debug)]
pub struct Sample {
    pub id: String,
    pub name: String,
    pub rate: u32,
    pub frames: usize,
    /// Fitted: the pad plays the part between its marks in this many steps (1..MAX_FIT_STEPS) at
    /// any tempo, and its Tune does nothing. 0: Tune sets its speed.
    pub fit: usize,
    /// The In and Out marks: the frames the pad plays, from `mark_in` up to `mark_out` (not
    /// included; `frames` is the end).
    pub mark_in: usize,
    pub mark_out: usize,
    /// Played backwards, from the Out mark to the In mark.
    pub reverse: bool,
    /// Frames over which the sound rises from silence where it starts playing and falls to it
    /// where it stops, in the order it plays.
    pub fade_in: usize,
    pub fade_out: usize,
    pub audio: Option<Arc<Vec<i16>>>,
}

impl Sample {
    /// A recording of these frames, named.
    pub fn new(name: &str, rate: u32, pcm: Vec<i16>) -> Sample {
        Sample {
            id: sample_id(rate, &pcm),
            name: name.chars().take(MAX_NAME).collect(),
            rate,
            frames: pcm.len(),
            fit: 0,
            mark_in: 0,
            mark_out: pcm.len(),
            reverse: false,
            fade_in: 0,
            fade_out: 0,
            audio: Some(Arc::new(pcm)),
        }
    }

    /// How it is played brought inside the recording, as the web app's sampleRefWith does: a
    /// mark outside it, or Out not two frames after In, put back where it is plainly; the fades
    /// cut to what is played, the fade in first.
    pub fn normalized(mut self) -> Sample {
        if self.fit > MAX_FIT_STEPS {
            self.fit = 0;
        }
        if self.mark_in > self.frames.saturating_sub(2) {
            self.mark_in = 0;
        }
        if self.mark_out < self.mark_in + 2 || self.mark_out > self.frames {
            self.mark_out = self.frames;
        }
        let length = self.mark_out - self.mark_in;
        self.fade_in = self.fade_in.min(length);
        self.fade_out = self.fade_out.min(length - self.fade_in);
        self
    }

    /// How it is played, as the fields that follow `frames` in a song's JSON of it (and the
    /// engine's), each left out where it is plain; in the web app's order.
    pub fn play_json(&self) -> String {
        let mut out = String::new();
        let mut put = |key: &str, v: String| out.push_str(&format!(",\"{key}\":{v}"));
        if self.fit > 0 {
            put("fit", self.fit.to_string());
        }
        if self.mark_in > 0 {
            put("in", self.mark_in.to_string());
        }
        if self.mark_out < self.frames {
            put("out", self.mark_out.to_string());
        }
        if self.reverse {
            put("reverse", "true".into());
        }
        if self.fade_in > 0 {
            put("fadeIn", self.fade_in.to_string());
        }
        if self.fade_out > 0 {
            put("fadeOut", self.fade_out.to_string());
        }
        out
    }

    /// The part between the marks cut into `slices` of the same length, in the order they play,
    /// as the web app's chopSample does: each keeps the recording, its direction and, where it
    /// divides, its fit; the fades of the whole stay at its ends, and every cut gets a fade of a
    /// millisecond each side. None if that is not 2..=8 slices of two frames or more.
    pub fn chopped(&self, slices: usize) -> Option<Vec<Sample>> {
        let length = self.mark_out - self.mark_in;
        if !(2..=8).contains(&slices) || length < slices * 2 {
            return None;
        }
        let cut = ((self.rate as f64 / 1000.0).round() as usize).max(1);
        let fit = if self.fit > 0 && self.fit.is_multiple_of(slices) { self.fit / slices } else { 0 };
        let edge = |k: usize| self.mark_in + ((length * k) as f64 / slices as f64).round() as usize;
        Some(
            (0..slices)
                .map(|k| {
                    let i = if self.reverse { slices - 1 - k } else { k };
                    Sample {
                        fit,
                        mark_in: edge(i),
                        mark_out: edge(i + 1),
                        fade_in: if k == 0 { self.fade_in } else { cut },
                        fade_out: if k == slices - 1 { self.fade_out } else { cut },
                        ..self.clone()
                    }
                    .normalized()
                })
                .collect(),
        )
    }
}

/// The id of a recording: two 32-bit hashes of its rate and frames, as the web app makes it.
pub fn sample_id(rate: u32, pcm: &[i16]) -> String {
    let mut a: u32 = 0x811c_9dc5 ^ rate;
    let mut b: u32 = 0x0100_0193 ^ pcm.len() as u32;
    for &frame in pcm {
        let v = frame as u16 as u32;
        a = (a ^ (v & 0xff)).wrapping_mul(0x0100_0193);
        a = (a ^ (v >> 8)).wrapping_mul(0x0100_0193);
        b = (b ^ v).wrapping_mul(0x85eb_ca6b);
        b ^= b >> 13;
    }
    format!("{a:08x}{b:08x}")
}

pub fn is_sample_id(id: &str) -> bool {
    id.len() == 16 && id.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// A file's name as the name of a recording: without its folder and its ending.
pub fn sample_name(path: &str) -> String {
    let base = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let base = match base.rfind('.') {
        Some(dot)
            if (1..=5).contains(&(base.len() - dot - 1))
                && base[dot + 1..].bytes().all(|c| c.is_ascii_alphanumeric()) =>
        {
            &base[..dot]
        }
        _ => base,
    };
    let base = base.trim();
    if base.is_empty() {
        "Sample".into()
    } else {
        base.chars().take(MAX_NAME).collect()
    }
}

/// A recording from a piece of audio: its channels summed to one, the silence before the sound
/// cut off, the first MAX_SECONDS of it kept, brought to SAMPLE_RATE (through a filter that takes
/// away what that rate cannot hold) and to twelve bits. None if there is no sound in it.
pub fn from_audio(channels: &[Vec<f32>], rate: f64) -> Option<Vec<i16>> {
    let n = channels.iter().map(Vec::len).max().unwrap_or(0);
    if n == 0 || !(rate > 0.0) {
        return None;
    }
    let at = |i: usize| {
        channels.iter().map(|c| c.get(i).copied().unwrap_or(0.0) as f64).sum::<f64>() / channels.len() as f64
    };
    let from = (0..n).find(|i| at(*i).abs() >= SILENCE)?;
    let length = (n - from).min((MAX_SECONDS as f64 * rate).ceil() as usize);
    let mono: Vec<f64> = (0..length).map(|i| Some(at(from + i)).filter(|v| v.is_finite()).unwrap_or(0.0)).collect();

    let target = SAMPLE_RATE as f64;
    let frames = (round_js(length as f64 * target / rate) as usize).clamp(2, MAX_FRAMES);
    let step = rate / target;
    // Going down in rate, the filter is as much wider as the rate is lower.
    let scale = (target / rate).min(1.0);
    let reach = SINC_ZEROS / scale;
    let mut pcm = Vec::with_capacity(frames);
    for i in 0..frames {
        let centre = i as f64 * step;
        let lo = (centre - reach).ceil().max(0.0) as usize;
        let hi = ((centre + reach).floor() as usize).min(length - 1);
        let mut sum = 0.0;
        for (j, v) in mono.iter().enumerate().take(hi + 1).skip(lo) {
            let x = (j as f64 - centre) * scale;
            let px = std::f64::consts::PI * x;
            let sinc = if x == 0.0 { 1.0 } else { px.sin() / px };
            // A Hann window over the filter's reach.
            let w = 0.5 + 0.5 * (px / SINC_ZEROS).cos();
            sum += v * sinc * w;
        }
        pcm.push((round_js((sum * scale).clamp(-1.0, 1.0) * 2047.0) as i16) << 4);
    }
    Some(pcm)
}

/// The audio of a WAV file with plain frames (8, 16, 24 or 32 bits, or 32-bit floats): its
/// channels and its rate. None if it is not one.
pub fn read_wav(bytes: &[u8]) -> Option<(Vec<Vec<f32>>, f64)> {
    let u16_at = |at: usize| bytes.get(at..at + 2).map(|b| u16::from_le_bytes([b[0], b[1]]));
    let u32_at = |at: usize| bytes.get(at..at + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let (mut format, mut count, mut rate, mut bits) = (0u16, 0usize, 0u32, 0u16);
    let mut at = 12;
    while at + 8 <= bytes.len() {
        let id = &bytes[at..at + 4];
        let size = u32_at(at + 4)? as usize;
        let body = at + 8;
        if id == b"fmt " && size >= 16 {
            format = u16_at(body)?;
            count = u16_at(body + 2)? as usize;
            rate = u32_at(body + 4)?;
            bits = u16_at(body + 14)?;
            // "Extensible": the real format is the first two bytes of a longer id.
            if format == 0xfffe && size >= 26 {
                format = u16_at(body + 24)?;
            }
        } else if id == b"data" {
            let float = format == 3 && bits == 32;
            if !float && !(format == 1 && matches!(bits, 8 | 16 | 24 | 32)) {
                return None;
            }
            if !(1..=8).contains(&count) || rate < 1 {
                return None;
            }
            let width = bits as usize / 8;
            let frames = size.min(bytes.len() - body) / (width * count);
            let mut channels = vec![Vec::with_capacity(frames); count];
            for i in 0..frames {
                for (c, channel) in channels.iter_mut().enumerate() {
                    let b = &bytes[body + (i * count + c) * width..];
                    channel.push(if float {
                        f32::from_le_bytes([b[0], b[1], b[2], b[3]])
                    } else {
                        match bits {
                            8 => (b[0] as f32 - 128.0) / 128.0,
                            16 => i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0,
                            24 => {
                                (((b[2] as i8 as i32) << 16) | ((b[1] as i32) << 8) | b[0] as i32) as f32 / 8_388_608.0
                            }
                            _ => (i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64 / 2_147_483_648.0) as f32,
                        }
                    });
                }
            }
            return Some((channels, rate as f64));
        }
        at = body.checked_add(size)?.checked_add(size & 1)?;
    }
    None
}

/// The recording in an audio file, for a pad. Only WAV files are read here.
pub fn sample_from_file(path: &std::path::Path) -> Result<Sample, String> {
    let shown = path.display();
    let bytes = std::fs::read(path).map_err(|e| format!("Could not read {shown}: {e}"))?;
    let (channels, rate) = read_wav(&bytes).ok_or(format!("{shown} is not a WAV file with plain frames"))?;
    let pcm = from_audio(&channels, rate).ok_or(format!("{shown} is silent: there is nothing in it to sample"))?;
    Ok(Sample::new(&sample_name(&path.to_string_lossy()), SAMPLE_RATE, pcm))
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// What the engine is given: the frames as base64 of 16-bit little-endian numbers.
pub fn pcm_base64(pcm: &[i16]) -> String {
    let bytes: Vec<u8> = pcm.iter().flat_map(|v| v.to_le_bytes()).collect();
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n =
            (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        out.push(B64[(n >> 18) as usize] as char);
        out.push(B64[(n >> 12 & 63) as usize] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6 & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// Bytes that `frames` frames take in a file.
fn packed_len(frames: usize) -> usize {
    (frames * BITS as usize).div_ceil(8)
}

/// The frames as a file holds them: twelve bits each, two frames in three bytes (the low eight
/// bits of the first; its high four with the low four of the second; the high eight of the
/// second). A last frame alone takes two bytes.
fn pack(pcm: &[i16], out: &mut Vec<u8>) {
    for pair in pcm.chunks(2) {
        let a = (pair[0] >> 4) as u16 & 0xfff;
        let b = pair.get(1).map_or(0, |v| (*v >> 4) as u16 & 0xfff);
        out.push(a as u8);
        out.push((a >> 8) as u8 | ((b & 0xf) << 4) as u8);
        if pair.len() > 1 {
            out.push((b >> 4) as u8);
        }
    }
}

fn unpack(bytes: &[u8], frames: usize) -> Vec<i16> {
    let wide = |v: u16| (((v << 4) as i16) >> 4) << 4;
    let at = |i: usize| *bytes.get(i).unwrap_or(&0) as u16;
    let mut pcm = Vec::with_capacity(frames);
    let mut o = 0;
    while pcm.len() < frames {
        let (x, y) = (at(o), at(o + 1));
        pcm.push(wide(x | (y & 0xf) << 8));
        if pcm.len() < frames {
            pcm.push(wide(y >> 4 | at(o + 2) << 4));
        }
        o += 3;
    }
    pcm
}

/// The bytes of a song file: the song's JSON and the audio of its recordings, each once.
pub fn write_file(song_json: &str, samples: &[Option<Sample>; PADS]) -> Vec<u8> {
    let mut out = Vec::with_capacity(song_json.len() + 64);
    let chunk = |out: &mut Vec<u8>, tag: &[u8; 4], body: &[u8]| {
        out.extend_from_slice(tag);
        out.extend_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(body);
    };
    out.extend_from_slice(b"SYRA");
    out.extend_from_slice(&[FILE_VERSION, 0, 0, 0]);
    chunk(&mut out, b"song", song_json.as_bytes());
    let mut written: Vec<&str> = Vec::new();
    for sample in samples.iter().flatten() {
        let Some(audio) = &sample.audio else { continue };
        if written.contains(&sample.id.as_str()) {
            continue;
        }
        written.push(&sample.id);
        let mut body = Vec::with_capacity(10 + sample.id.len() + packed_len(audio.len()));
        body.extend_from_slice(&sample.rate.to_le_bytes());
        body.extend_from_slice(&(audio.len() as u32).to_le_bytes());
        body.push(BITS);
        body.push(sample.id.len() as u8);
        body.extend_from_slice(sample.id.as_bytes());
        pack(audio, &mut body);
        chunk(&mut out, b"smpl", &body);
    }
    out
}

/// The audio of the recordings in a file, by id (the id their audio makes, whatever the file
/// calls them), with their rates.
pub type Audio = HashMap<String, (u32, Arc<Vec<i16>>)>;

/// What a song file holds: the song's JSON, and the audio of its recordings.
pub fn read_file(bytes: &[u8]) -> Result<(String, Audio), String> {
    let mut audio = Audio::new();
    let text = |b: &[u8]| String::from_utf8(b.to_vec()).map_err(|_| "Not a song file.".to_string());
    if !bytes.starts_with(b"SYRA") {
        return Ok((text(bytes)?, audio));
    }
    match bytes.get(4) {
        Some(&FILE_VERSION) => {}
        Some(v) => return Err(format!("This file is of a newer kind ({v}) than this version of the app reads.")),
        None => return Err("The file is cut short.".into()),
    }
    let mut song = None;
    let mut at = 8;
    while at + 8 <= bytes.len() {
        let tag = &bytes[at..at + 4];
        let length = u32::from_le_bytes([bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]]) as usize;
        let body = bytes.get(at + 8..at + 8 + length).ok_or("The file is cut short.")?;
        at += 8 + length;
        if tag == b"song" {
            song = Some(text(body)?);
        } else if tag == b"smpl" && body.len() >= 10 {
            let rate = u32::from_le_bytes([body[0], body[1], body[2], body[3]]);
            let frames = u32::from_le_bytes([body[4], body[5], body[6], body[7]]) as usize;
            let Some(rest) = body.get(10 + body[9] as usize..) else { continue };
            if body[8] != BITS || !(MIN_RATE..=MAX_RATE).contains(&rate) {
                continue;
            }
            if !(2..=MAX_FRAMES).contains(&frames) || rest.len() < packed_len(frames) {
                continue;
            }
            let pcm = unpack(rest, frames);
            audio.insert(sample_id(rate, &pcm), (rate, Arc::new(pcm)));
        }
    }
    Ok((song.ok_or("Not a song file: it holds no song.")?, audio))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn tone(hz: f64, seconds: f64, rate: f64, level: f64) -> Vec<f32> {
        (0..(seconds * rate).round() as usize)
            .map(|i| (level * (2.0 * std::f64::consts::PI * hz * i as f64 / rate).cos()) as f32)
            .collect()
    }

    fn peak(pcm: &[i16]) -> f64 {
        pcm.iter().map(|v| (*v as f64 / 32768.0).abs()).fold(0.0, f64::max)
    }

    /// A WAV file of these frames: 16 bits, one channel.
    pub fn wav(frames: &[f32], rate: u32) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + 2 * frames.len() as u32).to_le_bytes());
        out.extend_from_slice(b"WAVEfmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&rate.to_le_bytes());
        out.extend_from_slice(&(2 * rate).to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&(2 * frames.len() as u32).to_le_bytes());
        for v in frames {
            out.extend_from_slice(&((*v * 32767.0).round() as i16).to_le_bytes());
        }
        out
    }

    #[test]
    fn the_id_is_the_web_apps() {
        // The same frames as src/model/samples.test.ts hashes, and what it gets.
        let pcm: Vec<i16> = (0..1000).map(|i| (((i * 7919) % 4096 - 2048) << 4) as i16).collect();
        assert_eq!(sample_id(SAMPLE_RATE, &pcm), WEB_ID);
        assert!(is_sample_id(WEB_ID));
        assert!(!is_sample_id("0123456789ABCDEF") && !is_sample_id("abc"));
        assert_ne!(sample_id(SAMPLE_RATE, &pcm[1..]), WEB_ID);
        assert_ne!(sample_id(22_050, &pcm), WEB_ID);
    }
    const WEB_ID: &str = "a763fdc27d56d9da";

    #[test]
    fn a_recording_is_mono_short_and_coarse() {
        let pcm = from_audio(&[tone(440.0, 0.5, 44_100.0, 0.8)], 44_100.0).unwrap();
        assert_eq!(pcm.len(), 13_020);
        assert!(pcm.iter().all(|v| v & 15 == 0));
        assert!((peak(&pcm[500..12_500]) - 0.8).abs() < 0.01);
        // The channels are summed; two that cancel are silence.
        let (left, right) = (tone(300.0, 0.2, 48_000.0, 0.6), tone(300.0, 0.2, 48_000.0, 0.2));
        let both = from_audio(&[left.clone(), right], 48_000.0).unwrap();
        assert!((peak(&both[300..both.len() - 300]) - 0.4).abs() < 0.01);
        assert!(from_audio(&[left.clone(), left.iter().map(|v| -v).collect()], 48_000.0).is_none());
        // What the rate cannot hold is taken away, not folded down.
        let high = from_audio(&[tone(18_000.0, 0.2, 48_000.0, 0.8)], 48_000.0).unwrap();
        assert!(peak(&high[300..high.len() - 300]) < 0.01);
        // The first five seconds, from where the sound starts.
        let mut long = vec![0.0f32; 22_050];
        long.extend(tone(200.0, 7.0, 22_050.0, 0.8));
        let cut = from_audio(&[long], 22_050.0).unwrap();
        assert_eq!(cut.len(), MAX_FRAMES);
        assert!(peak(&cut[..50]) > 0.5);
        assert!(from_audio(&[vec![0.0; 1000]], 22_050.0).is_none());
        assert!(from_audio(&[], 22_050.0).is_none());
    }

    #[test]
    fn a_wav_file_is_read() {
        let frames = tone(220.0, 0.1, 22_050.0, 0.5);
        let (channels, rate) = read_wav(&wav(&frames, 22_050)).unwrap();
        assert_eq!(rate, 22_050.0);
        assert_eq!(channels.len(), 1);
        assert_eq!(channels[0].len(), frames.len());
        assert!(channels[0].iter().zip(&frames).all(|(a, b)| (a - b).abs() < 1e-4));
        assert!(read_wav(b"{\"version\":3}").is_none());
        assert!(read_wav(&wav(&frames, 22_050)[..40]).is_none());
        let mut adpcm = wav(&frames, 22_050);
        adpcm[20] = 2;
        assert!(read_wav(&adpcm).is_none());
        assert_eq!(sample_name("/home/me/Kick 01.wav"), "Kick 01");
        assert_eq!(sample_name("C:\\s\\a.b.c.flac"), "a.b.c");
        assert_eq!(sample_name(".wav"), "Sample");
    }

    #[test]
    fn frames_go_into_a_file_and_come_back() {
        for frames in [2usize, 3, 4, 5, 1000, 1001] {
            let pcm: Vec<i16> = (0..frames as i32).map(|i| (((i * 7919) % 4096 - 2048) << 4) as i16).collect();
            let mut packed = Vec::new();
            pack(&pcm, &mut packed);
            assert_eq!(packed.len(), packed_len(frames));
            assert_eq!(unpack(&packed, frames), pcm);
        }
        let mut packed = Vec::new();
        pack(&[0x1230, 0x4560], &mut packed);
        assert_eq!(packed, [0x23, 0x61, 0x45]);
        assert_eq!(unpack(&[0x23, 0x61], 3), [0x1230, 0x0060, 0]);
        assert_eq!(pcm_base64(&[]), "");
        assert_eq!(pcm_base64(&[0x0201]), "AQI=");
        assert_eq!(pcm_base64(&[0x0201, 0x0403]), "AQIDBA==");
        assert_eq!(pcm_base64(&[0x0201, 0x0403, 0x0605]), "AQIDBAUG");
    }

    #[test]
    fn a_file_holds_the_song_and_its_recordings() {
        let a = Sample::new("a", SAMPLE_RATE, from_audio(&[tone(440.0, 0.05, 26_040.0, 0.7)], 26_040.0).unwrap());
        let b = Sample::new("b", 11_025, vec![16, -16, 32, 48, -32768]);
        let named = Sample { audio: None, ..Sample::new("gone", SAMPLE_RATE, vec![1 << 4; 9]) };
        let samples = [Some(a.clone()), None, Some(b.clone()), Some(a.clone()), Some(named), None, None, None];
        let bytes = write_file("{\"version\":3}", &samples);
        assert_eq!(&bytes[..12], b"SYRA\x01\0\0\0song");
        let (song, audio) = read_file(&bytes).unwrap();
        assert_eq!(song, "{\"version\":3}");
        // Each recording once, and only those whose audio is here.
        assert_eq!(audio.len(), 2);
        assert_eq!(audio[&a.id], (a.rate, a.audio.clone().unwrap()));
        assert_eq!(audio[&b.id], (b.rate, b.audio.clone().unwrap()));
        // Text alone is a song from before the sampler.
        assert_eq!(read_file(b"{\"version\":3}").unwrap(), ("{\"version\":3}".to_string(), Audio::new()));
        // What is wrong with a file is said.
        assert!(read_file(&bytes[..bytes.len() - 3]).unwrap_err().contains("cut short"));
        assert!(read_file(&bytes[..8]).unwrap_err().contains("holds no song"));
        let mut newer = bytes.clone();
        newer[4] = 9;
        assert!(read_file(&newer).unwrap_err().contains("newer kind"));
        assert!(read_file(&[0xff, 0xfe, 0x00]).unwrap_err().contains("Not a song file"));
        // A chunk of a later version is passed over.
        let mut longer = bytes[..8].to_vec();
        longer.extend_from_slice(b"note\x02\0\0\0hi");
        longer.extend_from_slice(&bytes[8..]);
        assert_eq!(read_file(&longer).unwrap().1.len(), 2);
    }
}
