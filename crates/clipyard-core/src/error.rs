use serde::Serialize;
use std::io;

/// Errors carry a stable `kind` for the UI plus a sentence the user can act on.
#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("{0}")]
    FfmpegMissing(String),
    #[error("{0}")]
    Media(String),
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    DiskFull(String),
    #[error("{0}")]
    Permission(String),
    #[error("{0}")]
    NotFound(String),
    #[error("Cancelled.")]
    Cancelled,
    #[error("{0}")]
    Render(String),
    #[error("{0}")]
    Io(String),
}

impl CoreError {
    pub fn kind(&self) -> &'static str {
        match self {
            CoreError::FfmpegMissing(_) => "ffmpegMissing",
            CoreError::Media(_) => "media",
            CoreError::Invalid(_) => "invalid",
            CoreError::DiskFull(_) => "diskFull",
            CoreError::Permission(_) => "permission",
            CoreError::NotFound(_) => "notFound",
            CoreError::Cancelled => "cancelled",
            CoreError::Render(_) => "render",
            CoreError::Io(_) => "io",
        }
    }

    /// Map an I/O error to a user-facing error, naming what we were doing (`action`).
    pub fn from_io(err: &io::Error, action: &str) -> CoreError {
        if is_disk_full(err) {
            return CoreError::DiskFull(format!(
                "Not enough disk space to {action}. Free up space or choose a location on another drive."
            ));
        }
        match err.kind() {
            io::ErrorKind::PermissionDenied => CoreError::Permission(format!(
                "Clipyard doesn't have permission to {action} there. Choose another folder."
            )),
            io::ErrorKind::NotFound => CoreError::NotFound(format!("Couldn't {action}: the file or folder no longer exists.")),
            _ => CoreError::Io(format!("Couldn't {action}: {err}.")),
        }
    }
}

pub fn is_disk_full(err: &io::Error) -> bool {
    // ERROR_HANDLE_DISK_FULL (39), ERROR_DISK_FULL (112) on Windows; ENOSPC (28) elsewhere.
    matches!(err.kind(), io::ErrorKind::StorageFull)
        || matches!(err.raw_os_error(), Some(39) | Some(112))
        || (cfg!(unix) && err.raw_os_error() == Some(28))
}

#[derive(Serialize)]
pub struct ErrorPayload {
    pub kind: &'static str,
    pub message: String,
}

impl From<&CoreError> for ErrorPayload {
    fn from(e: &CoreError) -> Self {
        ErrorPayload { kind: e.kind(), message: e.to_string() }
    }
}

impl Serialize for CoreError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        ErrorPayload::from(self).serialize(s)
    }
}

pub type CoreResult<T> = Result<T, CoreError>;
