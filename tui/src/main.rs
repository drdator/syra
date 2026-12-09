//! SYRA in a terminal: the engine, the songs and the sounds of the web app, played from the
//! keyboard. See tui/README.md.

mod app;
mod audio;
mod data;
mod export;
mod format;
mod input;
mod model;
mod samples;
mod scope;
#[cfg(test)]
mod tests;
mod ui;

use std::io::stdout;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use ratatui::crossterm::event::{self, DisableMouseCapture, EnableMouseCapture, Event};
use ratatui::crossterm::execute;

use app::App;
use audio::Audio;
use model::Song;

const USAGE: &str = "SYRA in a terminal: an acid groovebox.

  syra [SONG] [options]

  SONG                 a song file (.syra, as the web app saves them, or an older .syra.json);
                       without one, a demo song is loaded

  --demo NAME          start with this demo song (see --list-demos)
  --device NAME        play on the audio output whose name contains NAME
  --no-audio           run without sound
  --export FILE.wav    write the song to a WAV file and quit
  --list-devices       the audio outputs
  --list-demos         the demo songs
  -h, --help           this text

Inside: Space plays, ? shows the keys, q quits.";

struct Args {
    song: Option<PathBuf>,
    demo: Option<String>,
    device: Option<String>,
    no_audio: bool,
    export: Option<String>,
}

fn fail(text: &str) -> ExitCode {
    eprintln!("syra: {text}");
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let mut args = Args { song: None, demo: None, device: None, no_audio: false, export: None };
    let mut list = std::env::args().skip(1);
    while let Some(a) = list.next() {
        let mut value = |name: &str| list.next().ok_or(format!("{name} needs a value"));
        let taken = match a.as_str() {
            "-h" | "--help" => {
                println!("{USAGE}");
                return ExitCode::SUCCESS;
            }
            "--list-devices" => {
                for name in audio::output_names() {
                    println!("{name}");
                }
                return ExitCode::SUCCESS;
            }
            "--list-demos" => {
                for demo in &data::data().demos {
                    println!("{:<18} {}", demo.id, demo.name);
                }
                return ExitCode::SUCCESS;
            }
            "--no-audio" => {
                args.no_audio = true;
                Ok(())
            }
            "--demo" => value("--demo").map(|v| args.demo = Some(v)),
            "--device" => value("--device").map(|v| args.device = Some(v)),
            "--export" => value("--export").map(|v| args.export = Some(v)),
            other if other.starts_with('-') => Err(format!("unknown option {other} (try --help)")),
            other => {
                args.song = Some(PathBuf::from(other));
                Ok(())
            }
        };
        if let Err(why) = taken {
            return fail(&why);
        }
    }

    let song = match (&args.song, &args.demo) {
        (Some(path), _) => std::fs::read(path)
            .map_err(|e| format!("{}: {e}", path.display()))
            .and_then(|bytes| Song::from_file(&bytes)),
        (None, demo) => {
            let demos = &data::data().demos;
            let id = demo.clone().unwrap_or_else(|| demos[0].id.clone());
            let found = demos.iter().find(|d| d.id == id || d.name.to_lowercase() == id.to_lowercase());
            found
                .and_then(|d| data::demo_json(&d.id))
                .ok_or(format!("no demo called {id} (see --list-demos)"))
                .and_then(Song::from_json)
        }
    };
    let song = match song {
        Ok(song) => song,
        Err(why) => return fail(&why),
    };

    if let Some(out) = &args.export {
        // The whole arrangement, as the web app's Export in song mode.
        return match export::render_wav(&song.engine_json(&Default::default()), false, |_| true)
            .and_then(|bytes| std::fs::write(out, bytes).map_err(|e| e.to_string()))
        {
            Ok(()) => {
                println!("{out}");
                ExitCode::SUCCESS
            }
            Err(why) => fail(&format!("{out}: {why}")),
        };
    }

    let audio = if args.no_audio { Audio::silent("audio off") } else { Audio::open(args.device.as_deref()) };
    let label = if audio.running {
        format!("{} · {} kHz", audio.device, audio.sample_rate / 1000.0)
    } else {
        audio.device.clone()
    };
    let mut app = App::new(audio.host.clone(), !audio.running, label, song, args.song.clone());
    app.sample_rate = audio.sample_rate;
    if !audio.running && !args.no_audio {
        app.complain(&audio.device);
    }
    let truecolor = std::env::var("COLORTERM").is_ok_and(|v| v.contains("truecolor") || v.contains("24bit"));
    let mut view = ui::View::new(truecolor);

    let mut terminal = ratatui::init();
    let _ = execute!(stdout(), EnableMouseCapture);
    let restore = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = execute!(stdout(), DisableMouseCapture);
        restore(info);
    }));
    let result = (|| -> std::io::Result<()> {
        while !app.quit {
            app.tick();
            if let Some(why) = audio.take_error() {
                app.complain(&format!("Audio: {why}"));
            }
            terminal.draw(|frame| ui::draw(frame, &mut app, &mut view))?;
            // About thirty frames a second, sooner when a key arrives.
            let mut waiting = event::poll(Duration::from_millis(33))?;
            while waiting {
                match event::read()? {
                    Event::Key(k) => input::key(&mut app, &view, k),
                    Event::Mouse(m) => input::mouse(&mut app, &view, m),
                    _ => {}
                }
                waiting = event::poll(Duration::ZERO)?;
            }
        }
        Ok(())
    })();
    let _ = execute!(stdout(), DisableMouseCapture);
    ratatui::restore();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => fail(&e.to_string()),
    }
}
