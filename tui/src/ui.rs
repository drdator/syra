//! Drawing: the whole screen from the app's state, every frame. Also remembers where things
//! were drawn (`View::hits`), so that a click can be traced back to what it landed on.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier, Style};
use ratatui::Frame;

use crate::app::{
    grid_rows, menu_items, App, Item, MenuItem, Overlay, Pending, Play, PromptKind, Row, Tab, MIX_COLS, SONG_ROWS,
    TABS, TAB_COUNT,
};
use crate::data::{data, Kind, DEVICES, DEVICE_NAMES};
use crate::format::{label, readout};
use crate::model::SAMPLER_KIT;
use crate::model::{pattern_name, track_kind, Pattern, TrackKind, BANKS, NOTE_NAMES, SLOTS, STEPS};
use crate::scope::{BANDS, CHANNELS};

/// The mixer's channel strips: one for each instrument (the master's row comes after them).
const STRIPS: usize = DEVICES.len();

/// Something on the screen that can be clicked.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Hit {
    Tab(usize),
    Play,
    Mode(bool),
    /// The tempo and the shuffle in the top bar.
    Tempo,
    Shuffle,
    /// A line of a list of controls; `bar` is where its value bar is (x, width), if it has one.
    Item {
        pane: usize,
        index: usize,
        bar: Option<(u16, u16)>,
    },
    Cell {
        row: usize,
        col: usize,
    },
    Bank(usize),
    Slot(usize),
    Mix {
        row: usize,
        col: usize,
        bar: Option<(u16, u16)>,
    },
    SongCell {
        row: usize,
        bar: usize,
    },
    Ruler(usize),
    Menu(usize),
}

/// What drawing keeps between frames: how far each list is scrolled, and where things are.
pub struct View {
    pub hits: Vec<(Rect, Hit)>,
    scroll: [[usize; 2]; TAB_COUNT],
    grid_scroll: [usize; TAB_COUNT],
    pub song_scroll: usize,
    /// Bars of the arrangement that fit on the screen.
    pub song_bars: usize,
    truecolor: bool,
    frame: u64,
}

impl View {
    pub fn new(truecolor: bool) -> View {
        View {
            hits: Vec::new(),
            scroll: [[0; 2]; TAB_COUNT],
            grid_scroll: [0; TAB_COUNT],
            song_scroll: 0,
            song_bars: 16,
            truecolor,
            frame: 0,
        }
    }

    /// What is at a place on the screen: the last thing drawn there.
    pub fn hit(&self, x: u16, y: u16) -> Option<Hit> {
        self.hits
            .iter()
            .rev()
            .find(|(r, _)| x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height)
            .map(|(_, h)| *h)
    }
}

// The web app's palette.
const DESK: u32 = 0x17181a;
const CELL: u32 = 0x26292d;
const CELL_ALT: u32 = 0x1e2023;
const CELL_LIT: u32 = 0x3d4148;
const CURSOR: u32 = 0x5d636d;
const LINE: u32 = 0x3a3c40;
const INK: u32 = 0xefeae0;
const INK2: u32 = 0xb3b0a8;
const INK3: u32 = 0x7f7e79;
const INK4: u32 = 0x55544f;
const COOL: u32 = 0x8ab4f0;
const LCD: u32 = 0xffd59a;
const OK: u32 = 0x6fd68a;
const REC: u32 = 0xff3b30;
/// The colour of each tab: the instruments' own, as in the web app.
const HUES: [u32; TAB_COUNT] =
    [0xff5a47, 0xff9838, 0xf7d046, 0xf1ead9, 0x6fd68a, 0xee8fc6, 0x8ab4f0, 0x8ab4f0, 0x3dd6cc, 0xefeae0];

fn mix(a: u32, b: u32, t: f64) -> u32 {
    let ch = |shift: u32| {
        let (x, y) = (((a >> shift) & 255) as f64, ((b >> shift) & 255) as f64);
        ((x + (y - x) * t).round() as u32) << shift
    };
    ch(16) | ch(8) | ch(0)
}

/// The nearest of a terminal's 256 colours, for terminals without 24-bit colour.
fn nearest_256(r: u8, g: u8, b: u8) -> u8 {
    const LEVELS: [i32; 6] = [0, 95, 135, 175, 215, 255];
    let near = |v: u8| (0..6).min_by_key(|i| (LEVELS[*i] - v as i32).abs()).unwrap_or(0);
    let (ri, gi, bi) = (near(r), near(g), near(b));
    let dist = |x: i32, y: i32, z: i32| (x - r as i32).pow(2) + (y - g as i32).pow(2) + (z - b as i32).pow(2);
    let cube = dist(LEVELS[ri], LEVELS[gi], LEVELS[bi]);
    let grey_i = ((r as i32 + g as i32 + b as i32) / 3 - 8).clamp(0, 230) / 10;
    let grey = 8 + 10 * grey_i;
    if dist(grey, grey, grey) < cube {
        232 + grey_i as u8
    } else {
        16 + 36 * ri as u8 + 6 * gi as u8 + bi as u8
    }
}

struct Cv<'a> {
    buf: &'a mut Buffer,
    truecolor: bool,
}

impl Cv<'_> {
    fn c(&self, hex: u32) -> Color {
        let (r, g, b) = ((hex >> 16) as u8, (hex >> 8) as u8, hex as u8);
        if self.truecolor {
            Color::Rgb(r, g, b)
        } else {
            Color::Indexed(nearest_256(r, g, b))
        }
    }

    fn fg(&self, hex: u32) -> Style {
        Style::default().fg(self.c(hex))
    }

    fn on(&self, fg: u32, bg: u32) -> Style {
        Style::default().fg(self.c(fg)).bg(self.c(bg))
    }

    /// Write text, cut off at `right` and at the edge of the screen. Returns the column after it.
    fn text(&mut self, x: u16, y: u16, right: u16, s: &str, style: Style) -> u16 {
        let area = self.buf.area;
        let right = right.min(area.x + area.width);
        if y < area.y || y >= area.y + area.height || x >= right {
            return x;
        }
        self.buf.set_stringn(x, y, s, (right - x) as usize, style).0
    }

    fn fill(&mut self, r: Rect, style: Style) {
        let r = r.intersection(self.buf.area);
        self.buf.set_style(r, style);
    }

    /// A box with a title. Returns the space inside it.
    fn frame(&mut self, r: Rect, title: &str, line: u32, title_colour: u32) -> Rect {
        if r.width < 2 || r.height < 2 {
            return Rect::new(r.x, r.y, 0, 0);
        }
        let style = self.fg(line);
        let (x1, y1) = (r.x + r.width - 1, r.y + r.height - 1);
        let bar = "─".repeat(r.width as usize - 2);
        self.text(r.x, r.y, x1 + 1, &format!("┌{bar}┐"), style);
        self.text(r.x, y1, x1 + 1, &format!("└{bar}┘"), style);
        for y in r.y + 1..y1 {
            self.text(r.x, y, x1 + 1, "│", style);
            self.text(x1, y, x1 + 1, "│", style);
        }
        if !title.is_empty() {
            let bold = self.fg(title_colour).add_modifier(Modifier::BOLD);
            self.text(r.x + 2, r.y, x1, &format!(" {title} "), bold);
        }
        Rect::new(r.x + 1, r.y + 1, r.width - 2, r.height - 2)
    }

    /// A knob as a bar: filled from the left, or from the centre for a knob with one.
    fn bar(&mut self, x: u16, y: u16, w: u16, frac: f64, bipolar: bool, hue: u32, track: u32) {
        const EIGHTHS: [&str; 9] = [" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"];
        let frac = frac.clamp(0.0, 1.0);
        let style = self.on(hue, track);
        let right = x + w;
        // A knob with a centre has it between two cells: an even number of them is used.
        let cells = if bipolar { w - w % 2 } else { w };
        let half = (cells / 2) as f64;
        for k in 0..w {
            let at = k as f64;
            let glyph = if !bipolar {
                EIGHTHS[((frac * w as f64 - at).clamp(0.0, 1.0) * 8.0).round() as usize]
            } else if k >= cells {
                " "
            } else if frac >= 0.5 {
                // To the right of the centre the bar grows as any bar does.
                let filled = ((frac * cells as f64).min(at + 1.0) - at.max(half)).max(0.0);
                if at >= half && filled > 0.0 {
                    EIGHTHS[(filled * 8.0).round() as usize]
                } else if frac == 0.5 && at == half {
                    "▏"
                } else {
                    " "
                }
            } else {
                // To the left there are only whole and half cells to draw with.
                let filled = (half.min(at + 1.0) - (frac * cells as f64).max(at)).max(0.0);
                if at < half && filled >= 0.75 {
                    "█"
                } else if at < half && filled >= 0.25 {
                    "▐"
                } else {
                    " "
                }
            };
            self.text(x + k, y, right, glyph, style);
        }
    }
}

/// A selector's choice as the panel words it: the registry has them as short ids.
fn pretty(option: &str) -> String {
    match option {
        "off" => "Off",
        "master" => "Master",
        "bass1" => "Bass 1",
        "bass2" => "Bass 2",
        "drumA" => "Drum A",
        "drumB" => "Drum B",
        "chord" => "Chords",
        "lp" => "Low-pass",
        "bp" => "Band-pass",
        "saw" => "Saw",
        "square" => "Square",
        "beat" => "Every beat",
        other => other,
    }
    .into()
}

fn left(s: &str, w: usize) -> String {
    let cut: String = s.chars().take(w).collect();
    format!("{cut:<w$}")
}

fn right(s: &str, w: usize) -> String {
    let cut: String = s.chars().take(w).collect();
    format!("{cut:>w$}")
}

/// Keep `sel` inside a window of `rows` lines starting at `scroll`.
fn follow(scroll: &mut usize, sel: usize, rows: usize, total: usize) {
    if rows == 0 {
        return;
    }
    if sel < *scroll {
        *scroll = sel;
    } else if sel >= *scroll + rows {
        *scroll = sel + 1 - rows;
    }
    *scroll = (*scroll).min(total.saturating_sub(rows));
}

pub fn draw(frame: &mut Frame, app: &mut App, view: &mut View) {
    let area = frame.area();
    view.hits.clear();
    view.frame += 1;
    let mut cv = Cv { buf: frame.buffer_mut(), truecolor: view.truecolor };
    let base = cv.on(INK, DESK);
    cv.fill(area, base);
    if area.width < 60 || area.height < 12 {
        cv.text(
            area.x + 1,
            area.y,
            area.x + area.width,
            "SYRA needs a window of 60 x 12 characters or more (80 x 24 is right).",
            base,
        );
        return;
    }
    top_bar(&mut cv, app, view, area);
    if app.scope_view {
        scopes(&mut cv, app, Rect::new(area.x, area.y + 1, area.width, area.height - 2));
        footer(&mut cv, app, area);
        if app.overlay.is_some() {
            overlay(&mut cv, app, view, area);
        }
        return;
    }
    tabs(&mut cv, app, view, area);
    let body = Rect::new(area.x, area.y + 2, area.width, area.height - 3);
    match app.tab {
        Tab::Effects => {
            let half = body.width / 2;
            controls(&mut cv, app, view, Rect::new(body.x, body.y, half, body.height), 0, "Effects");
            controls(
                &mut cv,
                app,
                view,
                Rect::new(body.x + half, body.y, body.width - half, body.height),
                1,
                "Dynamics",
            );
        }
        Tab::Mixer => mixer(&mut cv, app, view, body),
        Tab::Song => {
            let side = 30.min(body.width / 2);
            controls(&mut cv, app, view, Rect::new(body.x, body.y, side, body.height), 0, "Song");
            arrangement(&mut cv, app, view, Rect::new(body.x + side, body.y, body.width - side, body.height));
        }
        tab => {
            // The grid takes what its sixteen steps need; the controls get the rest.
            let cw = ((body.width as i32 - 46) / 16).clamp(2, 4) as u16;
            let side = (body.width - (8 + 16 * cw)).min(46);
            controls(&mut cv, app, view, Rect::new(body.x, body.y, side, body.height), 0, tab.name());
            grid(&mut cv, app, view, Rect::new(body.x + side, body.y, body.width - side, body.height), cw);
        }
    }
    footer(&mut cv, app, area);
    if app.overlay.is_some() {
        overlay(&mut cv, app, view, area);
    }
}

fn top_bar(cv: &mut Cv, app: &App, view: &mut View, area: Rect) {
    let (y, end) = (area.y, area.x + area.width);
    let t = &app.transport;
    let mut x = cv.text(area.x + 1, y, end, "SYRA", cv.fg(INK).add_modifier(Modifier::BOLD)) + 2;
    let play = if t.playing { cv.on(DESK, OK) } else { cv.on(INK, CELL_LIT) };
    let x0 = x;
    x = cv.text(x, y, end, if t.playing { " ■ Stop " } else { " ▶ Play " }, play.add_modifier(Modifier::BOLD));
    view.hits.push((Rect::new(x0, y, x - x0, 1), Hit::Play));
    x += 2;
    for (name, song_mode) in [(" Pattern ", false), (" Song ", true)] {
        let style = if t.song_mode == song_mode { cv.on(DESK, INK) } else { cv.on(INK3, CELL) };
        let x0 = x;
        x = cv.text(x, y, end, name, style);
        view.hits.push((Rect::new(x0, y, x - x0, 1), Hit::Mode(song_mode)));
    }
    x += 2;
    let lcd = cv.fg(LCD);
    let dim = cv.fg(INK3);
    let (bar, step) = if t.playing {
        (t.step / 16 + 1, t.step.rem_euclid(16) + 1)
    } else {
        (if t.song_mode { t.start_bar as i64 + 1 } else { 1 }, 1)
    };
    x = cv.text(x, y, end, "Bar ", dim);
    x = cv.text(x, y, end, &format!("{bar:<3}"), lcd);
    x = cv.text(x, y, end, " Step ", dim);
    x = cv.text(x, y, end, &format!("{step:02}"), lcd);
    let bpm = if t.playing && t.song_mode { t.bpm } else { app.song.tempo };
    // The tempo and the shuffle are turned here with the mouse, so the shuffle shows at 0 too,
    // where there is room for all of it.
    let x0 = x + 2;
    x = cv.text(x0, y, end, &format!("{}", (bpm * 10.0).round() / 10.0), lcd);
    x = cv.text(x, y, end, " bpm", dim);
    view.hits.push((Rect::new(x0, y, x.saturating_sub(x0), 1), Hit::Tempo));
    let shuffle = format!("shuffle {}%", (app.song.shuffle * 100.0).round());
    let x0 = x + 2;
    if x0 + shuffle.chars().count() as u16 <= end {
        x = cv.text(x0, y, end, &shuffle, dim);
        view.hits.push((Rect::new(x0, y, x - x0, 1), Hit::Shuffle));
    }
    // The song's name at the right, with a star while it has changes that are not saved. A name
    // too long for the room is cut; the star stays.
    let star = if app.dirty { " *" } else { "" };
    let room = (end.saturating_sub(x + 3)) as usize;
    let whole = app.song.name.chars().count() + star.len();
    let shown = if whole <= room {
        format!("{}{star}", app.song.name)
    } else if room > star.len() + 1 {
        let cut: String = app.song.name.chars().take(room - star.len() - 1).collect();
        format!("{}…{star}", cut.trim_end())
    } else {
        star.trim_start().chars().take(room).collect()
    };
    let w = shown.chars().count() as u16;
    if w > 0 {
        cv.text(end - w - 1, y, end, &shown, cv.fg(INK2));
    }
}

fn tabs(cv: &mut Cv, app: &App, view: &mut View, area: Rect) {
    const SHORT: [&str; TAB_COUNT] = ["B1", "B2", "DA", "DB", "Ch", "Sm", "Fl", "FX", "Mx", "Sg"];
    let (y, end) = (area.y + 1, area.x + area.width);
    // Every tab by its whole name where there is room for that. Where there is not, the tabs
    // are named in short from the last one back, as many as it takes; never the one that shows.
    let mut names: Vec<&str> = TABS.iter().map(|t| t.name()).collect();
    let width = |names: &[&str]| names.iter().map(|n| n.chars().count() + 3).sum::<usize>() - 1;
    for i in (0..TAB_COUNT).rev() {
        if width(&names) <= area.width as usize {
            break;
        }
        if app.tab != TABS[i] {
            names[i] = SHORT[i];
        }
    }
    let mut x = area.x;
    for (i, tab) in TABS.iter().enumerate() {
        let selected = app.tab == *tab;
        let name = names[i];
        let x0 = x;
        if selected {
            x = cv.text(x, y, end, &format!("{} {name}", tab.key()), cv.on(DESK, HUES[i]).add_modifier(Modifier::BOLD));
        } else {
            x = cv.text(x, y, end, &format!("{}", tab.key()), cv.fg(HUES[i]));
            x = cv.text(x, y, end, &format!(" {name}"), cv.fg(INK3));
        }
        view.hits.push((Rect::new(x0, y, x - x0 + 1, 1), Hit::Tab(i)));
        x += 1;
    }
}

fn footer(cv: &mut Cv, app: &App, area: Rect) {
    let (y, end) = (area.y + area.height - 1, area.x + area.width);
    if let Some(export) = &app.export {
        let text =
            format!(" Exporting {} … {}%   Esc gives up", export.path.display(), (export.progress * 100.0) as u32);
        cv.text(area.x, y, end, &text, cv.fg(LCD));
        return;
    }
    if let Some((text, error, _)) = &app.status {
        cv.text(area.x + 1, y, end, text, cv.fg(if *error { REC } else { OK }));
        return;
    }
    let pane = app.pane[app.tab.index()];
    let hint = match (app.tab, pane) {
        _ if app.scope_view => "Tab waves / spectra  w back  Space play  p pattern / song  t tempo  1-0 a tab",
        (Tab::Mixer, _) => "←↑↓→ move  - = turn  _ + far  m s d mute solo dist  ⌫ default",
        (Tab::Song, 1) => "←→ bar  - = pattern  Enter put  x silence  c v bar  [ ] length  l loop  b start  e edit",
        (Tab::Effects, _) | (_, 0) => "↑↓ choose  ←→ turn  ⇧←→ far  Enter switch  ⌫ default  Tab pane",
        (Tab::Filter, _) => "←→ step  Enter trigger  , . pattern  [ ] length  { } shift  r random  X clear",
        (Tab::DrumA | Tab::DrumB, _) => {
            "arrows  Enter hit  a accent  * roll  % chance  , . pattern  [ ] length  r random  Tab pane"
        }
        (Tab::Sampler, _) => {
            "arrows  Enter hit  a accent  * roll  % chance  - = pitch  l load a sample  , . pattern  r random  Tab pane"
        }
        _ => "arrows  Enter note  - = pitch  a accent  s slide  o octave",
    };
    let fixed = "? keys  q quit";
    let fixed_w = fixed.chars().count() as u16 + 1;
    cv.text(area.x + 1, y, end.saturating_sub(fixed_w + 1), hint, cv.fg(INK3));
    cv.text(end - fixed_w, y, end, fixed, cv.fg(INK2));
}

// ----------------------------------------------------------------------------------------------
// The scopes
// ----------------------------------------------------------------------------------------------

/// The scopes view: a box for each instrument and one for the master, with its number in the
/// corner and its sound drawn in dots, after the scopes of the trackers of the nineties. A box
/// shows the wave, as an oscilloscope does, or the spectrum.
fn scopes(cv: &mut Cv, app: &App, r: Rect) {
    const NAMES: [&str; CHANNELS] = ["Bass 1", "Bass 2", "Drum A", "Drum B", "Chords", "Sampler", "Master"];
    const KEYS: [&str; CHANNELS] = ["1", "2", "3", "4", "5", "6", "M"];
    const BLACK: u32 = 0x000000;
    // Four boxes in a row and two rows; the master's, the last, is as wide as two.
    const COLS: usize = 4;
    const ROWS: usize = CHANNELS.div_ceil(COLS);
    if r.width < 4 * COLS as u16 || r.height < 3 * ROWS as u16 {
        return;
    }
    // One grid of lines, shared by the boxes: xs and ys are where its lines are.
    let xs: Vec<u16> = (0..=COLS).map(|i| r.x + ((r.width - 1) as usize * i / COLS) as u16).collect();
    let ys: Vec<u16> = (0..=ROWS).map(|j| r.y + ((r.height - 1) as usize * j / ROWS) as u16).collect();
    let line = cv.fg(LINE);
    for y in r.y..r.y + r.height {
        for x in r.x..r.x + r.width {
            let (col, row) = (xs.iter().position(|v| *v == x), ys.iter().position(|v| *v == y));
            let glyph = match (col, row) {
                (Some(i), Some(j)) => [["┌", "┬", "┐"], ["├", "┼", "┤"], ["└", "┴", "┘"]][if j == 0 {
                    0
                } else if j == ROWS {
                    2
                } else {
                    1
                }][if i == 0 {
                    0
                } else if i == COLS {
                    2
                } else {
                    1
                }],
                (Some(_), None) => "│",
                (None, Some(_)) => "─",
                (None, None) => continue,
            };
            // No line through the master's box.
            let glyph = match (col, y > ys[ROWS - 1], y == ys[ROWS]) {
                (Some(i), true, true) if i == COLS - 1 => "─",
                (Some(i), true, false) if i == COLS - 1 => continue,
                _ => glyph,
            };
            cv.text(x, y, x + 1, glyph, line);
        }
    }
    for c in 0..CHANNELS {
        let (col, row) = (c % COLS, c / COLS);
        let to = if c + 1 == CHANNELS { COLS } else { col + 1 };
        let inner = Rect::new(xs[col] + 1, ys[row] + 1, xs[to] - xs[col] - 1, ys[row + 1] - ys[row] - 1);
        // The instruments in their own colours; the master in the pale blue of the old scopes.
        let hue = if c + 1 < CHANNELS { HUES[c] } else { COOL };
        cv.fill(inner, cv.on(hue, BLACK));
        let (w, h) = (inner.width as usize, inner.height as usize);
        let end = inner.x + inner.width;
        if app.scope_spectrum {
            // A bar for a column, or wider ones with a gap between them when there is room.
            let wide = w.div_ceil(BANDS);
            let bars = w / wide;
            let (mut levels, mut peaks) = (vec![0f32; bars], vec![0f32; bars]);
            app.scopes.bars(c, false, &mut levels);
            app.scopes.bars(c, true, &mut peaks);
            const EIGHTHS: [&str; 9] = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
            for k in 0..bars {
                let filled = (levels[k] * h as f32 * 8.0).round() as usize;
                let mark = ((peaks[k] * h as f32 * 8.0).round() as usize).min(h * 8 - 1);
                for line in 0..h {
                    // Lines are counted from the bottom; a bar is darker at its foot.
                    let glyph = EIGHTHS[filled.saturating_sub(line * 8).min(8)];
                    let shade = mix(hue, BLACK, 0.5 * (1.0 - line as f64 / (h.max(2) - 1) as f64));
                    // The mark a peak leaves, where the bar has fallen away from it.
                    let (glyph, ink) = if glyph == " " && mark / 8 == line && mark > filled {
                        (if mark % 8 < 4 { "▁" } else { "▔" }, mix(hue, INK, 0.45))
                    } else {
                        (glyph, shade)
                    };
                    let y = inner.y + (h - 1 - line) as u16;
                    for dx in 0..if wide >= 3 { wide - 1 } else { wide } {
                        cv.text(inner.x + (k * wide + dx) as u16, y, end, glyph, cv.on(ink, BLACK));
                    }
                }
            }
        } else {
            // Dots, two across a cell and four down it, and two samples to a column of dots: a
            // steady wave is a line of them, noise a cloud.
            const DOTS: [[u8; 4]; 2] = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]];
            /// How much a wave is magnified before it is bent to fit (see below).
            const GAIN: f32 = 1.8;
            let mut trace = vec![0f32; w * 4];
            app.scopes.trace(c, app.sample_rate, &mut trace);
            let mut cells = vec![0u8; w * h];
            // Silence is one row of dots, the middle one, not a wave caught between two rows.
            let (middle, last) = ((h * 2) as f32, (h * 4 - 1) as f32);
            for (k, v) in trace.iter().enumerate() {
                // Bent, not cut off: a quiet wave is drawn large and a loud one still fits.
                let y = (middle - (v * GAIN).tanh() * middle).round().clamp(0.0, last) as usize;
                cells[y / 4 * w + k / 4] |= DOTS[k / 2 % 2][y % 4];
            }
            for (i, dots) in cells.iter().enumerate().filter(|(_, dots)| **dots != 0) {
                let glyph = char::from_u32(0x2800 + *dots as u32).unwrap_or(' ').to_string();
                cv.text(inner.x + (i % w) as u16, inner.y + (i / w) as u16, end, &glyph, cv.on(hue, BLACK));
            }
        }
        // The number in the corner, over whatever is drawn there.
        let x = cv.text(inner.x, inner.y, end, KEYS[c], cv.on(INK, BLACK).add_modifier(Modifier::BOLD));
        cv.text(x + 1, inner.y, end, NAMES[c], cv.on(mix(hue, BLACK, 0.25), BLACK));
    }
}

// ----------------------------------------------------------------------------------------------
// Lists of controls
// ----------------------------------------------------------------------------------------------

/// What a line reads: its name, and its value as text.
fn item_text(app: &App, item: Item) -> (String, String) {
    let d = data();
    let a = &app.song.arr;
    match item {
        Item::Head(name) => (name.into(), String::new()),
        Item::Param(i) => (label(i, app.chord_mode()).into(), readout(i, app.song.params[i], app.chord_mode())),
        Item::Preset(device) => {
            ("Preset".into(), app.preset(device).map_or("Custom".into(), |p| d.presets[device][p].name.clone()))
        }
        Item::Voice(SAMPLER_KIT) => ("Pad".into(), app.pad_name(app.pad())),
        Item::Voice(kit) => {
            ("Voice".into(), d.kits[kit][app.cur[app.tab.index()].0.min(d.kits[kit].len() - 1)].name.clone())
        }
        Item::Sample => (
            "Sample".into(),
            match &app.song.samples[app.pad()] {
                Some(s) if s.audio.is_some() => format!("{:.2} s  Enter: another", s.frames as f64 / s.rate as f64),
                Some(_) => "no audio  Enter: load".into(),
                None => "none  Enter: load".into(),
            },
        ),
        Item::Fit => (
            "Fit".into(),
            match &app.song.samples[app.pad()] {
                Some(s) if s.fit > 0 => match app.fit_part(s.fit) {
                    Some(part) => format!("{part}  {} steps", s.fit),
                    None => format!("{} steps", s.fit),
                },
                Some(_) => "off  Enter: 1, 1/2, 1/4 of the pattern".into(),
                None => "-".into(),
            },
        ),
        Item::Play(what) => {
            let s = app.song.samples[app.pad()].as_ref();
            let secs = |f: usize| s.map_or("-".into(), |s| format!("{:.3} s", f as f64 / s.rate as f64));
            let ms = |f: usize| s.map_or("-".into(), |s| format!("{} ms", (1000.0 * f as f64 / s.rate as f64).round()));
            match what {
                Play::In => ("In".into(), secs(s.map_or(0, |s| s.mark_in))),
                Play::Out => ("Out".into(), secs(s.map_or(0, |s| s.mark_out))),
                Play::Move => (
                    "Move".into(),
                    s.map_or("-".into(), |s| {
                        format!(
                            "{:.3}–{:.3} s  In and Out together",
                            s.mark_in as f64 / s.rate as f64,
                            s.mark_out as f64 / s.rate as f64
                        )
                    }),
                ),
                Play::Reverse => ("Reverse".into(), if s.is_some_and(|s| s.reverse) { "On" } else { "Off" }.into()),
                Play::FadeIn => ("Fade in".into(), ms(s.map_or(0, |s| s.fade_in))),
                Play::FadeOut => ("Fade out".into(), ms(s.map_or(0, |s| s.fade_out))),
                Play::Copy => (
                    "Copy pad".into(),
                    match s {
                        Some(s) if s.audio.is_some() => "Enter: its sample and knobs".into(),
                        _ => "-".into(),
                    },
                ),
                Play::Paste => (
                    "Paste pad".into(),
                    match &app.pad_clip {
                        Some((s, _)) => {
                            format!("Enter: {}", if s.name.is_empty() { "the copied pad" } else { &s.name })
                        }
                        None => "nothing copied".into(),
                    },
                ),
            }
        }
        Item::Name => ("Name".into(), app.song.name.clone()),
        Item::Tempo => ("Tempo".into(), format!("{} bpm", app.song.tempo)),
        Item::Shuffle => ("Shuffle".into(), format!("{} %", (app.song.shuffle * 100.0).round())),
        Item::Mode => ("Play".into(), if app.transport.song_mode { "Song" } else { "Pattern" }.into()),
        Item::Length => ("Length".into(), format!("{} bar{}", a.length, if a.length == 1 { "" } else { "s" })),
        Item::LoopOn => ("Loop".into(), if a.loop_on { "On" } else { "Off" }.into()),
        Item::LoopStart => ("From".into(), format!("bar {}", a.loop_start + 1)),
        Item::LoopEnd => ("To".into(), format!("bar {}", a.loop_end)),
    }
}

fn controls(cv: &mut Cv, app: &mut App, view: &mut View, r: Rect, pane: usize, title: &str) {
    let ti = app.tab.index();
    let hue = HUES[ti];
    let focused = app.pane[ti] == pane;
    let inner = cv.frame(r, title, if focused { hue } else { LINE }, if focused { hue } else { INK3 });
    let items = app.items(app.tab, pane);
    let selected = app.selected_item(pane).map(|_| app.sel[ti][pane]);
    if inner.width < 16 || inner.height == 0 {
        return;
    }
    let rows = inner.height as usize;
    follow(&mut view.scroll[ti][pane], selected.unwrap_or(0), rows, items.len());
    let scroll = view.scroll[ti][pane];
    let (x, end) = (inner.x, inner.x + inner.width);
    // name (8) + a gap, then the value: a bar and its readout, or text.
    let vx = x + 10;
    let vw = inner.width - 10;
    let text_w = 10.min(vw.saturating_sub(5));
    let bar_w = vw - text_w - 1;
    for (line, (i, item)) in items.iter().enumerate().skip(scroll).take(rows).enumerate() {
        let y = inner.y + line as u16;
        let (name, value) = item_text(app, *item);
        if let Item::Head(_) = item {
            let dim = cv.fg(INK3);
            let x1 = cv.text(x + 1, y, end, &name, dim.add_modifier(Modifier::BOLD));
            cv.text(x1 + 1, y, end, &"─".repeat(end.saturating_sub(x1 + 2) as usize), cv.fg(LINE));
            continue;
        }
        let here = focused && selected == Some(i);
        let bg = if here { CELL_LIT } else { DESK };
        cv.fill(Rect::new(x, y, inner.width, 1), cv.on(INK, bg));
        cv.text(x, y, end, if here { "▸" } else { " " }, cv.on(hue, bg));
        cv.text(x + 1, y, vx, &left(&name, 8), cv.on(if here { INK } else { INK2 }, bg));
        let ink = cv.on(if here { INK } else { INK2 }, bg);
        let choice = |cv: &mut Cv, text: &str| {
            let x1 = cv.text(vx, y, end, "‹ ", cv.on(INK4, bg));
            let x1 = cv.text(x1, y, end.saturating_sub(2), text, ink);
            cv.text(x1, y, end, " ›", cv.on(INK4, bg));
        };
        let switch = |cv: &mut Cv, on: bool, waiting: bool| {
            if on {
                cv.text(vx, y, end, "● On", cv.on(hue, bg));
            } else {
                cv.text(vx, y, end, "○ Off", cv.on(INK3, bg));
            }
            if waiting {
                cv.text(vx + 7, y, end, "waits for the bar", cv.on(LCD, bg));
            }
        };
        let mut bar = None;
        match item {
            Item::Param(p) => {
                let spec = &data().params[*p];
                if app.song.is_automated(*p) {
                    cv.text(x + 9, y, end, "~", cv.on(COOL, bg));
                }
                match spec.kind {
                    Kind::Knob => {
                        cv.bar(vx, y, bar_w, app.song.params[*p], spec.bipolar, hue, if here { CURSOR } else { CELL });
                        cv.text(vx + bar_w + 1, y, end, &right(&value, text_w as usize), ink);
                        bar = Some((vx, bar_w));
                    }
                    Kind::Select => choice(cv, &pretty(&value)),
                    Kind::Switch => switch(cv, app.switch_on(*p), app.queued.contains_key(p)),
                }
            }
            Item::Shuffle => {
                cv.bar(vx, y, bar_w, app.song.shuffle, false, hue, if here { CURSOR } else { CELL });
                cv.text(vx + bar_w + 1, y, end, &right(&value, text_w as usize), ink);
                bar = Some((vx, bar_w));
            }
            Item::LoopOn => switch(cv, app.song.arr.loop_on, false),
            Item::Preset(_) | Item::Voice(_) | Item::Mode => choice(cv, &value),
            _ => {
                cv.text(vx, y, end, &value, ink);
            }
        }
        view.hits.push((Rect::new(x, y, inner.width, 1), Hit::Item { pane, index: i, bar }));
    }
    if app.tab == Tab::Song && pane == 0 {
        song_notes(cv, app, inner, items.len() as u16 + 1);
    }
}

/// Under the song's controls: what the song holds that this app plays but cannot edit.
fn song_notes(cv: &mut Cv, app: &App, inner: Rect, from: u16) {
    let s = &app.song;
    let mut lines: Vec<String> = Vec::new();
    if !s.automation.is_empty() {
        let controls = (0..s.params.len()).filter(|p| s.is_automated(*p)).count();
        lines.push(format!("Automation on {controls} control{}", if controls == 1 { "" } else { "s" }));
    }
    if !s.tempo_map.is_empty() {
        lines.push("A tempo track".into());
    }
    if !s.arr.sections.is_empty() {
        lines.push(format!("{} sections", s.arr.sections.len()));
    }
    if lines.is_empty() {
        return;
    }
    lines.push("(played in song mode;".into());
    lines.push(" edited in the web app)".into());
    for (k, line) in lines.iter().enumerate() {
        let y = inner.y + from + k as u16;
        if y < inner.y + inner.height {
            cv.text(inner.x + 1, y, inner.x + inner.width, line, cv.fg(INK3));
        }
    }
}

// ----------------------------------------------------------------------------------------------
// A pattern's grid
// ----------------------------------------------------------------------------------------------

/// A sounding step, `cw` characters wide; `linked` runs on into the next step (a slide, a tie).
fn block(cw: u16, linked: bool) -> String {
    if linked {
        "█".repeat(cw as usize)
    } else if cw == 2 {
        "█▌".into()
    } else {
        format!("{} ", "█".repeat(cw as usize - 1))
    }
}

fn grid(cv: &mut Cv, app: &mut App, view: &mut View, r: Rect, cw: u16) {
    let ti = app.tab.index();
    let Some(track) = app.tab.track() else { return };
    let hue = HUES[ti];
    let bright = mix(hue, 0xffffff, 0.55);
    let focused = app.pane[ti] == 1;
    let name = pattern_name(app.song.selected[track]);
    let inner =
        cv.frame(r, &format!("Pattern {name}"), if focused { hue } else { LINE }, if focused { hue } else { INK3 });
    if inner.width < 16 * cw + 3 || inner.height < 3 {
        return;
    }
    let end = inner.x + inner.width;
    let rows = grid_rows(track);
    let cur = &mut app.cur[ti];
    cur.0 = cur.0.min(rows.len() - 1);
    cur.1 = cur.1.min(STEPS - 1);
    let (crow, ccol) = *cur;
    let pattern = app.song.pattern(track).clone();
    let length = pattern.length();
    let playhead = app.playhead(track);
    let lw = (inner.width - 16 * cw).min(11);
    let gx = inner.x + lw;

    // The pattern's bank and number, and how long it is.
    let (bank, slot) = app.slot_of(track);
    let active = app.transport.active[track];
    let mut x = inner.x;
    for b in 0..BANKS {
        let style = if b == bank { cv.on(DESK, hue).add_modifier(Modifier::BOLD) } else { cv.fg(INK3) };
        cv.text(x, inner.y, end, ["A", "B", "C", "D"][b], style);
        view.hits.push((Rect::new(x, inner.y, 2, 1), Hit::Bank(b)));
        x += 2;
    }
    x += 1;
    for s in 0..SLOTS {
        let index = bank * SLOTS + s;
        let sounding = app.transport.playing && active == index as i16;
        let style = if s == slot {
            cv.on(DESK, hue).add_modifier(Modifier::BOLD)
        } else if sounding {
            cv.fg(hue).add_modifier(Modifier::UNDERLINED)
        } else if app.song.patterns[track][index].is_silent() {
            cv.fg(INK4)
        } else {
            cv.fg(INK)
        };
        cv.text(x, inner.y, end, &format!("{}", s + 1), style);
        view.hits.push((Rect::new(x, inner.y, 2, 1), Hit::Slot(s)));
        x += 2;
    }
    let waiting = app.transport.playing && !app.transport.song_mode && active != app.song.selected[track] as i16;
    let note =
        if waiting { format!("next: {name}") } else { format!("{length} step{}", if length == 1 { "" } else { "s" }) };
    let w = note.chars().count() as u16;
    if end > x + w + 1 {
        cv.text(end - w, inner.y, end, &note, cv.fg(if waiting { LCD } else { INK3 }));
    }

    // The step numbers, with the playhead.
    for col in 0..STEPS {
        let text = if col % 4 == 0 { format!("{}", col + 1) } else { "·".into() };
        let style = if playhead == Some(col) {
            cv.on(DESK, LCD).add_modifier(Modifier::BOLD)
        } else if col >= length {
            cv.fg(INK4)
        } else if focused && col == ccol {
            cv.fg(INK).add_modifier(Modifier::BOLD)
        } else {
            cv.fg(INK3)
        };
        cv.text(gx + col as u16 * cw, inner.y + 1, end, &left(&text, cw as usize), style);
    }

    let visible = (inner.height - 2) as usize;
    follow(&mut view.grid_scroll[ti], crow, visible, rows.len());
    let kit = match track_kind(track) {
        TrackKind::Drum(kit) => Some(kit),
        _ => None,
    };
    let chord_track = track_kind(track) == TrackKind::Chord;
    for (line, (ri, row)) in rows.iter().enumerate().skip(view.grid_scroll[ti]).take(visible).enumerate() {
        let y = inner.y + 2 + line as u16;
        let here = focused && ri == crow;
        let (text, colour) = match row {
            Row::Note(n) => {
                (NOTE_NAMES[*n as usize].to_string(), if NOTE_NAMES[*n as usize].contains('#') { INK4 } else { INK2 })
            }
            Row::Chord => ("Chord".into(), INK3),
            Row::Oct => ("Oct".into(), INK3),
            Row::Accent => (if lw >= 7 { "Accent" } else { "Acc" }.into(), INK3),
            Row::Slide => (if chord_track { "Tie" } else { "Slide" }.into(), INK3),
            Row::Voice(v) if kit == Some(SAMPLER_KIT) => {
                // A pad by its number and its recording's name; dim while it makes no sound.
                // (A long name is cut where the label ends.)
                let heard = app.song.samples[*v].as_ref().is_some_and(|s| s.audio.is_some());
                let named = app.song.samples[*v].as_ref().is_some_and(|s| !s.name.is_empty());
                (
                    if lw >= 6 || named { app.pad_name(*v) } else { format!("P{}", v + 1) },
                    if heard { INK2 } else { INK4 },
                )
            }
            Row::Voice(v) => {
                let voice = &data().kits[kit.unwrap_or(0)][*v];
                (if lw >= 11 { voice.name.clone() } else { voice.id.to_uppercase() }, INK2)
            }
            Row::Trig => ("Trig".into(), INK2),
        };
        let style = if here { cv.fg(INK).add_modifier(Modifier::BOLD) } else { cv.fg(colour) };
        cv.text(inner.x, y, gx, &left(&text, lw as usize - 1), style);
        for col in 0..STEPS {
            let x = gx + col as u16 * cw;
            let bg = if here && col == ccol {
                CURSOR
            } else if playhead == Some(col) {
                CELL_LIT
            } else if col >= length {
                DESK
            } else if (col / 4) % 2 == 0 {
                CELL
            } else {
                CELL_ALT
            };
            let faded = col >= length;
            let tint = |c: u32| if faded { mix(c, DESK, 0.6) } else { c };
            let (glyph, fg): (String, u32) = match (&pattern, row) {
                (Pattern::Notes { steps, .. }, _) => {
                    let s = steps[col];
                    match row {
                        Row::Note(n) if s.gate && s.note == *n => {
                            (block(cw, s.slide), if s.accent { bright } else { hue })
                        }
                        Row::Chord if s.gate => {
                            let short = &data().chord_types[s.chord as usize % data().chord_types.len()].short;
                            (if short.chars().count() > cw as usize { "°".into() } else { short.clone() }, INK)
                        }
                        Row::Oct if s.oct > 0 => ("+".into(), if s.gate { INK } else { INK4 }),
                        Row::Oct if s.oct < 0 => ("−".into(), if s.gate { COOL } else { INK4 }),
                        Row::Accent if s.accent => ("●".into(), if s.gate { bright } else { INK4 }),
                        Row::Slide if s.slide => {
                            (if chord_track { "‿" } else { "↗" }.into(), if s.gate { hue } else { INK4 })
                        }
                        Row::Oct | Row::Accent | Row::Slide if s.gate => ("·".into(), INK4),
                        _ => (String::new(), INK4),
                    }
                }
                (Pattern::Drums { rows, rolls, chance, pitch, .. }, Row::Voice(v)) => {
                    // A hit with a chance is a lighter block, the lighter the lower the chance;
                    // a pitched hit starts with an arrow up or down; a rolled hit ends in the
                    // number of times it plays.
                    let mut glyph = block(cw, false);
                    if pitch[*v][col] != 0 && cw > 1 {
                        let arrow = if pitch[*v][col] > 0 { '↑' } else { '↓' };
                        glyph = std::iter::once(arrow).chain(glyph.chars().skip(1)).collect();
                    }
                    if chance[*v][col] < 100 {
                        let shade = if chance[*v][col] >= 75 {
                            "▓"
                        } else if chance[*v][col] >= 50 {
                            "▒"
                        } else {
                            "░"
                        };
                        glyph = glyph.replace(['█', '▌'], shade);
                    }
                    if rolls[*v][col] > 1 {
                        let keep = glyph.chars().count().saturating_sub(if cw > 2 { 2 } else { 1 });
                        glyph = glyph.chars().take(keep).chain(rolls[*v][col].to_string().chars()).collect();
                    }
                    match rows[*v][col] {
                        0 => (String::new(), INK4),
                        1 => (glyph, hue),
                        _ => (glyph, bright),
                    }
                }
                (Pattern::Trigs { steps, .. }, _) if steps[col] => (block(cw, false), hue),
                _ => (String::new(), INK4),
            };
            cv.text(x, y, end, &left(&glyph, cw as usize), cv.on(tint(fg), bg));
            view.hits.push((Rect::new(x, y, cw, 1), Hit::Cell { row: ri, col }));
        }
    }
}

// ----------------------------------------------------------------------------------------------
// The mixer
// ----------------------------------------------------------------------------------------------

/// A peak (1 = full scale) as a part of a meter that spans 48 dB.
fn meter_frac(peak: f32) -> f64 {
    if peak <= 0.0 {
        return 0.0;
    }
    ((20.0 * (peak as f64).log10() + 48.0) / 48.0).clamp(0.0, 1.0)
}

fn mixer(cv: &mut Cv, app: &mut App, view: &mut View, r: Rect) {
    let hue = HUES[Tab::Mixer.index()];
    let inner = cv.frame(r, "Mixer", hue, hue);
    if inner.width < 60 || inner.height < 8 {
        return;
    }
    let d = data();
    let end = inner.x + inner.width;
    let cur = &mut app.cur[Tab::Mixer.index()];
    cur.0 = cur.0.min(STRIPS);
    cur.1 = if cur.0 == STRIPS { 0 } else { cur.1.min(MIX_COLS.len() - 1) };
    let (crow, ccol) = *cur;
    let (name_w, meter_w, switch_w) = (8u16, 7u16, 5u16);
    let kw = ((inner.width - name_w - meter_w - 3 * switch_w) / 6).clamp(7, 13);
    let kx = inner.x + name_w + meter_w;
    let sx = kx + 6 * kw + 1;
    let per = if inner.height as usize > 3 * (STRIPS + 1) { 3 } else { 2 };
    for (k, title) in ["Level", "Pan", "Filter", "Delay", "Reverb", "Duck"].iter().enumerate() {
        cv.text(kx + k as u16 * kw, inner.y, end, title, cv.fg(INK3));
    }
    for row in 0..=STRIPS {
        let y = inner.y + 1 + row as u16 * per;
        if y + 1 >= inner.y + inner.height {
            break;
        }
        let colour = if row < STRIPS { HUES[row] } else { INK };
        let name = if row < STRIPS { DEVICE_NAMES[row] } else { "Master" };
        cv.text(inner.x, y, end, name, cv.fg(colour).add_modifier(Modifier::BOLD));
        if row < STRIPS {
            let peak = app.meters[row];
            cv.bar(
                inner.x + name_w,
                y,
                meter_w - 1,
                meter_frac(peak),
                false,
                if peak > 1.0 { REC } else { OK },
                CELL_ALT,
            );
        } else {
            for side in 0..2u16 {
                let peak = app.meters[STRIPS + side as usize];
                cv.bar(
                    inner.x + name_w,
                    y + side,
                    meter_w - 1,
                    meter_frac(peak),
                    false,
                    if peak > 0.98 { REC } else { OK },
                    CELL_ALT,
                );
            }
        }
        for (col, name) in MIX_COLS.iter().enumerate() {
            if row == STRIPS && col > 0 {
                break;
            }
            let p = if row < STRIPS { d.param(&format!("{}.{name}", DEVICES[row])) } else { d.param("master.level") };
            let here = crow == row && ccol == col;
            let v = app.song.params[p];
            if col < 6 {
                let x = kx + col as u16 * kw;
                let bw = kw - 1;
                cv.bar(x, y, bw, v, d.params[p].bipolar, colour, if here { CURSOR } else { CELL });
                let text = readout(p, v, 0.0).replace(" kHz", "k").replace(" Hz", "");
                let style = if here { cv.on(DESK, INK).add_modifier(Modifier::BOLD) } else { cv.fg(INK3) };
                cv.text(x, y + 1, x + bw, &left(&text, bw as usize), style);
                if app.song.is_automated(p) {
                    cv.text(x + bw - 1, y + 1, x + bw, "~", cv.fg(COOL));
                }
                view.hits.push((Rect::new(x, y, kw, 2), Hit::Mix { row, col, bar: Some((x, bw)) }));
            } else {
                let x = sx + (col as u16 - 6) * switch_w;
                let on = app.switch_on(p);
                let waiting = app.queued.contains_key(&p);
                let text = ["Dist", "Mute", "Solo"][col - 6];
                let lit = [LCD, REC, OK][col - 6];
                let style = if on { cv.on(DESK, lit).add_modifier(Modifier::BOLD) } else { cv.on(INK3, CELL) };
                let style = if waiting && (view.frame / 8) % 2 == 0 { cv.on(lit, CELL) } else { style };
                cv.text(x, y, end, text, style);
                if here {
                    cv.text(x, y + 1, end, "▔▔▔▔", cv.fg(INK));
                }
                view.hits.push((Rect::new(x, y, switch_w, 2), Hit::Mix { row, col, bar: None }));
            }
        }
    }
}

// ----------------------------------------------------------------------------------------------
// The arrangement
// ----------------------------------------------------------------------------------------------

fn arrangement(cv: &mut Cv, app: &mut App, view: &mut View, r: Rect) {
    let hue = HUES[Tab::Song.index()];
    let focused = app.pane[Tab::Song.index()] == 1;
    let a = app.song.arr.clone();
    let inner = cv.frame(
        r,
        &format!("Arrangement · {} bars", a.length),
        if focused { hue } else { LINE },
        if focused { hue } else { INK3 },
    );
    if inner.width < 20 || inner.height < 8 {
        return;
    }
    let end = inner.x + inner.width;
    let (lw, cw) = (8u16, 3u16);
    let gx = inner.x + lw;
    let visible = ((inner.width - lw) / cw) as usize;
    view.song_bars = visible;
    app.song_cur.0 = app.song_cur.0.min(5);
    app.song_cur.1 = app.song_cur.1.min(a.length - 1);
    let (crow, cbar) = app.song_cur;
    let t = app.transport;
    let playing_bar = if t.playing && t.song_mode { Some((t.step / 16) as usize) } else { None };
    // The view follows the cursor, or the music when the cursor is elsewhere.
    let target = match playing_bar {
        Some(bar) if !focused => bar,
        _ => cbar,
    };
    follow(&mut view.song_scroll, target, visible, a.length);
    let first = view.song_scroll;
    let bars = first..(first + visible).min(a.length);

    for bar in bars.clone() {
        let x = gx + (bar - first) as u16 * cw;
        let in_loop = a.loop_on && bar >= a.loop_start && bar < a.loop_end;
        let style = if playing_bar == Some(bar) {
            cv.on(DESK, LCD).add_modifier(Modifier::BOLD)
        } else if focused && bar == cbar {
            cv.fg(INK).add_modifier(Modifier::BOLD)
        } else if in_loop {
            cv.fg(COOL)
        } else {
            cv.fg(INK3)
        };
        let text = if bar % 4 == 0 || playing_bar == Some(bar) { format!("{}", bar + 1) } else { "·".into() };
        cv.text(x, inner.y, end, &left(&text, cw as usize), style);
        // Under the numbers: the loop, where Play starts, where playback is about to go.
        let in_region = bar >= a.loop_start && bar < a.loop_end;
        let whole = a.loop_start == 0 && a.loop_end == a.length;
        let mark = if t.jump == Some(bar) {
            ("»", LCD)
        } else if !t.playing && t.song_mode && t.start_bar == bar {
            ("▸", INK)
        } else if in_region && (a.loop_on || !whole) {
            ("═══", if a.loop_on { COOL } else { INK4 })
        } else if a.sections.iter().any(|s| s.start == bar) {
            ("┆", INK3)
        } else {
            ("", INK4)
        };
        cv.text(x, inner.y + 1, end, &left(mark.0, cw as usize), cv.fg(mark.1));
        view.hits.push((Rect::new(x, inner.y, cw, 2), Hit::Ruler(bar)));
    }
    for (ri, track) in SONG_ROWS.iter().enumerate() {
        let y = inner.y + 2 + ri as u16;
        let colour = HUES[Tab::of_track(*track).index()];
        let here = focused && ri == crow;
        let style = if here { cv.fg(colour).add_modifier(Modifier::BOLD) } else { cv.fg(mix(colour, DESK, 0.25)) };
        cv.text(inner.x, y, gx, App::track_name(*track), style);
        for bar in bars.clone() {
            let x = gx + (bar - first) as u16 * cw;
            let p = a.tracks[*track][bar];
            let bg = if here && bar == cbar {
                CURSOR
            } else if playing_bar == Some(bar) {
                CELL_LIT
            } else if (bar / 4) % 2 == 0 {
                CELL
            } else {
                CELL_ALT
            };
            let (text, fg) = if p < 0 {
                ("··".to_string(), INK4)
            } else if app.song.patterns[*track][p as usize].is_silent() {
                (pattern_name(p as usize), INK4)
            } else {
                (pattern_name(p as usize), colour)
            };
            cv.text(x, y, end, &left(&text, cw as usize), cv.on(fg, bg));
            view.hits.push((Rect::new(x, y, cw, 1), Hit::SongCell { row: ri, bar }));
        }
    }
    // What is under the cursor, in words.
    let track = SONG_ROWS[crow];
    let p = a.tracks[track][cbar];
    let what = if p < 0 { "silent".to_string() } else { format!("pattern {}", pattern_name(p as usize)) };
    let mut line = format!("{} · bar {} · {what}", App::track_name(track), cbar + 1);
    if a.loop_on {
        line.push_str(&format!("     loop: bars {}–{}", a.loop_start + 1, a.loop_end));
    }
    if inner.height >= 10 {
        cv.text(inner.x, inner.y + 9, end, &line, cv.fg(INK3));
    }
    if !app.transport.song_mode && inner.height >= 12 {
        cv.text(inner.x, inner.y + 11, end, "p: song mode, to play the arrangement.", cv.fg(INK4));
    }
}

// ----------------------------------------------------------------------------------------------
// What lies on top: help, the File menu, questions
// ----------------------------------------------------------------------------------------------

pub const HELP: &[&str] = &[
    "EVERYWHERE",
    "  Space            play, stop",
    "  1 … 9, 0         the tabs: two basses, two drum machines, chords, the",
    "                   sampler, the pattern filter, effects, mixer, song",
    "  Tab              the other pane (controls, grid)",
    "  w                the scopes: every instrument's sound drawn as it plays;",
    "                   Tab there for the spectra, w or Esc to come back",
    "  p                pattern mode / song mode",
    "  t                type a tempo (Tempo and Shuffle are controls of the Song",
    "                   tab, 0, and are turned there)",
    "  z   Z            undo, redo",
    "  f                the File menu: new, open, save, export a WAV, demo songs",
    "  Ctrl+S  Ctrl+O   save, open",
    "  q                quit",
    "",
    "CONTROLS (the list on the left)",
    "  ↑ ↓              choose a control",
    "  ← →  or  - =     turn it a little; with Shift (or _ +) ten times as far",
    "  Enter            flip a switch, take the next choice",
    "  Backspace        back to its default",
    "  u                remove the control's automation (marked ~)",
    "  While the music plays, Dist, Mute and Solo wait for the end of the bar.",
    "",
    "A PATTERN (the grid on the right)",
    "  arrows           move",
    "  Enter  or  x     a note, a hit or a trigger on the step; again takes it away",
    "  - =              the note a semitone down or up; the chord; a softer or",
    "                   harder drum hit",
    "  a   s   o        accent, slide (tie on chords), octave of the step",
    "  *   %            a drum hit: played 2, 3 or 4 times in its step (it ends in",
    "                   the number); played 75, 50 or 25 times in a hundred (a",
    "                   lighter block)",
    "  Backspace        clear the step",
    "  , .              the pattern before, the next one;  < >  the bank",
    "  [ ]              fewer steps, more steps",
    "  { }              shift the pattern left, right      (also Shift+← →)",
    "  J K              transpose down, up                 (also Shift+↓ ↑)",
    "  r                a random pattern        X   clear the pattern",
    "  c   v            copy the pattern, paste it",
    "  m   M            mute the instrument at the end of the bar, at once",
    "",
    "THE SAMPLER (6)",
    "  Eight pads, each with a recording, played from a grid like a drum",
    "  machine's. The controls are those of the pad the grid's cursor is on.",
    "  l                load a WAV file on the pad: type its path, or drop the",
    "                   file on the terminal. Its first five seconds are kept,",
    "                   in mono, at 26 kHz and 12 bits. (Enter on Sample too.)",
    "  Backspace        on Sample: take the recording off the pad",
    "  - =  _ +         on a hit in the grid: play it a semitone lower or higher",
    "                   (an octave with _ +), up to an octave either way; it",
    "                   shows an arrow",
    "  Enter            on Fit: play the whole sample in the pattern, or a half or a",
    "                   quarter of it, at any tempo (Off, 1, 1/2, 1/4 in turn)",
    "  - =  _ +         on In and Out: move the part of the sample the pad plays",
    "                   (10 ms; 100 ms with _ +); on the fades, a millisecond (10)",
    "  Enter            on Reverse: play it backwards; on Copy pad: copy the pad,",
    "                   its sample and its knobs; on Paste pad: put it on the pad",
    "                   under the cursor. Backspace puts a line back as it was.",
    "",
    "THE MIXER",
    "  arrows           move          - =  _ +   turn",
    "  m s d            mute, solo, distortion: at the end of the bar while",
    "                   the music plays; M S D at once",
    "",
    "THE SONG",
    "  arrows           move over the bars     PgUp PgDn   eight bars",
    "  - =              the pattern before, after       x   silence",
    "  Enter            put the track's chosen pattern here",
    "  e                edit the pattern under the cursor",
    "  c   v            copy the bar (all tracks), paste it",
    "  [ ]              a shorter song, a longer one",
    "  l                loop on, off      (  )   the loop starts, ends here",
    "  b                Play starts here; while playing: go here at the bar",
    "                   line (B: at once)",
    "",
    "The mouse works too: click a tab, a step, a control's bar, and drag along",
    "the bar; the wheel turns the control under it. The tempo and the shuffle in",
    "the top bar: drag (right or up is more), turn the wheel, or click to type.",
    "",
    "Songs are the web app's files (.syra, with the sampler's recordings in",
    "them): they open in both. The older .syra.json files open too.",
];

fn overlay(cv: &mut Cv, app: &App, view: &mut View, area: Rect) {
    let Some(o) = &app.overlay else { return };
    let boxed = |cv: &mut Cv, w: u16, h: u16, title: &str| {
        let (w, h) = (w.min(area.width), h.min(area.height));
        let r = Rect::new(area.x + (area.width - w) / 2, area.y + (area.height - h) / 2, w, h);
        for y in r.y..r.y + r.height {
            cv.text(r.x, y, r.x + r.width, &" ".repeat(r.width as usize), cv.on(INK, CELL));
        }
        cv.fill(r, cv.on(INK, CELL));
        let inner = cv.frame(r, title, INK3, INK);
        cv.fill(r, Style::default().bg(cv.c(CELL)));
        inner
    };
    match o {
        Overlay::Help { scroll } => {
            let inner = boxed(cv, 80, area.height.saturating_sub(2).max(8), "Keys   (↑ ↓ scroll, Esc closes)");
            let rows = inner.height as usize;
            let sound = format!("Sound: {}", app.audio_label);
            let lines: Vec<&str> = HELP.iter().copied().chain(["", sound.as_str()]).collect();
            let scroll = (*scroll).min(lines.len().saturating_sub(rows));
            for (k, line) in lines.iter().skip(scroll).take(rows).enumerate() {
                let head = !line.starts_with(' ') && line.chars().all(|c| !c.is_lowercase()) && !line.is_empty();
                let style = if head { cv.on(LCD, CELL).add_modifier(Modifier::BOLD) } else { cv.on(INK2, CELL) };
                cv.text(inner.x + 1, inner.y + k as u16, inner.x + inner.width, line, style);
            }
        }
        Overlay::Menu { sel } => {
            let items = menu_items();
            let inner = boxed(cv, 44, items.len() as u16 + 2, "File");
            for (i, item) in items.iter().enumerate() {
                let text = match item {
                    MenuItem::New => "New song".to_string(),
                    MenuItem::Open => "Open a song file…".into(),
                    MenuItem::Save => "Save".into(),
                    MenuItem::SaveAs => "Save as…".into(),
                    MenuItem::Export => "Export a WAV…".into(),
                    MenuItem::Demo(d) => format!("Demo song: {}", data().demos[*d].name),
                    MenuItem::Quit => "Quit".into(),
                };
                let y = inner.y + i as u16;
                let style = if i == *sel { cv.on(DESK, INK).add_modifier(Modifier::BOLD) } else { cv.on(INK2, CELL) };
                cv.text(inner.x, y, inner.x + inner.width, &left(&format!(" {text}"), inner.width as usize), style);
                view.hits.push((Rect::new(inner.x, y, inner.width, 1), Hit::Menu(i)));
            }
        }
        Overlay::Prompt { kind, text } => {
            let title = match kind {
                PromptKind::Open => "Open: the path of a song file",
                PromptKind::SaveAs => "Save the song as",
                PromptKind::Export => "Export a WAV file as",
                PromptKind::Name => "The song's name",
                PromptKind::Tempo => "Tempo (40 to 250 bpm)",
                PromptKind::Shuffle => "Shuffle (0 to 100 %)",
                PromptKind::Sample(_) => "Load a sample: the path of a WAV file",
            };
            let inner = boxed(cv, 70, 5, title);
            let room = inner.width as usize - 3;
            let count = text.chars().count();
            let shown: String = text.chars().skip(count.saturating_sub(room)).collect();
            let x = cv.text(inner.x + 1, inner.y + 1, inner.x + inner.width, &shown, cv.on(INK, CELL));
            cv.text(x, inner.y + 1, inner.x + inner.width, " ", cv.on(DESK, INK));
            cv.text(
                inner.x + 1,
                inner.y + 2,
                inner.x + inner.width,
                "Enter to go on, Esc to leave it",
                cv.on(INK3, CELL),
            );
        }
        Overlay::Confirm { then } => {
            let inner = boxed(cv, 60, 6, "The song has changes that are not saved");
            let what = match then {
                Pending::Quit => "quit",
                Pending::New => "start a new song",
                Pending::Demo(_) => "load the demo",
                Pending::Open => "open another song",
            };
            cv.text(
                inner.x + 1,
                inner.y + 1,
                inner.x + inner.width,
                &format!("s   save, then {what}"),
                cv.on(INK, CELL),
            );
            cv.text(
                inner.x + 1,
                inner.y + 2,
                inner.x + inner.width,
                &format!("d   {what} without saving"),
                cv.on(INK, CELL),
            );
            cv.text(inner.x + 1, inner.y + 3, inner.x + inner.width, "Esc carry on with this song", cv.on(INK2, CELL));
        }
    }
}

#[cfg(test)]
pub mod testing {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;

    /// The screen as text, for tests: what a terminal of this size would show.
    pub fn screen(app: &mut App, view: &mut View, w: u16, h: u16) -> Vec<String> {
        let mut terminal = Terminal::new(TestBackend::new(w, h)).unwrap();
        terminal.draw(|f| draw(f, app, view)).unwrap();
        let buf = terminal.backend().buffer().clone();
        (0..h).map(|y| (0..w).map(|x| buf[(x, y)].symbol().to_string()).collect::<String>()).collect()
    }
}
