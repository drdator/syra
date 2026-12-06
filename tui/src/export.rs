//! A song as a WAV file: rendered by a fresh engine, faster than it plays, exactly as the web
//! app's Export does it (the engine's `RenderPlan`, then 16 bits with the same dither).

use serde_json::Value;
use syra_engine::engine::render::RenderPlan;
use syra_engine::engine::synth_core::SynthCore;
use syra_engine::math::round_js;

/// The sample rate of an exported file, as in the web app.
pub const RENDER_RATE: f64 = 44_100.0;

/// The dither's random numbers: the web app's generator, so that the files come out the same.
struct Dither(i32);

impl Dither {
    fn next(&mut self) -> f64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= ((x as u32) >> 17) as i32;
        x ^= x << 5;
        self.0 = x;
        (x as u32) as f64 / 4_294_967_296.0
    }

    fn quantize(&mut self, x: f32) -> i16 {
        let x = if x.is_nan() { 0.0 } else { x as f64 };
        let dither = self.next() - self.next();
        round_js(x * 32767.0 + dither).clamp(-32768.0, 32767.0) as i16
    }
}

/// Render `song_json`: the whole arrangement once in song mode, four bars of the selected
/// patterns in pattern mode, and two seconds for what rings on. `progress` hears 0..1; when it
/// returns false the render is given up.
pub fn render_wav(
    song_json: &str,
    pattern_mode: bool,
    mut progress: impl FnMut(f32) -> bool,
) -> Result<Vec<u8>, String> {
    let song: Value = serde_json::from_str(song_json).map_err(|e| e.to_string())?;
    let mut core = SynthCore::new(RENDER_RATE).ok_or("bad sample rate")?;
    let mut plan = RenderPlan::start(&mut core, Some(&song), pattern_mode, 4.0, f64::NAN);
    let frames = plan.total_frames;
    let data_bytes = frames * 4;
    let mut out: Vec<u8> = Vec::with_capacity(44 + data_bytes);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_bytes as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&2u16.to_le_bytes()); // channels
    out.extend_from_slice(&(RENDER_RATE as u32).to_le_bytes());
    out.extend_from_slice(&(RENDER_RATE as u32 * 4).to_le_bytes()); // bytes a second
    out.extend_from_slice(&4u16.to_le_bytes()); // bytes a frame
    out.extend_from_slice(&16u16.to_le_bytes()); // bits a sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_bytes as u32).to_le_bytes());

    let mut dither = Dither(0x5eed1234);
    let mut left = vec![0f32; 4096];
    let mut right = vec![0f32; 4096];
    while plan.done < frames {
        let n = plan.render(&mut core, &mut left, &mut right);
        if n == 0 {
            return Err("the render ended early".into());
        }
        for i in 0..n {
            out.extend_from_slice(&dither.quantize(left[i]).to_le_bytes());
            out.extend_from_slice(&dither.quantize(right[i]).to_le_bytes());
        }
        if !progress(plan.done as f32 / frames as f32) {
            return Err("cancelled".into());
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data::demo_json;
    use crate::model::Song;

    #[test]
    fn a_song_renders_to_a_wav_file() {
        let mut song = Song::from_json(demo_json("voltage").unwrap()).unwrap();
        song.set_length(2);
        let wav = render_wav(&song.to_json(), false, |_| true).unwrap();
        // Two bars at 126 bpm and two seconds of tail, 44.1 kHz, 16 bits, stereo.
        let seconds = 2.0 * 4.0 * 60.0 / song.tempo + 2.0;
        let frames = (wav.len() - 44) / 4;
        assert!((frames as f64 - seconds * RENDER_RATE).abs() < 2.0, "{frames}");
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(wav[40..44].try_into().unwrap()) as usize, wav.len() - 44);
        let peak = wav[44..].chunks(2).map(|b| i16::from_le_bytes([b[0], b[1]]).unsigned_abs()).max().unwrap();
        assert!(peak > 3000, "{peak}");
        // The same song renders to the same file.
        assert!(wav == render_wav(&song.to_json(), false, |_| true).unwrap());
    }

    #[test]
    fn a_render_can_be_given_up() {
        let song = Song::from_json(demo_json("voltage").unwrap()).unwrap();
        assert_eq!(render_wav(&song.to_json(), true, |_| false).unwrap_err(), "cancelled");
    }
}
