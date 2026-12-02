//! Argument and time helpers shared by the commands.

use anyhow::{Context, Result};

/// `--flag value` lookup; the remaining positional args.
pub fn split_flags(args: &[String]) -> (Vec<String>, std::collections::HashMap<String, String>) {
    let (mut pos, mut flags) = (Vec::new(), std::collections::HashMap::new());
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if let Some(k) = a.strip_prefix("--") {
            let v = if matches!(k, "no-fetch" | "json" | "no-res" | "no-attr" | "corrupted" | "runes") {
                String::new()
            } else {
                it.next().cloned().unwrap_or_default()
            };
            flags.insert(k.to_string(), v);
        } else {
            pos.push(a.clone());
        }
    }
    (pos, flags)
}

pub fn read_input(path: Option<&str>) -> Result<String> {
    Ok(match path {
        None | Some("-") => {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut s)?;
            s
        }
        Some(f) => std::fs::read_to_string(f).with_context(|| format!("read {f}"))?,
    })
}

pub fn fmt_hour(h: i64) -> String {
    // UTC, YYYY-MM-DD HH:00 without pulling in a date crate.
    let days = h.div_euclid(86_400);
    let hh = h.rem_euclid(86_400) / 3600;
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02} {hh:02}:00Z")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}
