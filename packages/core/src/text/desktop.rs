//! The desktop app's startup failure dialogs (#1380, with the wording of
//! `apps/desktop/src/main.ts`).

use super::Text;
use crate::export;

/// Why the desktop app cannot start.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DesktopStartupFailure {
    /// A packaged app on a system without Chromium's sandbox.
    SandboxUnavailable,
    /// An unpackaged inspection run without Chromium's sandbox.
    InspectionSandboxUnavailable,
    /// An unpackaged run whose interface build is missing from `path`, the
    /// developer's own build directory.
    InterfaceBuildMissing { path: String },
}

/// The dialog's message for a failed start.
#[export]
pub fn desktop_startup_failure_text(failure: DesktopStartupFailure) -> Text {
    match failure {
        DesktopStartupFailure::SandboxUnavailable => Text::from(
            "Tachiai cannot start because Chromium's sandbox is unavailable on this system. \
             On Linux, install the .deb or .rpm package instead of the AppImage: on Ubuntu 24.04 \
             and newer the sandbox needs the AppArmor profile they install. \
             See https://github.com/altendky/tachiai#install",
        ),
        DesktopStartupFailure::InspectionSandboxUnavailable => Text::from(
            "An inspection run cannot start without Chromium's sandbox. See apps/desktop/README.md.",
        ),
        DesktopStartupFailure::InterfaceBuildMissing { path } => Text::from(format!(
            "The interface build was not found at {path}. Build apps/web first."
        )),
    }
}
