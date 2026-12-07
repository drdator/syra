//! The engine on the computer's audio output. The engine itself (`syra_engine::host::Host`) is
//! made for this: messages are posted from this thread, the audio thread renders and never waits.
//! It is made with a scope, the last samples of every channel, for the scopes view to draw.

use std::sync::{Arc, Mutex};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use syra_engine::host::Host;

/// Frames rendered per call into the engine.
const CHUNK: usize = 2048;

pub struct Audio {
    pub host: Arc<Host>,
    pub sample_rate: f64,
    /// The output's name, or why there is none.
    pub device: String,
    /// False when nothing plays the engine: the app then applies its messages itself.
    pub running: bool,
    error: Arc<Mutex<Option<String>>>,
    _stream: Option<cpal::Stream>,
}

fn name_of(device: &cpal::Device) -> String {
    device.description().map(|d| d.name().to_string()).unwrap_or_else(|_| "unknown".into())
}

/// The names of the outputs, the default one first.
pub fn output_names() -> Vec<String> {
    let host = cpal::default_host();
    let first = host.default_output_device().map(|d| name_of(&d));
    let mut names: Vec<String> = first.clone().into_iter().collect();
    if let Ok(devices) = host.output_devices() {
        names.extend(devices.map(|d| name_of(&d)).filter(|n| Some(n) != first.as_ref()));
    }
    names
}

impl Audio {
    /// An engine nothing plays: for tests, for `--no-audio` and for when there is no output.
    pub fn silent(reason: &str) -> Audio {
        let host = Arc::new(Host::with_scope(48_000.0).expect("a sample rate"));
        Audio {
            host,
            sample_rate: 48_000.0,
            device: reason.into(),
            running: false,
            error: Arc::default(),
            _stream: None,
        }
    }

    /// Start the engine on the default output, or on the one whose name contains `want`.
    pub fn open(want: Option<&str>) -> Audio {
        match Audio::try_open(want) {
            Ok(a) => a,
            Err(reason) => Audio::silent(&format!("no audio: {reason}")),
        }
    }

    fn try_open(want: Option<&str>) -> Result<Audio, String> {
        let cpal_host = cpal::default_host();
        let device = match want {
            None => cpal_host.default_output_device().ok_or("no output device")?,
            Some(w) => {
                let w = w.to_lowercase();
                cpal_host
                    .output_devices()
                    .map_err(|e| e.to_string())?
                    .find(|d| name_of(d).to_lowercase().contains(&w))
                    .ok_or(format!("no output called \"{w}\""))?
            }
        };
        let supported = device.default_output_config().map_err(|e| e.to_string())?;
        let format = supported.sample_format();
        let config: cpal::StreamConfig = supported.into();
        let sample_rate = config.sample_rate as f64;
        let host = Arc::new(Host::with_scope(sample_rate).ok_or("bad sample rate")?);
        let error: Arc<Mutex<Option<String>>> = Arc::default();
        let stream = match format {
            SampleFormat::F32 => build::<f32>(&device, config, &host, &error),
            SampleFormat::I16 => build::<i16>(&device, config, &host, &error),
            SampleFormat::U16 => build::<u16>(&device, config, &host, &error),
            SampleFormat::I32 => build::<i32>(&device, config, &host, &error),
            SampleFormat::F64 => build::<f64>(&device, config, &host, &error),
            SampleFormat::I8 => build::<i8>(&device, config, &host, &error),
            SampleFormat::U8 => build::<u8>(&device, config, &host, &error),
            other => Err(format!("unsupported sample format {other}")),
        }?;
        stream.play().map_err(|e| e.to_string())?;
        Ok(Audio { host, sample_rate, device: name_of(&device), running: true, error, _stream: Some(stream) })
    }

    /// What the output has complained about since the last call, if anything.
    pub fn take_error(&self) -> Option<String> {
        self.error.lock().ok().and_then(|mut e| e.take())
    }
}

fn build<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    host: &Arc<Host>,
    error: &Arc<Mutex<Option<String>>>,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32>,
{
    let channels = config.channels as usize;
    let host = Arc::clone(host);
    let error = Arc::clone(error);
    let mut left = vec![0f32; CHUNK];
    let mut right = vec![0f32; CHUNK];
    device
        .build_output_stream(
            config,
            move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
                for chunk in data.chunks_mut(CHUNK * channels) {
                    let n = chunk.len() / channels;
                    host.render(&mut left[..n], &mut right[..n]);
                    for (i, frame) in chunk.chunks_mut(channels).enumerate() {
                        if channels == 1 {
                            frame[0] = T::from_sample((left[i] + right[i]) * 0.5);
                            continue;
                        }
                        frame[0] = T::from_sample(left[i]);
                        frame[1] = T::from_sample(right[i]);
                        for extra in frame.iter_mut().skip(2) {
                            *extra = T::EQUILIBRIUM;
                        }
                    }
                }
            },
            move |e| {
                if let Ok(mut slot) = error.lock() {
                    *slot = Some(e.to_string());
                }
            },
            None,
        )
        .map_err(|e| e.to_string())
}
