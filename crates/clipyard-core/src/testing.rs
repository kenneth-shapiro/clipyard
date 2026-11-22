//! Switches the acceptance tests use to simulate a full disk.
//!
//! They exist only in debug builds and in builds made with the `test-hooks` feature
//! (`npm run app:build:test`). In a normal release build these functions are constants and the
//! environment variables are never read.

/// True when this build honours the test switches.
pub const ENABLED: bool = cfg!(any(debug_assertions, feature = "test-hooks"));

/// `CLIPYARD_TEST_FREE_BYTES=<n>` reports `n` free bytes instead of the real figure.
#[cfg(any(debug_assertions, feature = "test-hooks"))]
pub fn free_bytes_override() -> Option<u64> {
    std::env::var("CLIPYARD_TEST_FREE_BYTES").ok().and_then(|v| v.trim().parse().ok())
}

#[cfg(not(any(debug_assertions, feature = "test-hooks")))]
pub fn free_bytes_override() -> Option<u64> {
    None
}

/// `CLIPYARD_SIMULATE_DISK_FULL=1` makes project, settings and autosave writes fail like a full disk.
#[cfg(any(debug_assertions, feature = "test-hooks"))]
pub fn simulate_disk_full() -> bool {
    std::env::var_os("CLIPYARD_SIMULATE_DISK_FULL").is_some()
}

#[cfg(not(any(debug_assertions, feature = "test-hooks")))]
pub fn simulate_disk_full() -> bool {
    false
}
