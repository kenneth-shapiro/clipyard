//! 3D LUTs in the Adobe/Resolve `.cube` format: parsing (for the preview, which uploads the table to
//! the GPU) and baking an intensity into the table (for export, which hands FFmpeg's `lut3d` a file).
//!
//! Blending a LUT with the original by `intensity` is the same as using the table
//! `identity + (lut − identity) · intensity`, because trilinear interpolation reproduces the identity
//! exactly and is linear in the table values — so the preview's `mix(c, lut(c), intensity)` and the
//! export's baked table give the same colours.

use crate::error::{CoreError, CoreResult};
use serde::Serialize;
use std::path::Path;

pub const MAX_LUT_SIZE: usize = 65;
pub const MAX_LUT_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Lut {
    pub title: Option<String>,
    /// Grid points per axis.
    pub size: usize,
    /// `size³` RGB triples, red changing fastest, normalised to 0..1 (DOMAIN_MIN/MAX applied).
    pub data: Vec<f32>,
}

fn bad(msg: impl Into<String>) -> CoreError {
    CoreError::Media(format!("This LUT file can't be used: {}", msg.into()))
}

/// Parse `.cube` text. Only 3D tables are supported (1D shaper LUTs are rejected).
pub fn parse_cube(text: &str) -> CoreResult<Lut> {
    let mut size: Option<usize> = None;
    let mut title = None;
    let mut dmin = [0.0f32; 3];
    let mut dmax = [1.0f32; 3];
    let mut data: Vec<f32> = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let head = parts.next().unwrap_or_default();
        match head.to_ascii_uppercase().as_str() {
            "TITLE" => title = Some(line[5..].trim().trim_matches('"').chars().take(120).collect()),
            "LUT_3D_SIZE" => {
                let n: usize = parts.next().and_then(|v| v.parse().ok()).ok_or_else(|| bad("LUT_3D_SIZE is not a number"))?;
                if !(2..=MAX_LUT_SIZE).contains(&n) {
                    return Err(bad(format!("tables of {n} points per axis aren't supported (2–{MAX_LUT_SIZE})")));
                }
                size = Some(n);
                data.reserve(n * n * n * 3);
            }
            "LUT_1D_SIZE" => return Err(bad("it is a 1D LUT; Clipyard uses 3D LUTs")),
            "DOMAIN_MIN" | "DOMAIN_MAX" => {
                let v: Vec<f32> = parts.filter_map(|p| p.parse().ok()).collect();
                if v.len() != 3 || v.iter().any(|x| !x.is_finite()) {
                    return Err(bad(format!("{head} needs three numbers")));
                }
                let target = if head.eq_ignore_ascii_case("DOMAIN_MIN") { &mut dmin } else { &mut dmax };
                target.copy_from_slice(&v);
            }
            "LUT_3D_INPUT_RANGE" => {}
            _ => {
                if head.chars().next().map(|c| c.is_ascii_digit() || c == '-' || c == '.' || c == '+').unwrap_or(false) {
                    let nums: Vec<f32> = line.split_whitespace().filter_map(|p| p.parse().ok()).collect();
                    if nums.len() != 3 || nums.iter().any(|x| !x.is_finite()) {
                        return Err(bad(format!("“{}” is not an RGB triple", line.chars().take(40).collect::<String>())));
                    }
                    data.extend_from_slice(&nums);
                }
                // Unknown keywords are ignored, like other .cube readers do.
            }
        }
    }
    let n = size.ok_or_else(|| bad("it has no LUT_3D_SIZE line"))?;
    if data.len() != n * n * n * 3 {
        return Err(bad(format!("expected {} colour entries, found {}", n * n * n, data.len() / 3)));
    }
    for c in 0..3 {
        if dmax[c] <= dmin[c] {
            return Err(bad("DOMAIN_MAX must be greater than DOMAIN_MIN"));
        }
    }
    // Normalise output values into 0..1 when the domain isn't the default.
    if dmin != [0.0; 3] || dmax != [1.0; 3] {
        for (i, v) in data.iter_mut().enumerate() {
            let c = i % 3;
            *v = (*v - dmin[c]) / (dmax[c] - dmin[c]);
        }
    }
    Ok(Lut { title, size: n, data })
}

pub fn load_cube(path: &Path) -> CoreResult<Lut> {
    let meta = std::fs::metadata(path).map_err(|_| CoreError::NotFound(format!("The LUT file {} is missing. Choose it again in the Adjust tab.", path.display())))?;
    if meta.len() > MAX_LUT_BYTES {
        return Err(bad("the file is too large"));
    }
    let text = std::fs::read_to_string(path).map_err(|e| CoreError::from_io(&e, "read the LUT file"))?;
    parse_cube(&text)
}

/// `.cube` text of the table blended with the identity by `intensity`.
pub fn baked_cube(lut: &Lut, intensity: f64) -> String {
    let n = lut.size;
    let k = intensity.clamp(0.0, 1.0) as f32;
    let mut out = String::with_capacity(n * n * n * 30 + 64);
    out.push_str(&format!("LUT_3D_SIZE {n}\n"));
    let step = 1.0 / (n - 1) as f32;
    for b in 0..n {
        for g in 0..n {
            for r in 0..n {
                let i = ((b * n + g) * n + r) * 3;
                let id = [r as f32 * step, g as f32 * step, b as f32 * step];
                let v: Vec<String> = (0..3).map(|c| format!("{:.6}", id[c] + (lut.data[i + c] - id[c]) * k)).collect();
                out.push_str(&v.join(" "));
                out.push('\n');
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn invert2() -> String {
        let mut s = String::from("TITLE \"Invert\"\n# comment\nLUT_3D_SIZE 2\n");
        for b in 0..2 {
            for g in 0..2 {
                for r in 0..2 {
                    s.push_str(&format!("{} {} {}\n", 1 - r, 1 - g, 1 - b));
                }
            }
        }
        s
    }

    #[test]
    fn parses_and_bakes() {
        let l = parse_cube(&invert2()).unwrap();
        assert_eq!(l.size, 2);
        assert_eq!(l.title.as_deref(), Some("Invert"));
        assert_eq!(&l.data[..3], &[1.0, 1.0, 1.0]);
        let half = baked_cube(&l, 0.5);
        let back = parse_cube(&half).unwrap();
        assert!(back.data.iter().all(|v| (v - 0.5).abs() < 1e-6), "inverting at 50% gives mid-grey everywhere");
        let none = parse_cube(&baked_cube(&l, 0.0)).unwrap();
        assert_eq!(&none.data[21..24], &[1.0, 1.0, 1.0], "0% is the identity (last entry is white)");
    }

    #[test]
    fn rejects_broken_files() {
        assert!(parse_cube("LUT_3D_SIZE 2\n0 0 0\n").is_err(), "too few entries");
        assert!(parse_cube("LUT_1D_SIZE 16\n").is_err(), "1D LUT");
        assert!(parse_cube("LUT_3D_SIZE 200\n").is_err(), "too large");
        assert!(parse_cube("0 0 0\n").is_err(), "no size");
        assert!(parse_cube(&invert2().replace("0 0 0", "0 nan 0")).is_err(), "not numbers");
    }
}
