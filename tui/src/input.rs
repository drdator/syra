//! Keys and the mouse: what each does, by where the cursor is.

use ratatui::crossterm::event::{
    KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
};

use crate::app::{
    grid_rows, menu_items, App, Grab, Item, Overlay, Pending, PromptKind, Row, Tab, Tag, CHANNELS, MIX_COLS, SONG_ROWS,
    TABS,
};
use crate::data::{data, DEVICES};
use crate::model::{Pattern, SLOTS, STEPS};
use crate::ui::{Hit, View, HELP};

pub fn key(app: &mut App, view: &View, k: KeyEvent) {
    if k.kind == KeyEventKind::Release {
        return;
    }
    if app.export.is_some() {
        if k.code == KeyCode::Esc {
            app.cancel_export();
        }
        return;
    }
    if app.overlay.is_some() {
        overlay_key(app, k);
        return;
    }
    app.status = None;
    let ctrl = k.modifiers.contains(KeyModifiers::CONTROL);
    let ti = app.tab.index();
    match k.code {
        KeyCode::Char('c' | 'q') if ctrl => app.ask(Pending::Quit),
        KeyCode::Char('s') if ctrl => app.save(),
        KeyCode::Char('o') if ctrl => app.ask(Pending::Open),
        KeyCode::Char('z') if ctrl => app.undo(),
        KeyCode::Char('y' | 'r') if ctrl => app.redo(),
        _ if ctrl => {}
        KeyCode::Char(' ') => app.toggle_play(),
        KeyCode::Char('w') => app.toggle_scopes(),
        // The tabs, by their numbers: 1 to 9, and 0 for the tenth.
        KeyCode::Char(c @ '0'..='9') => {
            app.tab = TABS[(c as usize - '0' as usize + 9) % 10];
            app.scope_view = false;
        }
        // In the scopes view: Tab goes between waves and spectra, Esc leaves.
        KeyCode::Esc if app.scope_view => app.scope_view = false,
        KeyCode::Tab | KeyCode::BackTab if app.scope_view => app.scope_spectrum = !app.scope_spectrum,
        KeyCode::Tab | KeyCode::BackTab => app.pane[ti] = (app.pane[ti] + 1) % app.tab.panes(),
        KeyCode::Char('?') | KeyCode::F(1) => app.overlay = Some(Overlay::Help { scroll: 0 }),
        KeyCode::Char('f') => app.overlay = Some(Overlay::Menu { sel: 0 }),
        KeyCode::Char('q') => app.ask(Pending::Quit),
        KeyCode::Char('z') => app.undo(),
        KeyCode::Char('Z' | 'y') => app.redo(),
        KeyCode::Char('p') => app.set_song_mode(!app.transport.song_mode),
        KeyCode::Char('t') => app.press_item(Item::Tempo),
        // The tabs are not on the screen: their keys do nothing.
        _ if app.scope_view => {}
        _ => tab_key(app, view, k),
    }
}

fn tab_key(app: &mut App, view: &View, k: KeyEvent) {
    let tab = app.tab;
    let pane = app.pane[tab.index()];
    if let Some(track) = tab.track() {
        // What is done to the whole pattern works from either pane.
        match k.code {
            KeyCode::Char(',') => return app.step_pattern(track, -1),
            KeyCode::Char('.') => return app.step_pattern(track, 1),
            KeyCode::Char('<') => return app.step_pattern(track, -(SLOTS as i32)),
            KeyCode::Char('>') => return app.step_pattern(track, SLOTS as i32),
            KeyCode::Char('[') => return app.change_pattern_length(track, -1),
            KeyCode::Char(']') => return app.change_pattern_length(track, 1),
            KeyCode::Char('{') => return app.shift_pattern(track, -1),
            KeyCode::Char('}') => return app.shift_pattern(track, 1),
            KeyCode::Char('J') => return app.transpose_pattern(track, -1),
            KeyCode::Char('K') => return app.transpose_pattern(track, 1),
            KeyCode::Char('r') => return app.randomize_pattern(track),
            KeyCode::Char('X') => return app.clear_pattern(track),
            KeyCode::Char('c') => return app.copy_pattern(track),
            KeyCode::Char('v') => return app.paste_pattern(track),
            KeyCode::Char(c @ ('m' | 'M')) => {
                if let Some(device) = tab.device() {
                    app.toggle(data().param(&format!("{}.mute", DEVICES[device])), c == 'M');
                }
                return;
            }
            _ => {}
        }
    }
    match (tab, pane) {
        (Tab::Mixer, _) => mixer_key(app, k),
        (Tab::Song, 1) => song_key(app, view, k),
        (Tab::Effects, _) | (_, 0) => list_key(app, pane, k),
        _ => grid_key(app, k),
    }
}

/// The keys that turn whatever is under the cursor: (steps, far).
fn turn(k: KeyEvent, arrows: bool) -> Option<(i32, bool)> {
    let shift = k.modifiers.contains(KeyModifiers::SHIFT);
    match k.code {
        KeyCode::Left if arrows => Some((-1, shift)),
        KeyCode::Right if arrows => Some((1, shift)),
        KeyCode::Char('-') => Some((-1, false)),
        KeyCode::Char('=') => Some((1, false)),
        KeyCode::Char('_') => Some((-1, true)),
        KeyCode::Char('+') => Some((1, true)),
        _ => None,
    }
}

fn list_key(app: &mut App, pane: usize, k: KeyEvent) {
    let Some(item) = app.selected_item(pane) else { return };
    if let Some((steps, far)) = turn(k, true) {
        return app.adjust_item(item, steps, far);
    }
    match k.code {
        KeyCode::Up => app.move_selection(pane, -1),
        KeyCode::Down => app.move_selection(pane, 1),
        KeyCode::PageUp | KeyCode::Home => (0..30).for_each(|_| app.move_selection(pane, -1)),
        KeyCode::PageDown | KeyCode::End => (0..30).for_each(|_| app.move_selection(pane, 1)),
        KeyCode::Enter => app.press_item(item),
        KeyCode::Backspace | KeyCode::Delete => app.reset_item(item),
        KeyCode::Char('u') => app.clear_automation(item),
        _ => {}
    }
}

fn grid_key(app: &mut App, k: KeyEvent) {
    let ti = app.tab.index();
    let Some(track) = app.tab.track() else { return };
    let rows = grid_rows(track);
    let (r, c) = app.cur[ti];
    let (r, c) = (r.min(rows.len() - 1), c.min(STEPS - 1));
    let shift = k.modifiers.contains(KeyModifiers::SHIFT);
    let notes = matches!(app.song.pattern(track), Pattern::Notes { .. });
    let drums = matches!(app.song.pattern(track), Pattern::Drums { .. });
    let last = app.song.pattern(track).length() - 1;
    if let Some((steps, coarse)) = turn(k, false) {
        // On the sampler, minus and plus pitch a hit (an octave at a time with _ and +).
        if let (Tab::Sampler, Row::Voice(v)) = (app.tab, rows[r]) {
            return app.pitch_cell(track, v, c, steps * if coarse { 12 } else { 1 });
        }
        if let Some(Row::Note(n)) = app.adjust_cell(track, rows[r], c, steps) {
            // The cursor stays on the note it moved.
            app.cur[ti].0 = rows.iter().position(|row| *row == Row::Note(n)).unwrap_or(r);
        }
        return;
    }
    match k.code {
        KeyCode::Up if shift => app.transpose_pattern(track, 1),
        KeyCode::Down if shift => app.transpose_pattern(track, -1),
        KeyCode::Left if shift => app.shift_pattern(track, -1),
        KeyCode::Right if shift => app.shift_pattern(track, 1),
        KeyCode::Up => app.cur[ti].0 = r.saturating_sub(1),
        KeyCode::Down => app.cur[ti].0 = (r + 1).min(rows.len() - 1),
        KeyCode::Left => app.cur[ti].1 = c.saturating_sub(1),
        KeyCode::Right => app.cur[ti].1 = (c + 1).min(STEPS - 1),
        KeyCode::Home => app.cur[ti].1 = 0,
        KeyCode::End => app.cur[ti].1 = last,
        KeyCode::PageUp => app.cur[ti].0 = 0,
        KeyCode::PageDown => app.cur[ti].0 = rows.len() - 1,
        KeyCode::Enter | KeyCode::Char('x') => app.press_cell(track, rows[r], c),
        KeyCode::Backspace | KeyCode::Delete => app.clear_cell(track, rows[r], c),
        KeyCode::Char('a') => app.accent_cell(track, rows[r], c),
        KeyCode::Char('l') if app.tab == Tab::Sampler => {
            app.overlay = Some(Overlay::Prompt { kind: PromptKind::Sample(r), text: String::new() })
        }
        KeyCode::Char('*') if drums => app.roll_cell(track, rows[r], c, false),
        KeyCode::Char('%') if drums => app.roll_cell(track, rows[r], c, true),
        KeyCode::Char('s') if notes => app.press_cell(track, Row::Slide, c),
        KeyCode::Char('o') if notes => app.press_cell(track, Row::Oct, c),
        _ => {}
    }
}

/// The control at a place in the mixer: a channel's, or the master's level.
fn mix_param(row: usize, col: usize) -> usize {
    if row < CHANNELS {
        data().param(&format!("{}.{}", DEVICES[row], MIX_COLS[col.min(MIX_COLS.len() - 1)]))
    } else {
        data().param("master.level")
    }
}

fn mixer_key(app: &mut App, k: KeyEvent) {
    let ti = Tab::Mixer.index();
    let (r, c) = app.cur[ti];
    let p = mix_param(r, c);
    if let Some((steps, far)) = turn(k, false) {
        return app.adjust_param(p, steps, far);
    }
    match k.code {
        KeyCode::Up => app.cur[ti].0 = r.saturating_sub(1),
        KeyCode::Down => app.cur[ti] = if r + 1 >= CHANNELS { (CHANNELS, 0) } else { (r + 1, c) },
        KeyCode::Left => app.cur[ti].1 = c.saturating_sub(1),
        KeyCode::Right if r < CHANNELS => app.cur[ti].1 = (c + 1).min(MIX_COLS.len() - 1),
        KeyCode::Enter => app.press_item(Item::Param(p)),
        KeyCode::Backspace | KeyCode::Delete => app.reset_item(Item::Param(p)),
        KeyCode::Char(ch @ ('m' | 's' | 'd' | 'M' | 'S' | 'D')) if r < CHANNELS => {
            let name = match ch.to_ascii_lowercase() {
                'm' => "mute",
                's' => "solo",
                _ => "dist",
            };
            app.toggle(data().param(&format!("{}.{name}", DEVICES[r])), ch.is_uppercase());
        }
        _ => {}
    }
}

fn song_key(app: &mut App, view: &View, k: KeyEvent) {
    let (r, b) = app.song_cur;
    let track = SONG_ROWS[r.min(5)];
    let last = app.song.arr.length - 1;
    let cell = app.song.arr.tracks[track][b.min(last)] as i32;
    let page = view.song_bars.clamp(4, 8);
    if let Some((steps, _)) = turn(k, false) {
        return app.set_cell(track, b, cell + steps);
    }
    match k.code {
        KeyCode::Left => app.song_cur.1 = b.saturating_sub(1),
        KeyCode::Right => app.song_cur.1 = (b + 1).min(last),
        KeyCode::Up => app.song_cur.0 = r.saturating_sub(1),
        KeyCode::Down => app.song_cur.0 = (r + 1).min(5),
        KeyCode::Home => app.song_cur.1 = 0,
        KeyCode::End => app.song_cur.1 = last,
        KeyCode::PageUp => app.song_cur.1 = b.saturating_sub(page),
        KeyCode::PageDown => app.song_cur.1 = (b + page).min(last),
        KeyCode::Enter => app.set_cell(track, b, app.song.selected[track] as i32),
        KeyCode::Char('x') | KeyCode::Backspace | KeyCode::Delete => app.set_cell(track, b, -1),
        KeyCode::Char('c') => app.copy_bar(),
        KeyCode::Char('v') => app.paste_bar(),
        KeyCode::Char('[') => app.change_length(-1),
        KeyCode::Char(']') => app.change_length(1),
        KeyCode::Char('l') => app.set_loop(Some(!app.song.arr.loop_on), None, None),
        KeyCode::Char('(') => app.loop_from_cursor(false),
        KeyCode::Char(')') => app.loop_from_cursor(true),
        KeyCode::Char('b') => app.locate(b, false),
        KeyCode::Char('B') => app.locate(b, true),
        KeyCode::Char('e') => app.edit_cell_pattern(),
        _ => {}
    }
}

fn overlay_key(app: &mut App, k: KeyEvent) {
    let ctrl = k.modifiers.contains(KeyModifiers::CONTROL);
    let Some(overlay) = app.overlay.clone() else { return };
    match overlay {
        Overlay::Help { scroll } => {
            let scroll = match k.code {
                KeyCode::Up => scroll.saturating_sub(1),
                KeyCode::Down => scroll + 1,
                KeyCode::PageUp => scroll.saturating_sub(10),
                KeyCode::PageDown | KeyCode::Char(' ') => scroll + 10,
                KeyCode::Home => 0,
                _ => return app.overlay = None,
            };
            app.overlay = Some(Overlay::Help { scroll: scroll.min(HELP.len().saturating_sub(4)) });
        }
        Overlay::Menu { sel } => {
            let items = menu_items();
            match k.code {
                KeyCode::Up => app.overlay = Some(Overlay::Menu { sel: (sel + items.len() - 1) % items.len() }),
                KeyCode::Down => app.overlay = Some(Overlay::Menu { sel: (sel + 1) % items.len() }),
                KeyCode::Enter => app.choose(items[sel]),
                _ => app.overlay = None,
            }
        }
        Overlay::Prompt { kind, mut text } => match k.code {
            KeyCode::Enter => app.submit_prompt(kind, &text),
            KeyCode::Esc => app.overlay = None,
            KeyCode::Char('c') if ctrl => app.overlay = None,
            KeyCode::Char('u') if ctrl => app.overlay = Some(Overlay::Prompt { kind, text: String::new() }),
            KeyCode::Backspace => {
                text.pop();
                app.overlay = Some(Overlay::Prompt { kind, text });
            }
            KeyCode::Char(c) if !ctrl => {
                text.push(c);
                app.overlay = Some(Overlay::Prompt { kind, text });
            }
            _ => {}
        },
        Overlay::Confirm { then } => match k.code {
            KeyCode::Char('d' | 'D') => app.proceed(then),
            KeyCode::Char('s' | 'S') => {
                if app.path.is_some() {
                    app.overlay = None;
                    app.save();
                    if !app.dirty {
                        app.proceed(then);
                    }
                } else {
                    // It has no file yet: ask for one, and leave the rest to be asked for again.
                    app.overlay = Some(Overlay::Prompt { kind: PromptKind::SaveAs, text: app.default_path("syra") });
                }
            }
            _ => app.overlay = None,
        },
    }
}

/// Where in a bar a click landed, as the value it stands for.
fn bar_value(x: u16, bar: Option<(u16, u16)>) -> Option<f64> {
    let (bx, bw) = bar?;
    if x < bx || x >= bx + bw || bw < 2 {
        return None;
    }
    Some((((x - bx) as f64 / (bw - 1) as f64) * 100.0).round() / 100.0)
}

/// Set what a value bar shows: a knob, or the shuffle.
fn set_bar(app: &mut App, item: Item, v: f64) {
    match item {
        Item::Param(p) => app.set_param(p, v),
        Item::Shuffle => {
            app.edit(Tag::Shuffle, |s| s.shuffle = v);
        }
        _ => {}
    }
}

/// With a tempo track the top bar shows the tempo at the playhead while the song plays. Turning
/// the tempo there would turn the tempo the song starts at, a number not on the screen: it is
/// left alone, and the footer says why.
fn tempo_follows_its_track(app: &mut App) -> bool {
    let follows = app.transport.playing && app.transport.song_mode && !app.song.tempo_map.is_empty();
    if follows {
        app.say("The tempo track sets the tempo while the song plays");
    }
    follows
}

pub fn mouse(app: &mut App, view: &View, m: MouseEvent) {
    if app.export.is_some() {
        return;
    }
    let press = m.kind == MouseEventKind::Down(MouseButton::Left);
    let drag = m.kind == MouseEventKind::Drag(MouseButton::Left);
    let release = m.kind == MouseEventKind::Up(MouseButton::Left);
    let grab = app.grab;
    if !drag || app.overlay.is_some() {
        app.grab = None;
    }
    let hit = view.hit(m.column, m.row);
    let wheel = match m.kind {
        MouseEventKind::ScrollUp => 1,
        MouseEventKind::ScrollDown => -1,
        _ => 0,
    };
    if let Some(overlay) = app.overlay.clone() {
        match (overlay, m.kind, hit) {
            (Overlay::Menu { .. }, MouseEventKind::Down(MouseButton::Left), Some(Hit::Menu(i))) => {
                app.choose(menu_items()[i])
            }
            (Overlay::Menu { .. }, MouseEventKind::Down(MouseButton::Left), _) => app.overlay = None,
            (Overlay::Help { scroll }, _, _) if wheel != 0 => {
                let next = if wheel > 0 { scroll.saturating_sub(3) } else { scroll + 3 };
                app.overlay = Some(Overlay::Help { scroll: next.min(HELP.len().saturating_sub(4)) });
            }
            _ => {}
        }
        return;
    }
    if drag {
        match grab {
            // A drag turns the bar that was pressed and nothing else: the pointer can leave its
            // line, and past either end of the bar the value stays at that end.
            Some(Grab::Bar(item, (bx, bw))) => {
                let x = m.column.clamp(bx, bx + bw.saturating_sub(1));
                if let Some(v) = bar_value(x, Some((bx, bw))) {
                    set_bar(app, item, v);
                }
            }
            // A number of the top bar goes by how far the pointer is from the press: right and
            // up are more, left and down less, 1 bpm or 1% a cell.
            Some(Grab::Number { item, at, from, .. }) => {
                app.grab = Some(Grab::Number { item, at, from, moved: true });
                let by = (m.column as f64 - at.0 as f64) + (at.1 as f64 - m.row as f64);
                match item {
                    Item::Tempo if !tempo_follows_its_track(app) => {
                        app.edit(Tag::Tempo, |s| s.set_tempo(from + by));
                    }
                    Item::Shuffle => set_bar(app, item, (from * 100.0 + by).round().clamp(0.0, 100.0) / 100.0),
                    _ => {}
                }
            }
            None => {}
        }
        return;
    }
    if release {
        // Let go where it was pressed, it was a click: it asks for the number.
        if let Some(Grab::Number { item, moved: false, .. }) = grab {
            app.press_item(item);
        }
        return;
    }
    let ti = app.tab.index();
    let Some(hit) = hit else { return };
    if press {
        app.status = None;
    }
    match hit {
        Hit::Tab(i) if press => app.tab = TABS[i],
        Hit::Play if press => app.toggle_play(),
        Hit::Mode(song) if press => app.set_song_mode(song),
        Hit::Tempo | Hit::Shuffle if press => {
            let (item, from) =
                if hit == Hit::Tempo { (Item::Tempo, app.song.tempo) } else { (Item::Shuffle, app.song.shuffle) };
            app.grab = Some(Grab::Number { item, at: (m.column, m.row), from, moved: false });
        }
        Hit::Tempo if wheel != 0 => {
            if !tempo_follows_its_track(app) {
                app.adjust_item(Item::Tempo, wheel, false);
            }
        }
        Hit::Shuffle if wheel != 0 => app.adjust_item(Item::Shuffle, wheel, false),
        Hit::Item { pane, index, bar } => {
            let items = app.items(app.tab, pane);
            let Some(item) = items.get(index).copied() else { return };
            if !(press || wheel != 0) {
                return;
            }
            app.pane[ti] = pane;
            app.sel[ti][pane] = index;
            if wheel != 0 {
                return app.adjust_item(item, wheel, false);
            }
            // A line with a bar is a knob or the shuffle: a press on the bar sets it and takes
            // hold of it. The other lines are pressed like Enter.
            match bar_value(m.column, bar) {
                Some(v) => {
                    app.grab = bar.map(|b| Grab::Bar(item, b));
                    set_bar(app, item, v);
                }
                None if bar.is_none() => app.press_item(item),
                None => {}
            }
        }
        Hit::Cell { row, col } if press => {
            let Some(track) = app.tab.track() else { return };
            let rows = grid_rows(track);
            app.pane[ti] = 1;
            app.cur[ti] = (row.min(rows.len() - 1), col);
            app.press_cell(track, rows[row.min(rows.len() - 1)], col);
        }
        Hit::Bank(b) if press => {
            if let Some(track) = app.tab.track() {
                app.select_pattern(track, b * SLOTS + app.slot_of(track).1);
            }
        }
        Hit::Slot(s) if press => {
            if let Some(track) = app.tab.track() {
                app.select_pattern(track, app.slot_of(track).0 * SLOTS + s);
            }
        }
        Hit::Mix { row, col, bar } => {
            let p = mix_param(row, col);
            if !(press || wheel != 0) {
                return;
            }
            app.cur[ti] = (row, col);
            if wheel != 0 {
                return app.adjust_param(p, wheel, false);
            }
            match bar_value(m.column, bar) {
                Some(v) => {
                    app.grab = bar.map(|b| Grab::Bar(Item::Param(p), b));
                    app.set_param(p, v);
                }
                None if bar.is_none() => app.toggle(p, false),
                None => {}
            }
        }
        Hit::SongCell { row, bar } => {
            if wheel != 0 {
                let last = app.song.arr.length as i32 - 1;
                app.song_cur.1 = (app.song_cur.1 as i32 - wheel * 4).clamp(0, last) as usize;
            } else if press {
                app.pane[ti] = 1;
                app.song_cur = (row, bar);
            }
        }
        Hit::Ruler(bar) if press => {
            app.pane[ti] = 1;
            app.song_cur.1 = bar;
            app.locate(bar, m.modifiers.contains(KeyModifiers::SHIFT));
        }
        _ => {}
    }
}
