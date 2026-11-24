//! Clipyard core: everything between the TypeScript timeline model and the external FFmpeg
//! installation. Independent of Tauri so it can be tested headlessly and driven from a CLI.

pub mod analysis;
pub mod disk;
pub mod error;
pub mod ffmpeg;
pub mod filtergraph;
pub mod lut;
pub mod media;
pub mod plan;
pub mod project_io;
pub mod render;
pub mod samples;
pub mod speech;
pub mod testing;

pub use error::{CoreError, CoreResult};
